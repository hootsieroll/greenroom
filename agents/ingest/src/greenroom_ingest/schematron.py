"""Model extraction with Schematron-3B, a small open model running locally in Ollama.

Schematron does one thing: HTML plus a JSON Schema in, JSON in that shape out. It copies what
a page shows; it isn't built to reason. So the split of work here differs from the Bedrock
extractor in ``extract.py``:

- the model copies text as shown ("Dec 10", "Show: 9 pm", "$15 adv / $20 dos");
- plain code works out years, 24-hour times and prices, and checks every link is real.

Long pages are cut into pieces between elements (never inside a tag) and read one by one,
because a 3B model is more reliable, and needs less memory, on short inputs.
"""

import json
import re
from dataclasses import dataclass
from datetime import date, datetime, time
from typing import Any, Literal
from urllib.parse import urljoin
from zoneinfo import ZoneInfo

import httpx
from bs4 import BeautifulSoup, Comment, Tag
from pydantic import BaseModel, Field, ValidationError

from greenroom_ingest.config import DEFAULT_OLLAMA_URL, DEFAULT_SCHEMATRON_MODEL
from greenroom_ingest.extract import (
    PLACEHOLDER_START,
    ExtractionResult,
    ModelUnavailable,
)
from greenroom_ingest.structured import ParsedEvent, soup_of

# Schematron reports no usable confidence of its own, so every read gets the same cautious one.
FIXED_CONFIDENCE = 0.6


# ------------------------------------------------------------ the shape the model answers in


class ShownEvent(BaseModel):
    title: str = Field(description="Event title exactly as shown in the event's heading.")
    date_text: str = Field(description="Event date exactly as shown, for example 'Dec 10'.")
    show_time: str | None = Field(
        default=None, description="Show start time exactly as shown, for example '8 pm'."
    )
    doors_time: str | None = Field(
        default=None, description="Doors time exactly as shown, for example '7 pm'."
    )
    performers: list[str] = Field(
        default_factory=list[str],
        description="Names of the bands, musicians or comedians performing, headliner first.",
    )
    kind: Literal["music", "comedy", "theater", "sports", "competition", "other"] = Field(
        default="other",
        description="What kind of event this is. Dance or gymnastics contests are competition.",
    )
    age_text: str | None = Field(
        default=None, description="Age limit exactly as shown, for example 'Ages 21 and up'."
    )
    price_text: str | None = Field(default=None, description="Ticket price exactly as shown.")
    status_text: str | None = Field(
        default=None, description="'Sold Out', 'Cancelled' or 'Postponed', only if shown."
    )
    ticket_url: str | None = Field(default=None, description="Link of the buy tickets button.")
    event_url: str | None = Field(default=None, description="Link to the event's own page.")


class ShownListing(BaseModel):
    events: list[ShownEvent] = Field(description="Every event listed on the page.")


# ------------------------------------------------------------------ page → pieces of clean HTML

_DROP = ["script", "style", "noscript", "svg", "iframe", "form", "nav"]
# The site's own banner and footer are noise, but one inside an event is part of that event:
# many calendar plugins put an event's title in <article><header>.
_DROP_OUTSIDE_EVENTS = ["header", "footer"]
_EVENT_WRAPPERS = ["article", "li"]
_KEEP_EMPTY = {"br", "hr"}


def clean_html(soup: BeautifulSoup, base_url: str) -> Tag:
    """The page's content without scripts, navigation, empty elements or stray attributes."""
    copy = soup_of(str(soup))
    for tag in copy(_DROP):
        tag.decompose()
    for tag in copy(_DROP_OUTSIDE_EVENTS):
        if tag.find_parent(_EVENT_WRAPPERS) is None:
            tag.decompose()
    for comment in copy.find_all(string=lambda s: isinstance(s, Comment)):
        comment.extract()
    # Children come after their parents in find_all, so going backwards empties inside out.
    for tag in reversed(copy.find_all(True)):
        href = tag.get("href") if tag.name == "a" else None
        tag.attrs = {}
        if isinstance(href, str) and href.startswith(("http", "/")):
            tag["href"] = urljoin(base_url, href)
        elif not tag.get_text(strip=True) and tag.name not in _KEEP_EMPTY and not tag.find("a"):
            tag.decompose()
        elif (
            tag.name in ("div", "span", "section")
            and len(tag.find_all(recursive=False)) == 1
            and not "".join(tag.find_all(string=True, recursive=False)).strip()
        ):
            tag.unwrap()  # <div><div>x</div></div> says no more than <div>x</div>
    return copy.body or copy


def _squeeze(html: str) -> str:
    return re.sub(r"\s+", " ", html).replace("> <", "><").strip()


def split_html(root: Tag, limit: int) -> list[str]:
    """Cut the page into pieces of at most about ``limit`` characters, between elements."""
    atoms: list[str] = []

    def walk(node: Tag) -> None:
        for child in node.children:
            html = _squeeze(str(child))
            if not html:
                continue
            if isinstance(child, Tag) and len(html) > limit:
                walk(child)
            else:
                atoms.append(html)

    walk(root)
    pieces: list[str] = []
    for atom in atoms:
        if pieces and len(pieces[-1]) + len(atom) <= limit:
            pieces[-1] += atom
        else:
            pieces.append(atom)
    return [p for p in pieces if BeautifulSoup(p, "html.parser").get_text(strip=True)]


# ------------------------------------------------------------------- text as shown → real values

_MONTHS = {
    name: number
    for number, name in enumerate(
        ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"], 1
    )
}
_MONTH_DAY = re.compile(r"\b([a-z]{3})[a-z]*\.?\s*(\d{1,2})(?:st|nd|rd|th)?\b(?!\s*:)", re.I)
_NUMERIC = re.compile(r"\b(\d{1,2})/(\d{1,2})(?:/(\d{2,4}))?\b")
_ISO = re.compile(r"\b(\d{4})-(\d{2})-(\d{2})\b")
_YEAR = re.compile(r"\b(20\d{2})\b")
_TIME = re.compile(r"\b(\d{1,2})(?::(\d{2}))?\s*([ap])\.?m", re.I)
# \u2013 and \u2014 are the en and em dashes.
_TIME_RANGE = re.compile(
    _TIME.pattern + r"\.?\s*(?:-|\u2013|\u2014|to|until)\s*" + _TIME.pattern, re.I
)
_MONEY = re.compile(r"\$\s*(\d+(?:\.\d{1,2})?)")


def parse_shown_date(text: str, today: date) -> tuple[date, bool] | None:
    """Read a date as shown. Returns (date, whether the page showed the year), or None.

    With no year on the page, it's the next such date on or after ``today``.
    """
    year: int | None = None
    if iso := _ISO.search(text):  # := assigns inside the condition
        year, month, day = (int(g) for g in iso.groups())
    elif numeric := _NUMERIC.search(text):
        month, day = int(numeric[1]), int(numeric[2])
        if numeric[3]:
            year = int(numeric[3]) + (2000 if len(numeric[3]) == 2 else 0)
    else:
        named = next((m for m in _MONTH_DAY.finditer(text) if m[1].lower() in _MONTHS), None)
        if named is None:
            return None
        month, day = _MONTHS[named[1].lower()], int(named[2])
        if shown := _YEAR.search(text):
            year = int(shown[1])
    try:
        if year is not None:
            return date(year, month, day), True
        this_year = date(today.year, month, day)
        return (this_year if this_year >= today else date(today.year + 1, month, day)), False
    except ValueError:  # "Feb 30"
        return None


def parse_shown_time(text: str | None) -> time | None:
    found = _TIME.search(text or "")
    if not found or not 1 <= int(found[1]) <= 12:
        return None
    hour = int(found[1]) % 12 + (12 if found[3].lower() == "p" else 0)
    return time(hour, int(found[2] or 0))


def shown_time_ranges(text: str) -> set[tuple[time, time]]:
    """Every "7 pm - 9:30 pm" in the text, as (start, end)."""
    ranges: set[tuple[time, time]] = set()
    for found in _TIME_RANGE.finditer(text):
        first, last = (parse_shown_time(m[0]) for m in _TIME.finditer(found[0]))
        if first and last:
            ranges.add((first, last))
    return ranges


_BRACKETED_END = re.compile(r"\s*\([^()]*\)$")
_NIGHT_NUMBER = re.compile(r"[\s:,\u2013-]+night\s+(?:\d+|one|two|three|four)$", re.I)


# The end of "X, Y & More", which a model can take for one more act.
_NOT_AN_ACT = re.compile(r"(?:and |& )?(?:(?:many )?more|special guests?|tba|tbd)!*", re.I)


def performer_name(text: str) -> str:
    """The act's name without a note after it: "Jeff Sipe (ARU)", "Domocile Night 2"."""
    name = _NIGHT_NUMBER.sub("", _BRACKETED_END.sub("", text.strip()))
    return name or text.strip()


def parse_age(text: str | None) -> Literal["all_ages", "18_plus", "21_plus", "unknown"]:
    shown = (text or "").lower()
    if "21" in shown:
        return "21_plus"
    if "18" in shown:
        return "18_plus"
    return "all_ages" if "all ages" in shown else "unknown"


def parse_status(text: str | None) -> Literal["scheduled", "cancelled", "postponed", "sold_out"]:
    shown = (text or "").lower()
    if "cancel" in shown:
        return "cancelled"
    if "postpone" in shown:
        return "postponed"
    return "sold_out" if "sold out" in shown else "scheduled"


# ----------------------------------------------------- checking an answer against its own card

_HEADINGS = ["h1", "h2", "h3", "h4", "h5", "h6"]
_CONTEST = re.compile(r"\b(competition|tournament|championships?|wrestling|gymnastics)\b", re.I)


_PRIVATE = re.compile(r"\bprivate (?:event|party)\b|^closed\b", re.I)
_AGE_LIMIT = re.compile(
    r"\ball ages\b|\bages (?:18|21)\b|\b(?:18|21)(?:\s?\+| (?:and|&) (?:up|over)\b)", re.I
)


def _words(text: str) -> str:
    return " ".join(text.lower().split())


def _holds(container: Tag, element: Tag) -> bool:
    """Whether ``element`` is somewhere inside ``container``.

    ``is`` asks "the same object?" (≈ ===). ``container in element.parents`` would use ``==``,
    and BeautifulSoup calls two tags equal when their HTML is, as on two nights of one show.
    """
    return any(parent is container for parent in element.parents)


def title_elements(piece: BeautifulSoup, titles: set[str]) -> list[Tag]:
    """Where the page shows an event title: every heading, or failing that the innermost
    elements whose whole text is one of ``titles`` (some sites use plain <div>s)."""
    headings = piece.find_all(_HEADINGS)
    if any(_words(h.get_text(" ")) in titles for h in headings):
        return headings
    exact = [tag for tag in piece.find_all(True) if _words(tag.get_text(" ")) in titles]
    return [tag for tag in exact if not any(_holds(tag, other) for other in exact)]


def event_cards(piece: BeautifulSoup, title: str, titles: set[str]) -> list[Tag]:
    """The part of the page that belongs to each event with this title.

    Starts at the title and climbs while the parent still holds only that one title; one step
    further would take in the next event too. ``titles`` is every title read from this piece.
    """
    elements = title_elements(piece, titles)
    cards: list[Tag] = []
    for element in elements:
        if _words(element.get_text(" ")) != _words(title):
            continue
        # An h4 subtitle under an h2 title is the same event, so compare like with like.
        rivals = [e for e in elements if e is not element and e.name == element.name]
        card = element
        while card.parent is not None and not any(_holds(card.parent, r) for r in rivals):
            card = card.parent
        cards.append(card)
    return cards


def card_dates(card: Tag, today: date) -> set[date]:
    """Every month and day in a card. Years are ignored: "2026 Tour" isn't a date.

    There can be several, such as an "on sale" date next to the show date.
    """
    text = card.get_text(" ")
    found = [parse_shown_date(m[0], today) for m in _MONTH_DAY.finditer(text)]
    found += [parse_shown_date(m[0], today) for m in _NUMERIC.finditer(text)]
    return {f[0] for f in found if f is not None}


def ticket_link(card: Tag) -> str | None:
    """The card's ticket button: a link that says "ticket" in its text or its address."""
    for anchor in card.find_all("a", href=True):
        href = str(anchor["href"])
        if "ticket" in anchor.get_text().lower() or "ticket" in href.lower():
            return href
    return None


def to_parsed_events(
    shown: list[ShownEvent], source_html: str, page_url: str, today: date, tz: ZoneInfo
) -> list[ParsedEvent]:
    """Turn copied text into ParsedEvents. Anything not found in ``source_html`` is dropped."""
    piece = soup_of(source_html)
    links = {str(a["href"]) for a in piece.find_all("a", href=True)}
    ranges = shown_time_ranges(piece.get_text(" "))
    page_words = _words(piece.get_text(" "))

    titles = {_words(item.title) for item in shown}

    def real_link(url: str | None) -> str | None:
        return url if url in links else None

    events: list[ParsedEvent] = []
    for item in shown:
        title = " ".join(item.title.split())
        when = parse_shown_date(item.date_text, today)
        if (
            not title
            or _words(title) not in page_words
            or when is None
            or _PRIVATE.search(title)
            or item.kind in ("sports", "competition")
        ):
            continue
        day, year_shown = when
        # Small models can pair a title with its neighbour's date, link or price. The event's own
        # card settles it. A title shown on several dates has several cards: use the one
        # with the model's date, and correct the date only when there is no doubt.
        cards = [(card, card_dates(card, today)) for card in event_cards(piece, title, titles)]
        card = next((c for c, days in cards if day in days), None)
        if card is None and len(cards) == 1 and len(cards[0][1]) == 1 and not year_shown:
            card, day = cards[0][0], next(iter(cards[0][1]))
        if item.kind == "other" and card is not None and _CONTEST.search(card.get_text(" ")):
            continue
        ticket_url = ticket_link(card) if card is not None else None
        own_words = _words(card.get_text(" ")) if card is not None else page_words

        # Default arguments are set when the function is defined, which pins this event's
        # words; without that, a function made in a loop sees the loop's latest value.
        def if_shown(text: str | None, own_words: str = own_words) -> str | None:
            return text if text and _words(text) in own_words else None

        start = parse_shown_time(if_shown(item.show_time))
        doors = parse_shown_time(if_shown(item.doors_time))
        if doors and start and (doors, start) in ranges:
            # "7 pm - 9:30 pm" is when the show starts and ends, not doors and show.
            start, doors = doors, None
        price_text = if_shown(item.price_text)
        age = parse_age(if_shown(item.age_text))
        if age == "unknown" and card is not None:
            # The model skips some age limits, but their wording is easy to spot.
            limit = _AGE_LIMIT.search(card.get_text(" "))
            age = parse_age(limit[0]) if limit else age
        prices = [float(p) for p in _MONEY.findall(price_text or "")]
        event_url = real_link(item.event_url)
        events.append(
            ParsedEvent(
                method="model",
                identity=event_url or f"{title.lower()}|{day.isoformat()}",
                title=title,
                starts_at=datetime.combine(day, start or PLACEHOLDER_START, tzinfo=tz),
                read_from=page_url,
                doors_at=datetime.combine(day, doors, tzinfo=tz) if doors else None,
                performers=[
                    performer_name(p)
                    for p in item.performers
                    if if_shown(p) and not _NOT_AN_ACT.fullmatch(p.strip())
                ],
                ticket_url=ticket_url or real_link(item.ticket_url),
                price_min=min(prices, default=None),
                price_max=max(prices) if len(set(prices)) > 1 else None,
                is_free="free" in (price_text or "").lower() and not prices,
                price_notes=price_text,
                age=age,
                status=parse_status(if_shown(item.status_text)),
                confidence=FIXED_CONFIDENCE,
                uncertain_fields=[] if start and year_shown else ["startsAt"],
            )
        )
    return events


def merge_repeats(events: list[ParsedEvent]) -> list[ParsedEvent]:
    """One event per title and start. Pages often show some twice: a carousel, then the list.

    The first copy wins, but takes what it lacks from the others, and the longest performer
    list: every name was on the page, so the longer one is the better read.
    """
    merged: dict[tuple[str, datetime], ParsedEvent] = {}
    for event in events:
        first = merged.setdefault((_words(event.title), event.starts_at), event)
        if len(event.performers) > len(first.performers):
            first.performers = event.performers
        first.ticket_url = first.ticket_url or event.ticket_url
        first.doors_at = first.doors_at or event.doors_at
    return list(merged.values())  # a dict keeps the order its keys were added in


# ------------------------------------------------------------------------------- the extractor


@dataclass(frozen=True)
class SchematronExtractor:
    """Reads events from a page's HTML with Schematron, through Ollama's local HTTP API."""

    model: str = DEFAULT_SCHEMATRON_MODEL
    base_url: str = DEFAULT_OLLAMA_URL
    piece_chars: int = 6_000
    # Ollama silently cuts prompts longer than its context, so ask for plenty: a piece plus
    # the schema is about 3,000 tokens, and the answer about the same.
    context_tokens: int = 16_384
    max_output_tokens: int = 6_000
    timeout_seconds: float = 300.0

    async def extract(
        self, page: str, page_url: str, today: date, tz: ZoneInfo, html: str
    ) -> ExtractionResult:
        events: list[ParsedEvent] = []
        tokens_in = tokens_out = 0
        root = clean_html(soup_of(html), page_url)
        async with httpx.AsyncClient(timeout=self.timeout_seconds) as client:
            for piece in split_html(root, self.piece_chars):
                answer = await self._ask(client, piece)
                tokens_in += int(answer.get("prompt_eval_count", 0))
                tokens_out += int(answer.get("eval_count", 0))
                try:
                    listing = ShownListing.model_validate_json(answer["message"]["content"])
                except ValidationError as error:  # e.g. the answer hit max_output_tokens
                    raise ModelUnavailable(f"unreadable answer from {self.model}") from error
                events += to_parsed_events(listing.events, piece, page_url, today, tz)
        return ExtractionResult(merge_repeats(events), self.model, tokens_in, tokens_out)

    async def _ask(self, client: httpx.AsyncClient, piece: str) -> dict[str, Any]:
        schema = ShownListing.model_json_schema()
        # Wording from the Schematron model card: it was trained on exactly this prompt.
        prompt = (
            "You are going to be given a JSON schema following the standardized JSON Schema "
            "format. You are going to be given a HTML page and you are going to apply the "
            "schema to the HTML page however you see it as applicable and return the results "
            f"in a JSON object. The schema is as follows:\n\n{json.dumps(schema)}\n\n"
            f"Here is the HTML page:\n\n{piece}\n\nMAKE SURE ITS VALID JSON."
        )
        body = {
            "model": self.model,
            "stream": False,
            "format": schema,  # Ollama only lets the model write JSON that fits the schema
            "options": {
                "temperature": 0,
                "num_ctx": self.context_tokens,
                "num_predict": self.max_output_tokens,
            },
            "messages": [
                {"role": "system", "content": "You are a helpful assistant"},
                {"role": "user", "content": prompt},
            ],
        }
        try:
            response = await client.post(f"{self.base_url}/api/chat", json=body)
            response.raise_for_status()
        except httpx.HTTPError as error:
            raise ModelUnavailable(f"Ollama: {type(error).__name__}: {error}") from error
        return response.json()
