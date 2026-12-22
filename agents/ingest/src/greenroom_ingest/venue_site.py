"""The venue-site specialist: one venue schedule page in, EventCandidates out.

The pipeline is ordinary, deterministic code (ADR-001):

    fetch → snapshot → extract → validate → submit

and "extract" tries the cheapest exact method first:

1. the calendar plugin's JSON API, when the page names it
2. JSON-LD `Event`s on the schedule page itself
3. the show cards of the rhp-events calendar plugin (and, only if ``max_show_pages`` is set,
   each new show's own page, for its description)
4. an iCal feed linked from the page
5. JSON-LD `Event`s on the event pages the schedule links to
6. only then, a model reading the page text

Each step that can't help hands over to the next one, and the result records which one
worked (``SourceResult.method``), so the run summary shows how every venue was read.

When a read left nothing out, the result also carries the key of every show it named
(``SourceResult.listed_keys``), so Greenroom can hide shows the venue has dropped from its
calendar. Which reads count as complete, by method:

- ``events_api``: yes, unless it stopped at ``MAX_API_PAGES`` with more to come.
- ``jsonld``, ``rhp_cards``, ``ical``: yes. They may cover only the next weeks or months, so
  the result also says the latest show they named (``listed_through``), and shows after that
  are never hidden.
- ``jsonld_detail``: only if every event page linked was read (none failed, no cap reached).
- ``model``: never. A model can quietly miss a show, and missing one would hide it.
"""

from collections.abc import Callable
from dataclasses import dataclass, field
from datetime import UTC, datetime, time
from typing import Any, Literal, cast
from zoneinfo import ZoneInfo

from bs4 import BeautifulSoup

from greenroom_ingest.browser import BrowserUnavailable, PageRenderer
from greenroom_ingest.candidates import (
    CandidateContext,
    build_candidates,
    candidate_key,
    submit_batches,
)
from greenroom_ingest.config import Settings
from greenroom_ingest.contracts import EventCandidate
from greenroom_ingest.contracts.tools.get_sources_output import SourceRecord
from greenroom_ingest.events_api import (
    NotEventsJson,
    api_fingerprint,
    event_from_api,
    events_api_url,
    read_events_page,
)
from greenroom_ingest.extract import Extractor, ModelUnavailable
from greenroom_ingest.fetch import FetchBlocked, Fetcher, FetchError, FetchResult, RobotsDisallowed
from greenroom_ingest.rhp_events import (
    ShowDetails,
    card_hash,
    events_from_rhp_cards,
    is_rhp_listing,
    read_show_page,
    with_details,
)
from greenroom_ingest.snapshots import (
    SnapshotStore,
    read_latest_hash,
    read_show_pages,
    sha256_hex,
    snapshot_key,
    write_latest,
    write_show_pages,
)
from greenroom_ingest.structured import (
    ParsedEvent,
    content_fingerprint,
    event_detail_links,
    events_from_ical,
    events_from_page_jsonld,
    ical_links,
    is_not_a_show,
    looks_script_rendered,
    page_text_with_links,
    site_name,
    soup_of,
)
from greenroom_ingest.tools_client import IngestTools, ToolCallError

Status = Literal[
    "submitted",  # candidates were sent to submit_event_candidates
    "no_events",  # the page was read but listed no upcoming events
    "unchanged",  # same content as last time: skipped to save requests and tokens
    "needs_browser",  # plain HTTP was refused or the page renders with JavaScript
    "needs_model",  # no structured data and model extraction is off or unavailable
    "blocked_by_robots",  # robots.txt says no
    "unsupported",  # no specialist for this source type yet
    "failed",  # anything else went wrong; see notes
]
Method = Literal["events_api", "jsonld", "rhp_cards", "ical", "jsonld_detail", "model", "none"]

# Callable[[A], R] is a function type, like `(a: A) => R` in TS.
Saver = Callable[[FetchResult], None]

# A detail-page crawl stops early if this many pages in a row have no events: the site
# doesn't mark up its events that way, so more requests would only waste the host's time.
DETAIL_PROBE_LIMIT = 3
# At 50 events a page, more than any of our venues lists.
MAX_API_PAGES = 4
# Added to a content hash when some shows' pages are still unread, so the next pass doesn't
# skip the source as unchanged and goes on with them.
PARTIAL = "-partial"


@dataclass
class SourceResult:
    """What happened to one source in one pass."""

    source_id: str
    name: str
    url: str
    status: Status
    method: Method = "none"
    pages_fetched: int = 0
    candidates: list[EventCandidate] = field(default_factory=lambda: list[EventCandidate]())
    submitted: int = 0
    rejected: int = 0
    input_tokens: int = 0
    output_tokens: int = 0
    model_id: str | None = None  # the model that read the page, if one did
    notes: list[str] = field(default_factory=lambda: list[str]())
    # For record_source_fetch: when the listing was fetched, its hash, and its snapshot.
    fetched_at: datetime | None = None
    content_hash: str | None = None
    snapshot_key: str | None = None
    # For record_source_fetch's listing: the candidate key of every show a complete read named
    # (upcoming or past, valid or not), and the latest start among them. None when the read
    # may have left shows out; see the module docstring.
    listed_keys: list[str] | None = None
    listed_through: datetime | None = None
    # Why the read can't vouch for every show on the calendar, if it can't.
    incomplete: str | None = None
    # What Greenroom did with the listing: "applied", "held" or "skipped" (None: not sent).
    listing_check: str | None = None

    def summary(self) -> str:
        parts = [f"{self.status}", f"method={self.method}", f"submitted={self.submitted}"]
        if self.rejected:
            parts.append(f"rejected={self.rejected}")
        if self.notes:
            parts.append("; ".join(self.notes))
        return f"{self.source_id}: " + ", ".join(parts)


class VenueSiteSpecialist:
    """Runs the venue-site pipeline for ``venue_site`` sources."""

    source_type = "venue_site"

    # Dependencies come in through the constructor (≈ constructor injection in TS), so
    # tests and evals can pass fakes for the network, S3, the browser and the model.
    def __init__(
        self,
        settings: Settings,
        tools: IngestTools,
        fetcher: Fetcher,
        snapshots: SnapshotStore,
        renderer: PageRenderer,
        extractor: Extractor | None,
        now: datetime | None = None,
    ) -> None:
        self._settings = settings
        self._tools = tools
        self._fetcher = fetcher
        self._snapshots = snapshots
        self._renderer = renderer
        self._extractor = extractor
        self._tz = ZoneInfo(settings.timezone)
        self._now = now  # fixed "now" for evals; None means the real clock

    def _today_start(self) -> datetime:
        now = (self._now or datetime.now(UTC)).astimezone(self._tz)
        return datetime.combine(now.date(), time(0, 0), tzinfo=self._tz)

    async def run(self, source: SourceRecord, ingest_run_id: str) -> SourceResult:
        url = str(source.url)
        result = SourceResult(source.source_id, source.name, url, status="failed")
        # Everything fetched for this source, keyed by URL: when, and where it was saved.
        fetched_at: dict[str, datetime] = {}
        saved_as: dict[str, str] = {}

        def save(page: FetchResult) -> None:
            """Snapshot a fetched page and remember its key for the candidates read from it."""
            key = snapshot_key(self.source_type, source.source_id, page.body, page.content_type)
            self._snapshots.put(key, page.body, page.content_type or "text/html")
            fetched_at[page.url] = page.fetched_at
            saved_as[page.url] = key
            result.pages_fetched += 1

        # ---- fetch -----------------------------------------------------------------
        try:
            listing = await self._fetcher.fetch(url)
        except RobotsDisallowed as error:
            result.status, result.notes = "blocked_by_robots", [str(error)]
            return result
        except FetchBlocked as error:
            rendered = await self._render(url, result, reason=str(error))
            if rendered is None:
                return result
            listing = rendered
        except FetchError as error:
            result.notes.append(str(error))
            return result

        soup = soup_of(listing.text)
        # The API first: it can change when the page, which shows fewer events, does not.
        from_api = await self._from_events_api(soup, listing.url, result)
        fingerprint = api_fingerprint([e for e, _ in from_api]) if from_api else None
        content_hash = sha256_hex((fingerprint or content_fingerprint(soup)).encode())
        result.fetched_at, result.content_hash = listing.fetched_at, content_hash

        # ---- skip unchanged ------------------------------------------------------------
        previous = source.last_content_hash or read_latest_hash(
            self._snapshots, self.source_type, source.source_id
        )
        if previous == content_hash and not self._settings.force:
            result.status = "unchanged"
            return result

        # ---- snapshot ------------------------------------------------------------------
        save(listing)
        listing_key = saved_as[listing.url]
        result.snapshot_key = listing_key

        # ---- extract: structured data first ------------------------------------------
        events: list[ParsedEvent] = []
        for event, answer in from_api:
            if answer.url not in saved_as:
                save(answer)
            # The event links to its own page, but this answer is the evidence we keep.
            fetched_at[event.read_from] = answer.fetched_at
            saved_as[event.read_from] = saved_as[answer.url]
            events.append(event)
        if events:
            result.method = "events_api"
        if not events:
            events = events_from_page_jsonld(soup, listing.url, self._tz)
            if events:
                result.method = "jsonld"
        if not events and is_rhp_listing(soup):
            events, elsewhere = events_from_rhp_cards(
                soup, self._tz, site_name(soup) or source.name, self._today_start().date()
            )
            for event in events:  # each links to its own page, but was read from this one
                fetched_at[event.read_from] = listing.fetched_at
                saved_as[event.read_from] = listing_key
            if elsewhere:
                result.notes.append(f"left out {elsewhere} shows at other places")
            if events:
                result.method = "rhp_cards"
        if not events:
            events = await self._from_ical(soup, listing.url, save, result)
        if not events:
            events = await self._from_detail_pages(soup, listing.url, save, result)

        # ---- extract: the model, only when there's no structured data -----------------
        if not events:
            if looks_script_rendered(soup):
                rendered = await self._render(url, result, reason="listings load with JavaScript")
                if rendered is None:
                    return result
                save(rendered)
                soup = soup_of(rendered.text)
                listing = rendered
            from_model = await self._from_model(soup, listing, source, result)
            if from_model is None:
                return result
            events = from_model  # status already says why

        # ---- keep shows only -----------------------------------------------------------
        shows = [event for event in events if not is_not_a_show(event.title)]
        if len(shows) < len(events):
            result.notes.append(f"skipped {len(events) - len(shows)} listings that aren't shows")
        events = shows

        # ---- the complete list of shows, when nothing was left out ---------------------
        if result.method == "model":
            result.incomplete = "read by a model, which may have missed shows"
        if result.incomplete is None:
            # A set comprehension ({... for ...}) drops repeats; sorted() makes it a list.
            result.listed_keys = sorted(
                {candidate_key(self.source_type, source.source_id, e.identity) for e in events}
            )
            # max() over a generator; `default` is what an empty one gives.
            result.listed_through = max((e.starts_at for e in events), default=None)

        # ---- the shows' own pages, for what the cards leave out ------------------------
        if result.method == "rhp_cards" and self._settings.max_show_pages > 0:
            complete = await self._add_show_pages(events, source.source_id, result)
            if not complete:
                content_hash += PARTIAL
                result.content_hash = content_hash

        # ---- validate ----------------------------------------------------------------
        ctx = CandidateContext(
            ingest_run_id=ingest_run_id,
            source_type=self.source_type,
            source_id=source.source_id,
            venue_id=source.venue_id,
            venue_name=site_name(soup) or source.name,
            timezone=self._settings.timezone,
            model_id=result.model_id or self._settings.model_id,
        )
        built = build_candidates(events, ctx, fetched_at, saved_as, self._today_start())
        result.candidates = built.candidates
        result.rejected = len(built.rejected)
        result.notes += built.rejected[:5]

        # ---- submit ------------------------------------------------------------------
        if not built.candidates:
            result.status = "no_events"
        else:
            try:
                for batch in submit_batches(ingest_run_id, built.candidates):
                    response = await self._tools.submit_event_candidates(batch)
                    result.submitted += response.accepted_count
            except ToolCallError as error:
                result.notes.append(str(error))
                return result  # status stays "failed"; latest.json is not updated, so retry
            result.status = "submitted"

        write_latest(self._snapshots, self.source_type, source.source_id, content_hash, listing_key)
        return result

    # ---- the individual steps ----------------------------------------------------------

    async def _render(self, url: str, result: SourceResult, reason: str) -> FetchResult | None:
        try:
            page = await self._renderer.render(url)
        except BrowserUnavailable as error:
            result.status = "needs_browser"
            result.notes += [reason, str(error)]
            return None
        return FetchResult(
            url=page.url,
            status=200,
            content_type="text/html",
            body=page.html.encode(),
            fetched_at=page.fetched_at,
        )

    async def _from_events_api(
        self, soup: BeautifulSoup, listing_url: str, result: SourceResult
    ) -> list[tuple[ParsedEvent, FetchResult]]:
        """Every event from the API the page names, each with the answer it came in.

        Empty when there is no API or it fails part-way: the page itself is then read instead.
        """
        url = events_api_url(soup, listing_url, self._today_start())
        found: list[tuple[ParsedEvent, FetchResult]] = []
        for _ in range(MAX_API_PAGES):
            if url is None:
                break
            try:
                answer = await self._fetcher.fetch(url)
                objects, url = read_events_page(answer.text, answer.url)
            except (FetchError, NotEventsJson) as error:
                result.notes.append(f"events API: {error}")
                return []
            for obj in objects:
                event = event_from_api(obj, self._tz)
                if event is not None:
                    found.append((event, answer))
        if url is not None:
            result.notes.append(f"read the first {MAX_API_PAGES} pages of the events API only")
            result.incomplete = "the events API has more pages than were read"
        return found

    async def _from_ical(
        self, soup: BeautifulSoup, listing_url: str, save: Saver, result: SourceResult
    ) -> list[ParsedEvent]:
        """Read the first iCal feed the page links to, if any."""
        for feed_url in ical_links(soup, listing_url)[:1]:
            try:
                feed = await self._fetcher.fetch(feed_url)
            except FetchError as error:
                result.notes.append(f"iCal feed: {error}")
                continue
            events = events_from_ical(feed.text, feed.url, self._tz)
            if events:
                save(feed)
                result.method = "ical"
                return events
        return []

    async def _from_detail_pages(
        self, soup: BeautifulSoup, listing_url: str, save: Saver, result: SourceResult
    ) -> list[ParsedEvent]:
        """Follow links to single-event pages and read their JSON-LD."""
        links = event_detail_links(soup, listing_url)[: self._settings.max_detail_pages]
        events: list[ParsedEvent] = []
        misses = 0
        for link in links:
            try:
                page = await self._fetcher.fetch(link)
            except FetchError as error:
                result.notes.append(f"detail page: {error}")
                misses += 1
            else:  # try/except/else: `else` runs only when nothing was raised
                found = events_from_page_jsonld(
                    soup_of(page.text), page.url, self._tz, single_event_page=True
                )
                if found:
                    save(page)
                    events += found
                    misses = 0
                else:
                    misses += 1
            if not events and misses >= DETAIL_PROBE_LIMIT:
                break  # this site's event pages have no JSON-LD; stop asking for them
        if events:
            result.method = "jsonld_detail"
            if len(links) == self._settings.max_detail_pages:
                result.notes.append(f"read the first {len(links)} event pages only")
                result.incomplete = "more event pages than were read"
            elif any(note.startswith("detail page:") for note in result.notes):
                result.incomplete = "some event pages could not be fetched"
        return events

    async def _add_show_pages(
        self, events: list[ParsedEvent], source_id: str, result: SourceResult
    ) -> bool:
        """Add each show's description from its own page, opening only the pages needed.

        A show's page is opened when its card is new or says something different from last
        time (``card_hash``); otherwise what its page said then is used again. At most
        ``max_show_pages`` pages are opened per pass, soonest shows first; a page that can't
        be fetched leaves its card as it is. Returns False when some shows still wait for
        their page, so the next pass reads the source again even if the calendar is unchanged.
        """
        stored = read_show_pages(self._snapshots, self.source_type, source_id)
        kept: dict[str, Any] = {}  # what to remember for next time: shows still listed
        waiting: list[tuple[ParsedEvent, str]] = []  # (show, its card hash) to open the page of
        today = self._today_start()
        for event in events:
            fingerprint = card_hash(event)  # before the page's details are added to it
            entry = stored.get(event.read_from)
            # The file is plain JSON, so check its shape before trusting it; cast() then tells
            # the type checker what we found (it does nothing at runtime).
            known = cast("dict[str, Any]", entry) if isinstance(entry, dict) else {}
            details = known.get("details")
            if isinstance(details, dict):
                # Last time's details, even if the card has changed since: better than none,
                # and the page is read again below when there's room.
                with_details(event, ShowDetails.from_json(cast("dict[str, Any]", details)))
            if known.get("card") == fingerprint:
                kept[event.read_from] = known
            elif event.starts_at >= today:  # past shows are dropped later; don't open them
                waiting.append((event, fingerprint))

        # sorted() with a key function: soonest shows first, as the cap may stop us part-way.
        waiting.sort(key=lambda pair: pair[0].starts_at)
        opened = failed = 0
        for event, fingerprint in waiting[: self._settings.max_show_pages]:
            try:
                page = await self._fetcher.fetch(event.read_from)
            except RobotsDisallowed:
                # The site asks us not to: remember that, and don't ask again for this card.
                kept[event.read_from] = {"card": fingerprint}
                continue
            except FetchError as error:
                failed += 1
                if failed <= 3:
                    result.notes.append(f"show page: {error}")
                continue  # not remembered, so it's tried again next pass
            opened += 1
            result.pages_fetched += 1
            key = snapshot_key(self.source_type, source_id, page.body, page.content_type)
            self._snapshots.put(key, page.body, page.content_type or "text/html")
            details = read_show_page(soup_of(page.text))
            with_details(event, details)
            kept[event.read_from] = {"card": fingerprint, "details": details.to_json()}

        unread = len(waiting) - opened - failed
        if opened or waiting:
            result.notes.append(f"opened {opened} of {len(events)} show pages")
        if unread > 0:
            result.notes.append(f"{unread} show pages left for the next pass")
        write_show_pages(self._snapshots, self.source_type, source_id, kept)
        return unread <= 0 and failed == 0

    async def _from_model(
        self, soup: BeautifulSoup, listing: FetchResult, source: SourceRecord, result: SourceResult
    ) -> list[ParsedEvent] | None:
        """Ask the model, if allowed. Returns None (with result.status set) when it can't."""
        policy = await self._fetcher.site_policy(listing.url)
        if not policy.allows_ai_input:
            result.status = "needs_model"
            result.notes.append("robots.txt Content-Signal ai-input=no: page not sent to a model")
            return None
        if self._extractor is None or not self._settings.use_model:
            result.status = "needs_model"
            result.notes.append("no structured data; model extraction is turned off")
            return None
        text = page_text_with_links(soup, listing.url)
        try:
            extraction = await self._extractor.extract(
                text, listing.url, self._today_start().date(), self._tz, html=listing.text
            )
        except ModelUnavailable as error:
            result.status = "needs_model"
            result.notes.append(f"model unavailable: {error}")
            return None
        result.method = "model"
        result.model_id = extraction.model_id
        result.input_tokens += extraction.input_tokens
        result.output_tokens += extraction.output_tokens
        return extraction.events
