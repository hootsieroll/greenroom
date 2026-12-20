"""Read events from structured data, no model needed: schema.org JSON-LD and iCal.

Many venue sites run WordPress calendar plugins that publish machine-readable events, either
as JSON-LD `<script>` blocks (schema.org `Event`) on the listing or on each event's own page,
or as an iCal (`.ics`) feed linked from the page. Reading those is exact and free, so the
specialist always tries them before asking a model.

Every reader here returns ``ParsedEvent``s, the one in-between shape that ``candidates.py``
turns into contract ``EventCandidate``s.
"""

import html
import json
import re
from collections import Counter
from dataclasses import dataclass, field
from datetime import date, datetime, time, timedelta
from typing import Any, Literal, cast
from urllib.parse import urljoin, urlsplit, urlunsplit
from zoneinfo import ZoneInfo

from bs4 import BeautifulSoup, Tag
from icalendar import Calendar

# Type aliases: a name for a type, like `type AgeRestriction = "all_ages" | ...` in TS.
AgeRestriction = Literal["all_ages", "18_plus", "21_plus", "unknown"]
EventStatus = Literal["scheduled", "cancelled", "postponed", "sold_out"]
Method = Literal["jsonld", "ical", "events_api", "rhp_cards", "model"]


@dataclass
class ParsedEvent:
    """One event as read from a source, before it becomes an EventCandidate.

    Optional fields stay None when the source doesn't say: unknown is a valid answer.
    """

    method: Method
    identity: str  # the source's own id for the event: its URL, iCal UID, or similar
    title: str
    starts_at: datetime  # always timezone-aware
    read_from: str  # URL of the page or feed this event was read from
    doors_at: datetime | None = None
    ends_at: datetime | None = None
    performers: list[str] = field(default_factory=lambda: list[str]())
    ticket_url: str | None = None
    description: str | None = None
    price_min: float | None = None
    price_max: float | None = None
    is_free: bool = False
    price_notes: str | None = None
    age: AgeRestriction = "unknown"
    status: EventStatus = "scheduled"
    venue_name: str | None = None
    venue_address: str | None = None
    genres: list[str] = field(default_factory=lambda: list[str]())
    confidence: float = 0.95
    uncertain_fields: list[str] = field(default_factory=lambda: list[str]())


# ---------------------------------------------------------------------------- page helpers


def soup_of(page_html: str) -> BeautifulSoup:
    # "html.parser" is Python's built-in parser: slower than lxml but no native dependency.
    return BeautifulSoup(page_html, "html.parser")


def jsonld_blocks(soup: BeautifulSoup) -> list[Any]:
    """Parse every <script type="application/ld+json"> block; skip ones that aren't JSON."""
    blocks: list[Any] = []
    for script in soup.find_all("script", attrs={"type": "application/ld+json"}):
        try:
            blocks.append(json.loads(script.get_text()))
        except json.JSONDecodeError:
            continue  # some sites ship broken JSON-LD; ignore it rather than fail the page
    return blocks


def is_event_type(value: Any) -> bool:
    """schema.org Event or any subtype: MusicEvent, TheaterEvent, Festival..."""
    for item in _as_list(value):
        if isinstance(item, str) and (item.endswith("Event") or item == "Festival"):
            return True
    return False


def find_event_objects(node: Any) -> list[dict[str, Any]]:
    """Walk parsed JSON-LD (dicts, lists, @graph) and return every Event object."""
    found: list[dict[str, Any]] = []
    if isinstance(node, list):
        for item in cast("list[Any]", node):
            found += find_event_objects(item)
    elif isinstance(node, dict):
        obj = cast("dict[str, Any]", node)
        if is_event_type(obj.get("@type")):
            found.append(obj)
        else:
            for value in obj.values():
                found += find_event_objects(value)
    return found


def site_name(soup: BeautifulSoup) -> str | None:
    """The site's own name from <meta property="og:site_name">, if it publishes one."""
    meta = soup.find("meta", attrs={"property": "og:site_name"})
    if isinstance(meta, Tag):
        content = meta.get("content")
        if isinstance(content, str) and content.strip():
            return html.unescape(content.strip())
    return None


def page_text(soup: BeautifulSoup) -> str:
    """The visible text of a page, one block per line, for the model and for hashing."""
    # Work on a copy so the caller's soup keeps its <script> tags (JSON-LD lives there).
    copy = soup_of(str(soup))
    for tag in copy(["script", "style", "noscript", "svg", "template", "iframe"]):
        tag.decompose()  # remove it from the tree
    text = copy.get_text("\n")
    lines = (re.sub(r"\s+", " ", line).strip() for line in text.splitlines())
    return "\n".join(line for line in lines if line)


def page_text_with_links(soup: BeautifulSoup, base_url: str) -> str:
    """Like page_text, but each link's URL follows its text in <angle brackets>.

    The model sees where "Buy tickets" or an event title points, and can copy that exact URL.
    """
    copy = soup_of(str(soup))
    for anchor in copy.find_all("a", href=True):
        href = anchor.get("href")
        if isinstance(href, str) and href.startswith(("http", "/")):
            anchor.append(f" <{urljoin(base_url, href)}>")
    return page_text(copy)


def main_text(soup: BeautifulSoup) -> str:
    """Visible text without the site's header, footer, navigation and sidebars."""
    copy = soup_of(str(soup))
    for tag in copy(["header", "footer", "nav", "aside"]):
        tag.decompose()
    return page_text(copy)


def content_fingerprint(soup: BeautifulSoup) -> str:
    """What "the page changed" means: its visible text plus its JSON-LD.

    Raw HTML changes on every request on many sites (nonces, cache-busting query strings), so
    hashing the raw bytes would never let us skip anything.
    """
    ld = json.dumps(jsonld_blocks(soup), sort_keys=True)
    return page_text(soup) + "\n" + ld


def _uses_events_manager(soup: BeautifulSoup) -> bool:
    """True when the page loads the WordPress "Events Manager" plugin's files.

    The plugin always serves the whole calendar at /events.ics, but many themes never link it.
    """
    for tag in soup.find_all(["link", "script"]):
        src = tag.get("href") or tag.get("src")
        if isinstance(src, str) and "/wp-content/plugins/events-manager/" in src:
            return True
    return False


def ical_links(soup: BeautifulSoup, base_url: str) -> list[str]:
    """Links to iCal feeds: <link type="text/calendar">, or anchors to .ics / ?ical=1.

    Last, as a guess: the feed a calendar plugin the page uses always publishes, even unlinked.
    """
    urls: list[str] = []
    for link in soup.find_all("link", attrs={"type": "text/calendar"}):
        href = link.get("href")
        if isinstance(href, str):
            urls.append(urljoin(base_url, href))
    for anchor in soup.find_all("a", href=True):
        href = anchor.get("href")
        if not isinstance(href, str) or href.startswith(("webcal:", "mailto:")):
            continue
        absolute = urljoin(base_url, href)
        parts = urlsplit(absolute)
        if parts.netloc != urlsplit(base_url).netloc:
            continue  # only the venue's own feed, never a third party's
        if parts.path.endswith(".ics") or re.search(r"(^|&)ical=1(&|$)", parts.query):
            urls.append(absolute)
    if _uses_events_manager(soup):
        # urljoin with an absolute path ("/events.ics") keeps only the scheme and host.
        urls.append(urljoin(base_url, "/events.ics"))
    return list(dict.fromkeys(urls))  # de-duplicate, keeping order (dicts remember order)


# Words that follow /event/ or /events/ in calendar-plugin URLs that are not single events.
_NOT_EVENT_SLUGS = {
    "feed", "category", "tag", "page", "list", "month", "week", "day", "today", "upcoming",
    "past", "venue", "organizer", "series", "map", "photo", "ical",
}  # fmt: skip
_EVENT_SEGMENTS = {"event", "events", "show", "shows"}


def event_detail_links(soup: BeautifulSoup, listing_url: str) -> list[str]:
    """Same-site links that look like single-event pages (".../event/<slug>/...")."""
    listing = urlsplit(listing_url)
    links: list[str] = []
    for anchor in soup.find_all("a", href=True):
        href = anchor.get("href")
        if not isinstance(href, str):
            continue
        parts = urlsplit(urljoin(listing_url, href))
        if parts.scheme not in ("http", "https") or parts.netloc != listing.netloc:
            continue
        path = parts.path
        if path.rstrip("/") == listing.path.rstrip("/"):
            continue
        segments = [s for s in path.split("/") if s]
        if {"feed", "wp-json", "wp-admin"} & set(segments):
            continue
        # An "event"/"events" segment followed by a slug: /event/foo/, /events/foo/... The
        # inner `for` with `if` is a generator expression; any() stops at the first True.
        has_event_slug = any(
            seg in _EVENT_SEGMENTS
            and i + 1 < len(segments)
            and segments[i + 1].lower() not in _NOT_EVENT_SLUGS
            for i, seg in enumerate(segments)
        )
        if has_event_slug:
            # Drop ?query and #fragment so the same event isn't fetched twice.
            links.append(urlunsplit((parts.scheme, parts.netloc, path, "", "")))
    return list(dict.fromkeys(links))


_DATE_MENTION = re.compile(
    r"\b(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?\s+\d{1,2}\b"
    r"|\b\d{1,2}/\d{1,2}\b",
    re.IGNORECASE,
)


def looks_script_rendered(soup: BeautifulSoup) -> bool:
    """True when a schedule page seems to load its listings with JavaScript.

    The tell: its main content (header, footer and navigation removed) mentions hardly any
    dates. A real schedule page names dozens.
    """
    return len(_DATE_MENTION.findall(main_text(soup))) < 2


# --------------------------------------------------------------------------- value parsing


# Some WordPress calendars escape their text twice, so it arrives with a visible backslash:
# "the 1930\\'s", or a backslash and an "n" where a line ended.
_ESCAPED_SPACE = re.compile(r"\\[nrt](?![a-z])")
_ESCAPED_MARK = re.compile(r"""\\(['"/])""")


def clean_text(value: Any, limit: int) -> str | None:
    """HTML-unescape, strip tags and squash whitespace; None for empty values."""
    if not isinstance(value, str):
        return None
    text = re.sub(r"<[^>]+>", " ", html.unescape(value))
    text = _ESCAPED_MARK.sub(r"\1", _ESCAPED_SPACE.sub(" ", text))
    text = re.sub(r"\s+", " ", text).strip()
    return text[:limit] if text else None


def parse_datetime(value: Any, tz: ZoneInfo) -> tuple[datetime, bool] | None:
    """Parse an ISO 8601 date or date-time.

    Returns (aware datetime, date_only). A time without an offset is read as venue-local time;
    a bare date gets midnight local, and the caller marks the time as uncertain.
    """
    if not isinstance(value, str) or not value.strip():
        return None
    try:
        parsed = datetime.fromisoformat(value.strip())
    except ValueError:
        return None
    date_only = len(value.strip()) <= 10
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=tz)
    return parsed, date_only


def age_from_text(text: str | None) -> AgeRestriction:
    """Read an age restriction stated in the text ("ALL AGES", "21+", "18 and over")."""
    if not text:
        return "unknown"
    lowered = text.lower()
    if re.search(r"\ball[\s-]+ages\b", lowered):
        return "all_ages"
    if re.search(r"\b21\s*(\+|and over|& over|and up|& up)", lowered):
        return "21_plus"
    if re.search(r"\b18\s*(\+|and over|& over|and up|& up)", lowered):
        return "18_plus"
    return "unknown"


# Only as the start of a sentence, so "parking is free and open to all" doesn't count.
_FREE_ENTRY = re.compile(r"(?:^|[.!?]\s+)free (?:and|&) open to (?:all|the public)\b", re.I)


# Listings some venues publish among their shows. Schema.org can't tell them apart (Asheville
# Yards marks its skating sessions "Event", like its concerts), so titles decide. Kept narrow:
# a band could be called almost anything.
_NOT_A_SHOW = re.compile(
    r"\b(?:ice[- ]?)?skating\b|\b(?:yoga|bingo|run club|trivia night)\b"
    # "CLOSED for CHRISTMAS": the venue's calendar says when it's shut. Only at the very start
    # and followed by "for" or nothing, so a band called "Closed Circuit" still counts.
    r"|^\s*closed\s*(?:for\b|$)",
    re.I,
)


def is_not_a_show(title: str) -> bool:
    """A skating session, a yoga class: listed by a venue, but not a show."""
    return _NOT_A_SHOW.search(title) is not None


def says_free_entry(text: str | None) -> bool:
    return _FREE_ENTRY.search(text or "") is not None


def _number(value: Any) -> float | None:
    if isinstance(value, bool):  # bool is a subclass of int in Python; never a price
        return None
    if isinstance(value, int | float):
        return float(value)
    if isinstance(value, str):
        match = re.search(r"\d+(?:\.\d+)?", value.replace(",", ""))
        return float(match.group()) if match else None
    return None


_STATUS = {
    "eventcancelled": "cancelled",
    "eventpostponed": "postponed",
    "eventrescheduled": "scheduled",
    "eventmovedonline": "scheduled",
    "eventscheduled": "scheduled",
}


def _status(value: Any) -> EventStatus:
    if isinstance(value, str):
        key = value.rsplit("/", 1)[-1].lower()
        mapped = _STATUS.get(key)
        if mapped == "cancelled":
            return "cancelled"
        if mapped == "postponed":
            return "postponed"
    return "scheduled"


def _as_list(value: Any) -> list[Any]:
    if value is None:
        return []
    return cast("list[Any]", value) if isinstance(value, list) else [value]


def _dicts(value: Any) -> list[dict[str, Any]]:
    """The JSON objects in a value that may be one object, a list, or missing."""
    return [cast("dict[str, Any]", v) for v in _as_list(value) if isinstance(v, dict)]


# A WordPress events plugin writes `"performer": "Organization"`: a type name, not a name.
_SCHEMA_TYPE_NAMES = {"Organization", "Person", "PerformingGroup", "MusicGroup", "Thing"}


def _name_of(value: Any) -> str | None:
    if isinstance(value, str):
        return clean_text(value, 200)
    if isinstance(value, dict):
        return clean_text(cast("dict[str, Any]", value).get("name"), 200)
    return None


def _address_of(location: dict[str, Any]) -> str | None:
    address = location.get("address")
    if isinstance(address, str):
        return clean_text(address, 300)
    if isinstance(address, dict):
        parts = cast("dict[str, Any]", address)
        keys = ("streetAddress", "addressLocality", "addressRegion", "postalCode")
        pieces = [str(parts[k]).strip() for k in keys if parts.get(k)]
        return clean_text(", ".join(pieces), 300)
    return None


# ------------------------------------------------------------------------------ JSON-LD


def events_from_jsonld(obj: dict[str, Any], read_from: str, tz: ZoneInfo) -> ParsedEvent | None:
    """Turn one schema.org Event object into a ParsedEvent (None if it lacks name or start)."""
    title = clean_text(obj.get("name"), 300)
    start = parse_datetime(obj.get("startDate"), tz)
    if title is None or start is None:
        return None
    starts_at, date_only = start
    uncertain = ["startsAt"] if date_only else []

    url = obj.get("url") if isinstance(obj.get("url"), str) else None
    identity = url or str(obj.get("@id") or f"{title}|{starts_at.isoformat()}")

    offers = _dicts(obj.get("offers"))
    prices: list[float] = []
    ticket_url: str | None = None
    sold_out = False
    for offer in offers:
        for key in ("price", "lowPrice", "highPrice"):
            number = _number(offer.get(key))
            if number is not None:
                prices.append(number)
        if ticket_url is None and isinstance(offer.get("url"), str):
            ticket_url = cast("str", offer["url"])
        availability = str(offer.get("availability", "")).lower()
        if availability.endswith("soldout"):
            sold_out = True
    is_free = obj.get("isAccessibleForFree") is True
    # Several ticketing plugins emit "price": 0 when no price is set, so 0 alone is not
    # "free": we only say free when the source says so explicitly.
    positive = [p for p in prices if p > 0]

    description = clean_text(obj.get("description"), 5000)
    if not positive and says_free_entry(description):
        is_free = True
    performers = [
        n
        for n in (_name_of(p) for p in _as_list(obj.get("performer")))
        if n and n not in _SCHEMA_TYPE_NAMES
    ]
    locations = _dicts(obj.get("location"))
    location: dict[str, Any] = locations[0] if locations else {}

    age = age_from_text(str(obj.get("typicalAgeRange", "")))
    if age == "unknown":
        age = age_from_text(description)

    doors = parse_datetime(obj.get("doorTime"), tz)
    end = parse_datetime(obj.get("endDate"), tz)
    status = _status(obj.get("eventStatus"))
    if sold_out and status == "scheduled":
        status = "sold_out"

    return ParsedEvent(
        method="jsonld",
        identity=identity,
        title=title,
        starts_at=starts_at,
        read_from=read_from,
        doors_at=(doors[0] if doors and not doors[1] else doors_from_text(starts_at, description)),
        ends_at=end[0] if end and not end[1] else None,
        performers=list(dict.fromkeys(performers)),
        ticket_url=ticket_url,
        description=description,
        price_min=min(positive) if positive else None,
        price_max=max(positive) if positive else None,
        is_free=is_free,
        age=age,
        status=status,
        venue_name=_name_of(location),
        venue_address=_address_of(location),
        uncertain_fields=uncertain,
    )


def events_from_page_jsonld(
    soup: BeautifulSoup, read_from: str, tz: ZoneInfo, single_event_page: bool = False
) -> list[ParsedEvent]:
    """Every JSON-LD Event on a page.

    On a single event's own page (``single_event_page``), gaps in the JSON-LD (age, doors,
    price) are filled from the page's text, which is all about that one event.
    """
    events: list[ParsedEvent] = []
    for block in jsonld_blocks(soup):
        for obj in find_event_objects(block):
            parsed = events_from_jsonld(obj, read_from, tz)
            if parsed is not None:
                events.append(parsed)
    if single_event_page and len(events) == 1:
        fill_from_event_page(events[0], main_text(soup))
    return events


# Only the top of an event page is read for doors and price: further down, descriptions
# mention other prices ("$5 off drinks") and other times.
_EVENT_PAGE_HEADER_CHARS = 800
_DOORS = re.compile(r"\bdoors?\s*(?:open)?\s*[:@]?\s*(\d{1,2})(?::(\d{2}))?\s*([ap])\.?m\b", re.I)
_MONEY = r"\$\s?(\d{1,4}(?:\.\d{2})?)"
_PRICE = re.compile(_MONEY + r"(?:\s*(?:to|-|\u2013)\s*" + _MONEY + ")?")
_FREE_LINE = re.compile(r"^\s*free(?:\s+(?:event|show|admission))?\s*!?$", re.I | re.M)


def doors_from_text(starts_at: datetime, text: str | None) -> datetime | None:
    """ "Doors: 7 pm" in text about one event, as a time on the show's day."""
    match = _DOORS.search(text or "")
    if not match:
        return None
    hour = int(match.group(1)) % 12 + (12 if match.group(3).lower() == "p" else 0)
    doors_at = starts_at.replace(hour=hour, minute=int(match.group(2) or 0))
    # Doors come before the show, and not by much; anything else is a misread.
    return doors_at if timedelta(0) < starts_at - doors_at <= timedelta(hours=3) else None


def fill_from_event_page(event: ParsedEvent, text: str) -> None:
    """Fill gaps in one event's JSON-LD from its own page's visible text.

    Ticketing templates often leave doors, price and age out of the JSON-LD but print them
    at the top of the page ("Doors: 7 pm // Show: 8 pm", "$20 to $25", "ALL AGES"). We only
    fill fields the JSON-LD left empty, and only from the page header.
    """
    header = text[:_EVENT_PAGE_HEADER_CHARS]
    if event.age == "unknown":
        event.age = age_from_text(text)

    if event.doors_at is None:
        event.doors_at = doors_from_text(event.starts_at, header)

    if event.price_min is None and not event.is_free:
        price = _PRICE.search(header)
        if price:
            event.price_min = float(price.group(1))
            event.price_max = float(price.group(2)) if price.group(2) else None
        elif _FREE_LINE.search(header):
            event.is_free = True


# --------------------------------------------------------------------------------- iCal


def _ical_time(component: Any, name: str, tz: ZoneInfo) -> tuple[datetime, bool] | None:
    """A DTSTART/DTEND as (aware datetime, date_only), or None when it's missing."""
    value = component.decoded(name, None)
    # A property marked VALUE=DATE is a whole day. Some plugins also give it a TZID
    # ("DTSTART;TZID=America/New_York;VALUE=DATE:20261225"), and then the icalendar library
    # hands back midnight as a datetime, so the marker is checked as well as the type.
    prop = component.get(name)
    marked_date = prop is not None and str(prop.params.get("VALUE", "")).upper() == "DATE"
    # isinstance(x, datetime) must come first: a datetime is also a date in Python.
    if isinstance(value, datetime):
        return (value if value.tzinfo else value.replace(tzinfo=tz)), marked_date
    if isinstance(value, date):
        return datetime.combine(value, time(0, 0), tzinfo=tz), True
    return None


def events_from_ical(text: str, read_from: str, tz: ZoneInfo) -> list[ParsedEvent]:
    """Parse an iCal feed. Multi-day all-day entries (an ice rink season) are skipped.

    An event is known by its page URL, as in JSON-LD, so a show keeps its candidate key when
    a venue's shows are read from the feed one day and from their pages another. The feed's
    UID is used instead when there is no URL, or when several entries share one (a page for a
    whole series of dates).
    """
    try:
        calendar = Calendar.from_ical(text)
    except ValueError:
        return []
    components = cast("list[Any]", calendar.walk("VEVENT"))  # pyright: ignore[reportUnknownMemberType]
    # Counter counts how often each value appears (≈ a Map of value -> count).
    url_counts = Counter(str(c.get("URL", "")) for c in components)
    events: list[ParsedEvent] = []
    for component in components:
        title = clean_text(str(component.get("SUMMARY", "")), 300)
        start = _ical_time(component, "DTSTART", tz)
        if title is None or start is None:
            continue
        starts_at, date_only = start
        end = _ical_time(component, "DTEND", tz)
        if date_only and end is not None and (end[0] - starts_at).days > 1:
            continue  # a season or exhibition, not a show
        url = str(component.get("URL", "")) or None
        uid = str(component.get("UID", "")) or None
        identity = (url if url and url_counts[url] == 1 else None) or uid or url
        description = clean_text(str(component.get("DESCRIPTION", "")), 5000)
        location = clean_text(str(component.get("LOCATION", "")), 300)
        status_raw = str(component.get("STATUS", "")).upper()
        events.append(
            ParsedEvent(
                method="ical",
                identity=identity or f"{title}|{starts_at}",
                title=title,
                starts_at=starts_at,
                read_from=read_from,
                ends_at=end[0] if end and not end[1] else None,
                # An iCal URL is the event's page, not a ticket link, so ticket_url stays empty.
                description=description,
                age=age_from_text(description),
                status="cancelled" if status_raw == "CANCELLED" else "scheduled",
                venue_address=location,
                uncertain_fields=["startsAt"] if date_only else [],
            )
        )
    return events
