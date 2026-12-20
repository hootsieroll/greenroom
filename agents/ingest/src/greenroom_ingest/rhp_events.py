"""Read the show cards of the "rhp-events" WordPress plugin (Rockhouse Partners / Etix).

The Grey Eagle and The Orange Peel use it. Their calendar pages have no schema.org events, but
each show's card says nearly everything on one page:

    December 2026                                   <- a month heading over its cards
    Sun, Dec 20 · Burlesque Brunch · with ...       <- date, title, support acts
    Ages 18 and up · Doors: 11:30 am // Show: 12 pm · $25 · Grey Eagle Music Hall
    [Buy Tickets] [More Info]

The card's "More Info" page is the show's link on Greenroom. Descriptions are only on those
pages, so they're left out here.
"""

import re
from datetime import date, datetime, time
from zoneinfo import ZoneInfo

from bs4 import BeautifulSoup, Tag

from greenroom_ingest.structured import ParsedEvent, age_from_text, clean_text

_MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"]
_DAY = re.compile(r"\b([A-Za-z]{3})[a-z]*\.?\s+(\d{1,2})\b")  # "Dec 20" in "Sun, Dec 20"
_HEADING = re.compile(r"\b([A-Za-z]{3})[a-z]*\s+(\d{4})\b")  # "December 2026"
_TIME = r"(\d{1,2})(?::(\d{2}))?\s*([ap])\.?\s?m\b"
_SHOW = re.compile(r"\bshow:?\s*" + _TIME, re.I)
_DOORS = re.compile(r"\bdoors?:?\s*(?:open:?\s*)?" + _TIME, re.I)
_MONEY = re.compile(r"\$\s?(\d{1,4}(?:\.\d{2})?)")
_LEADING = re.compile(r"^(?:with|w/|ft\.?|feat\.?|featuring|special guests?:?)\s+", re.I)
_SPLIT = re.compile(r"\s+\+\s+|,\s+|\s+/\s+")


def is_rhp_listing(soup: BeautifulSoup) -> bool:
    return soup.select_one(".rhpSingleEvent") is not None


def events_from_rhp_cards(
    soup: BeautifulSoup, tz: ZoneInfo, venue_name: str | None, today: date
) -> tuple[list[ParsedEvent], int]:
    """Every show card, once each, and how many cards were for shows somewhere else.

    The page repeats its cards for phone and desktop layouts: the first one of a show wins.
    """
    events: list[ParsedEvent] = []
    seen: set[str] = set()
    elsewhere = 0
    heading: tuple[int, int] | None = None  # (year, month) of the latest month heading
    # select() keeps document order, so each card comes after its month's heading.
    for node in soup.select(".rhp-events-list-separator-month, .rhpSingleEvent"):
        if node.name == "span":
            heading = _year_month(node.get_text(" ", strip=True))
            continue
        url = _href(node.select_one("a#eventTitle[href]") or node.select_one("a.url[href]"))
        if url is None or url in seen:
            continue
        seen.add(url)
        place = _text(node, ".venueLink")
        if place and venue_name and not same_place(place, venue_name):
            elsewhere += 1
            continue
        event = _event(node, url, tz, heading, today)
        if event is not None:
            events.append(event)
    return events, elsewhere


def same_place(listed: str, ours: str) -> bool:
    """ "Grey Eagle Music Hall - Special Event" is The Grey Eagle; "Hellbender" isn't."""
    a, b = _key(listed), _key(ours)
    return bool(a and b) and (a in b or b in a)


def _event(
    card: Tag, url: str, tz: ZoneInfo, heading: tuple[int, int] | None, today: date
) -> ParsedEvent | None:
    title = clean_text(_text(card, "[class*='rhp-event__title']"), 300)
    day = _day(_text(card, ".singleEventDate"), heading, today)
    if title is None or day is None:
        return None
    # Phone-layout cards have only the wrapper class.
    times = _text(card, ".eventDoorStartDate, [class*='rhp-event__time-text']") or ""
    show, doors = _clock(_SHOW, times), _clock(_DOORS, times)
    uncertain: list[str] = []
    if show is None:
        uncertain.append("startsAt")  # doors, or only the date, stand in for the start
    start = show or doors or time(0, 0)
    starts_at = datetime.combine(day, start, tz)
    doors_at = datetime.combine(day, doors, tz) if doors and show and doors < show else None

    cta = card.select_one(".rhp-event-cta")
    cta_kind = " ".join(_classes(cta))
    cost = _text(card, "[class*='rhp-event__cost-text']") or ""
    prices = [float(amount) for amount in _MONEY.findall(cost)]
    is_free = not prices and ("free" in cta_kind or cost.strip().lower().startswith("free"))
    ticket = _href(cta.select_one("a[href^='http']")) if cta is not None else None

    support = _support(card.select_one("[class*='rhp-event__subheader']"))
    return ParsedEvent(
        method="rhp_cards",
        identity=url,
        title=title,
        starts_at=starts_at,
        read_from=url,  # the "More Info" page: the show's link on Greenroom
        doors_at=doors_at,
        performers=[title, *support] if support else [],
        ticket_url=ticket,
        price_min=min(prices) if prices else None,
        price_max=max(prices) if prices else None,
        is_free=is_free,
        age=age_from_text(_text(card, ".eventAgeRestriction, .rhp-event-notes-box")),
        status="sold_out" if "sold-out" in cta_kind else "scheduled",
        venue_name=clean_text(_text(card, ".venueLink"), 200),
        uncertain_fields=uncertain,
    )


def _support(subheader: Tag | None) -> list[str]:
    """ "with BettySoo", "ft. A + B", or one linked act per line: the acts, in order."""
    if subheader is None:
        return []
    for br in subheader.find_all("br"):
        br.replace_with("\n")
    acts: list[str] = []
    for line in subheader.get_text().split("\n"):
        for part in _SPLIT.split(_LEADING.sub("", line.strip())):
            name = clean_text(part.strip(" !"), 200)
            if name and name.lower() not in ("more", "and more", "friends", "+ more"):
                acts.append(name)
    return acts


def _day(text: str | None, heading: tuple[int, int] | None, today: date) -> date | None:
    match = _DAY.search(text or "")
    if not match or match.group(1).lower() not in _MONTHS:
        return None
    month, day = _MONTHS.index(match.group(1).lower()) + 1, int(match.group(2))
    if heading is not None and heading[1] == month:
        year = heading[0]
    else:  # no heading for it: the next time that date comes round
        year = today.year if (month, day) >= (today.month, today.day) else today.year + 1
    try:
        return date(year, month, day)
    except ValueError:
        return None


def _year_month(text: str) -> tuple[int, int] | None:
    match = _HEADING.search(text)
    if not match or match.group(1).lower() not in _MONTHS:
        return None
    return int(match.group(2)), _MONTHS.index(match.group(1).lower()) + 1


def _clock(pattern: re.Pattern[str], text: str) -> time | None:
    match = pattern.search(text)
    if not match:
        return None
    hour = int(match.group(1)) % 12 + (12 if match.group(3).lower() == "p" else 0)
    return time(hour, int(match.group(2) or 0))


def _text(node: Tag, selector: str) -> str | None:
    found = node.select_one(selector)
    return found.get_text(" ", strip=True) if found is not None else None


def _href(link: Tag | None) -> str | None:
    href = link.get("href") if link is not None else None
    return href if isinstance(href, str) and href.startswith("http") else None


def _classes(node: Tag | None) -> list[str]:
    value = node.get("class") if node is not None else None
    return [value] if isinstance(value, str) else list(value or [])


def _key(name: str) -> str:
    """Lower case letters and digits only, without a leading "the"."""
    words = re.findall(r"[a-z0-9]+", name.lower())
    return " ".join(words[1:] if words[:1] == ["the"] else words)
