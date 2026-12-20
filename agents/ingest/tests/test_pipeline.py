"""The venue-site pipeline and the orchestrator, end to end through the fake MCP server.

No network, no AWS: pages come from a dict, snapshots go to memory, the model is a fake.
"""

import json
from dataclasses import replace
from datetime import UTC, date, datetime
from typing import Any
from zoneinfo import ZoneInfo

import pytest
from mcp import Client
from scripted_model import ScriptedModel
from strands import Agent

from greenroom_ingest.browser import NoBrowser
from greenroom_ingest.candidates import submit_batches
from greenroom_ingest.config import Settings
from greenroom_ingest.contracts.tools.get_sources_output import SourceRecord
from greenroom_ingest.extract import (
    ExtractedEvent,
    ExtractedListing,
    ExtractionResult,
    to_parsed_events,
)
from greenroom_ingest.fake_mcp import TOOL_SCHEMA_DIR, FakeGreenroom, build_fake_server
from greenroom_ingest.fetch import FetchBlocked, FetchError, FetchResult, SitePolicy
from greenroom_ingest.orchestrator import Orchestrator
from greenroom_ingest.snapshots import MemorySnapshotStore
from greenroom_ingest.tools_client import McpIngestTools
from greenroom_ingest.venue_site import VenueSiteSpecialist

pytestmark = pytest.mark.anyio  # every async test in this file runs on anyio

NOW = datetime(2026, 12, 7, 17, 0, tzinfo=UTC)
URL = "https://venue.example.com/calendar/"
SETTINGS = replace(Settings(), min_delay_seconds=0.0)


def source(
    url: str = URL, source_id: str = "src_example_1", kind: str = "venue_site"
) -> SourceRecord:
    data = {"sourceId": source_id, "type": kind, "url": url, "name": "Example calendar"}
    return SourceRecord.model_validate_json(json.dumps(data))


def jsonld_page(*events: dict[str, Any]) -> str:
    blocks = "".join(f'<script type="application/ld+json">{json.dumps(e)}</script>' for e in events)
    return f"<html><head>{blocks}</head><body>{'listing text ' * 200}</body></html>"


SHOW = {
    "@type": "Event",
    "name": "Juniper Kite",
    "startDate": "2026-12-12T21:00:00-05:00",
    "url": "https://venue.example.com/event/juniper-kite/",
}
PAST_SHOW = {**SHOW, "name": "Old news", "startDate": "2026-11-01T21:00:00-05:00"}


class DictFetcher:
    """A Fetcher over a dict of URL -> HTML. Missing URLs are 404s; `blocked` ones are 403s."""

    def __init__(
        self,
        pages: dict[str, str],
        blocked: tuple[str, ...] = (),
        signals: dict[str, str] | None = None,
    ) -> None:
        self.pages, self.blocked, self.signals = pages, blocked, signals or {}
        self.requested: list[str] = []

    async def fetch(self, url: str) -> FetchResult:
        self.requested.append(url)
        if url in self.blocked:
            raise FetchBlocked(f"{url}: HTTP 403")
        if url not in self.pages:
            raise FetchError(f"{url}: HTTP 404")
        return FetchResult(url, 200, "text/html", self.pages[url].encode(), NOW)

    async def site_policy(self, url: str) -> SitePolicy:
        return SitePolicy(content_signals=self.signals)


class FakeExtractor:
    """Stands in for the Bedrock model: returns a fixed answer, records what it was sent."""

    def __init__(self, listing: ExtractedListing) -> None:
        self.listing = listing
        self.pages: list[str] = []

    async def extract(
        self, page: str, page_url: str, today: date, tz: ZoneInfo, html: str
    ) -> ExtractionResult:
        self.pages.append(page)
        return ExtractionResult(
            to_parsed_events(self.listing, page_url, tz, page), "fake-model", 500, 80
        )


async def run_one(
    fetcher: DictFetcher,
    extractor: FakeExtractor | None = None,
    store: MemorySnapshotStore | None = None,
    src: SourceRecord | None = None,
    settings: Settings = SETTINGS,
) -> tuple[Any, FakeGreenroom]:
    src = src or source()
    state = FakeGreenroom(sources=[src])
    async with Client(build_fake_server(state)) as client:
        specialist = VenueSiteSpecialist(
            settings, McpIngestTools(client), fetcher, store or MemorySnapshotStore(),
            NoBrowser(), extractor, now=NOW,
        )  # fmt: skip
        result = await specialist.run(src, "run-test")
    return result, state


# ----------------------------------------------------------------------- fake MCP server


async def test_fake_server_lists_contract_schemas_and_validates_input() -> None:
    state = FakeGreenroom(sources=[source()])
    async with Client(build_fake_server(state)) as client:
        listed = await client.list_tools()
        schemas = {tool.name: tool.input_schema for tool in listed.tools}
        contract = json.loads((TOOL_SCHEMA_DIR / "get_sources.input.schema.json").read_text())
        assert schemas["get_sources"]["properties"] == contract["properties"]

        bad = await client.call_tool("get_sources", {"type": "venue_site", "surprise": 1})
        assert bad.is_error  # strict input: unknown keys are rejected, as with zod

        tools = McpIngestTools(client)
        from greenroom_ingest.contracts.tools import GetSourcesInput

        out = await tools.get_sources(GetSourcesInput())
        assert [s.source_id for s in out.sources] == ["src_example_1"]


async def test_tools_client_finds_gateway_prefixed_tool_names() -> None:
    state = FakeGreenroom(sources=[source()])
    async with Client(build_fake_server(state, gateway_names=True)) as client:
        listed = await client.list_tools()
        assert "get-sources___get_sources" in {tool.name for tool in listed.tools}

        from greenroom_ingest.contracts.tools import GetSourcesInput

        out = await McpIngestTools(client).get_sources(GetSourcesInput())
        assert [s.source_id for s in out.sources] == ["src_example_1"]


# ---------------------------------------------------------------------------- pipeline


async def test_jsonld_on_the_listing_is_submitted_and_past_shows_dropped() -> None:
    store = MemorySnapshotStore()
    fetcher = DictFetcher({URL: jsonld_page(SHOW, PAST_SHOW)})
    result, state = await run_one(fetcher, store=store)

    assert (result.status, result.method, result.submitted) == ("submitted", "jsonld", 1)
    (candidate,) = state.candidates
    assert candidate.title == "Juniper Kite"
    assert candidate.extracted_by.model == "none:schema.org-jsonld"
    assert candidate.source.snapshot_key in store.objects  # the snapshot really was saved
    assert candidate.source.snapshot_key.startswith("snapshots/venue_site/src_example_1/")

    # Same page again: unchanged, nothing fetched beyond the listing, nothing submitted.
    again, state2 = await run_one(DictFetcher({URL: jsonld_page(SHOW, PAST_SHOW)}), store=store)
    assert again.status == "unchanged"
    assert state2.candidates == []


async def test_detail_pages_are_followed_when_the_listing_has_no_jsonld() -> None:
    detail = "https://venue.example.com/event/juniper-kite/"
    listing = f'<a href="{detail}">Juniper Kite</a>' + "<p>text</p>" * 300
    fetcher = DictFetcher({URL: listing, detail: jsonld_page(SHOW)})
    result, state = await run_one(fetcher)

    assert (result.status, result.method) == ("submitted", "jsonld_detail")
    assert str(state.candidates[0].source.url) == detail  # read from the detail page


async def test_detail_crawl_stops_early_when_pages_have_no_events() -> None:
    links = "".join(f'<a href="/event/e{i}/">e{i}</a>' for i in range(10))
    pages = {URL: links + "<p>Dec 12, Dec 13</p>" * 30}
    pages |= {f"https://venue.example.com/event/e{i}/": "<p>no json-ld</p>" for i in range(10)}
    fetcher = DictFetcher(pages)
    result, _ = await run_one(fetcher, settings=replace(SETTINGS, use_model=False))

    assert result.status == "needs_model"
    assert len(fetcher.requested) == 1 + 3  # the listing, then 3 misses and it gives up


async def test_blocked_site_needs_the_browser() -> None:
    result, _ = await run_one(DictFetcher({}, blocked=(URL,)))
    assert result.status == "needs_browser"


async def test_model_extraction_only_when_there_is_no_structured_data() -> None:
    page = "<html><body>" + "<p>Sat Dec 12 - Juniper Kite - $10</p>" * 60 + "</body></html>"
    listing = ExtractedListing(
        events=[
            ExtractedEvent(
                title="Juniper Kite",
                date="2026-12-12",
                year_shown=False,
                price_min=10,
                ticket_url="https://made-up.example.com/tix",  # not on the page: dropped
                confidence=0.9,
            )
        ]
    )
    extractor = FakeExtractor(listing)
    result, state = await run_one(DictFetcher({URL: page}), extractor)

    assert (result.status, result.method, result.input_tokens) == ("submitted", "model", 500)
    (candidate,) = state.candidates
    assert candidate.uncertain_fields[0].root == "startsAt"  # no time, no year on the page
    assert candidate.starts_at.isoformat() == "2026-12-12T20:00:00-05:00"
    assert candidate.ticket_url is None
    assert candidate.confidence <= 0.85
    assert candidate.extracted_by.model == "fake-model"  # the model that really read it


async def test_content_signal_ai_input_no_keeps_the_page_from_the_model() -> None:
    page = "<p>Sat Dec 12 - Juniper Kite</p>" * 100
    extractor = FakeExtractor(ExtractedListing(events=[]))
    result, _ = await run_one(DictFetcher({URL: page}, signals={"ai-input": "no"}), extractor)

    assert result.status == "needs_model"
    assert extractor.pages == []  # never sent


def test_submit_batches_respect_the_25_candidate_limit() -> None:
    from greenroom_ingest.candidates import CandidateContext, build_candidates
    from greenroom_ingest.structured import ParsedEvent

    ctx = CandidateContext("run-1", "venue_site", "src_1", None, "Example", "America/New_York", "m")
    events = [
        ParsedEvent(
            "jsonld", f"id-{i}", f"Show {i}", datetime(2027, 1, 1 + i % 28, 20, tzinfo=UTC), URL
        )
        for i in range(30)
    ]
    built = build_candidates(events, ctx, {URL: NOW}, {URL: "snapshots/x.html"}, NOW)
    batches = submit_batches("run-1", built.candidates)
    assert [len(b.candidates) for b in batches] == [25, 5]


# ------------------------------------------------------------------------- orchestrator


async def test_table_routing_runs_known_types_and_reports_the_rest() -> None:
    sources = [source(), source("https://social.example.com/x", "src_social_1", "social")]
    state = FakeGreenroom(sources=sources)
    async with Client(build_fake_server(state)) as client:
        tools = McpIngestTools(client)
        specialist = VenueSiteSpecialist(
            SETTINGS, tools, DictFetcher({URL: jsonld_page(SHOW)}), MemorySnapshotStore(),
            NoBrowser(), None, now=NOW,
        )  # fmt: skip
        report = await Orchestrator(tools, [specialist]).run_pass()

    assert [r.status for r in report.results] == ["submitted", "unsupported"]
    assert report.submitted == 1
    # One fetch record per fetched source; the unsupported one was never fetched.
    [fetch] = state.fetches
    assert (fetch.source_id, fetch.status) == ("src_example_1", "ok")
    assert fetch.content_hash
    assert fetch.snapshot_key


async def test_agent_routing_calls_specialists_through_tools() -> None:
    sources = [source(), source("https://social.example.com/x", "src_social_1", "social")]
    state = FakeGreenroom(sources=sources)
    model = ScriptedModel(
        [
            [
                {
                    "tool": "run_specialist",
                    "input": {"source_id": "src_example_1", "specialist": "venue_site"},
                },
                {
                    "tool": "skip_source",
                    "input": {"source_id": "src_social_1", "reason": "no social specialist"},
                },
            ],
            [{"text": "Done: 1 submitted, 1 skipped."}],
        ]
    )
    async with Client(build_fake_server(state)) as client:
        tools = McpIngestTools(client)
        specialist = VenueSiteSpecialist(
            SETTINGS, tools, DictFetcher({URL: jsonld_page(SHOW)}), MemorySnapshotStore(),
            NoBrowser(), None, now=NOW,
        )  # fmt: skip
        orchestrator = Orchestrator(
            tools,
            [specialist],
            routing="agent",
            agent_factory=lambda t: Agent(model=model, tools=t, callback_handler=None),
        )
        report = await orchestrator.run_pass()

    assert sorted(model.seen_tools) == ["run_specialist", "skip_source"]
    assert [r.status for r in report.results] == ["submitted", "unsupported"]
    assert report.orchestrator_input_tokens == 200  # two model turns of 100
    assert len(state.candidates) == 1


# ------------------------------------------------------------------------- the events API

API = "https://venue.example.com/wp-json/tribe/events/v1/events/?categories=live-music"
API_TODAY = API + "&per_page=50&start_date=2026-12-07"
API_PAGE = jsonld_page(SHOW).replace("<head>", f'<head><link rel="alternate" href="{API}">')


def api_event(title: str, slug: str, start: str, **more: Any) -> dict[str, Any]:
    return {
        "title": title,
        "url": f"https://venue.example.com/event/{slug}/",
        "start_date": start,
        "end_date": start,
        "timezone": "America/New_York",
        "all_day": False,
        "description": "<p>Live music.</p>",
        "cost_details": {"values": []},
        "venue": {"venue": "Taproom", "address": "1 Main St", "city": "Asheville"},
        **more,
    }


def api_answer(*events: dict[str, Any], following: str | None = None) -> str:
    answer: dict[str, Any] = {"events": list(events)}
    return json.dumps(answer | ({"next_rest_url": following} if following else {}))


JUNIPER = api_event("Juniper Kite", "juniper-kite", "2026-12-12 21:00:00")
LATE = api_event(
    "Late &#038; Show",
    "late",
    "2027-07-01 19:00:00",
    description="<p>Fun.</p><p>Free and open to all ages.</p>",
)


async def test_the_events_api_is_read_to_the_end_and_replaces_the_page() -> None:
    second = API_TODAY + "&page=2"
    pages = {URL: API_PAGE, API_TODAY: api_answer(JUNIPER, following=second)}
    store = MemorySnapshotStore()
    result, state = await run_one(DictFetcher(pages | {second: api_answer(LATE)}), store=store)

    assert (result.status, result.method, result.submitted) == ("submitted", "events_api", 2)
    juniper, late = result.candidates
    assert juniper.starts_at.isoformat() == "2026-12-12T21:00:00-05:00"
    assert late.starts_at.isoformat() == "2027-07-01T19:00:00-04:00"  # summer time
    assert (late.title, late.price.is_free, late.age_restriction) == (
        "Late & Show",
        True,
        "all_ages",
    )
    assert str(late.source.url) == "https://venue.example.com/event/late/"
    assert late.source.snapshot_key in store.objects
    assert len(state.candidates) == 2


async def test_the_events_api_gives_an_event_the_same_key_as_the_page() -> None:
    from_page, _ = await run_one(DictFetcher({URL: jsonld_page(SHOW)}))
    from_api, _ = await run_one(DictFetcher({URL: API_PAGE, API_TODAY: api_answer(JUNIPER)}))
    assert from_api.candidates[0].candidate_key == from_page.candidates[0].candidate_key


async def test_a_new_event_in_the_api_counts_as_a_change() -> None:
    store = MemorySnapshotStore()
    before = DictFetcher({URL: API_PAGE, API_TODAY: api_answer(JUNIPER)})
    await run_one(before, store=store)
    again, _ = await run_one(before, store=store)
    assert again.status == "unchanged"
    after = DictFetcher({URL: API_PAGE, API_TODAY: api_answer(LATE, JUNIPER)})
    changed, _ = await run_one(after, store=store)
    assert (changed.status, changed.submitted) == ("submitted", 2)


@pytest.mark.parametrize("answer", [None, "<html>Forbidden</html>", "{}", api_answer()])
async def test_the_page_is_read_when_the_events_api_is_no_use(answer: str | None) -> None:
    pages = {URL: API_PAGE} | ({} if answer is None else {API_TODAY: answer})
    result, _ = await run_one(DictFetcher(pages))
    assert (result.status, result.method, result.submitted) == ("submitted", "jsonld", 1)


@pytest.mark.parametrize(
    "href",
    [
        "https://venue.example.com/wp-json/tribe/events/v1/",
        "https://elsewhere.example/wp-json/tribe/events/v1/events/",
    ],
)
async def test_only_the_pages_own_listing_in_the_venues_own_api_is_used(href: str) -> None:
    fetcher = DictFetcher({URL: API_PAGE.replace(API, href)})
    result, _ = await run_one(fetcher)
    assert result.method == "jsonld"
    assert fetcher.requested == [URL]


async def test_listings_that_arent_shows_are_left_out() -> None:
    skating = SHOW | {"name": "AVL Skating Rink - 12/20", "url": "https://venue.example.com/rink"}
    result, _ = await run_one(DictFetcher({URL: jsonld_page(SHOW, skating)}))
    assert [c.title for c in result.candidates] == ["Juniper Kite"]
    assert "skipped 1 listings that aren't shows" in result.notes


# ------------------------------------------------------------------- iCal feeds

FEED = "https://venue.example.com/events.ics"
EVENTS_MANAGER_PAGE = (
    '<link rel="stylesheet" href="/wp-content/plugins/events-manager/em.min.css">'
    '<a href="https://venue.example.com/event/juniper-kite/">Juniper Kite</a>' + "<p>text</p>" * 300
)
FEED_TEXT = """BEGIN:VCALENDAR
VERSION:2.0
BEGIN:VEVENT
UID:101@venue.example.com
DTSTART;TZID=America/New_York:20261212T210000
URL:https://venue.example.com/event/juniper-kite/
SUMMARY:Juniper Kite
END:VEVENT
BEGIN:VEVENT
UID:102@venue.example.com
DTSTART;TZID=America/New_York;VALUE=DATE:20261225
DTEND;TZID=America/New_York;VALUE=DATE:20261226
URL:https://venue.example.com/event/closed/
SUMMARY:CLOSED for CHRISTMAS
END:VEVENT
BEGIN:VEVENT
UID:103@venue.example.com
DTSTART;TZID=America/New_York:20270210T170000
URL:https://venue.example.com/event/old-time-jam/
SUMMARY:OLD-TIME JAM
END:VEVENT
END:VCALENDAR
"""


async def test_an_events_manager_sites_unlinked_feed_is_read_before_its_pages() -> None:
    fetcher = DictFetcher({URL: EVENTS_MANAGER_PAGE, FEED: FEED_TEXT})
    result, _ = await run_one(fetcher)

    assert (result.status, result.method) == ("submitted", "ical")
    assert [c.title for c in result.candidates] == ["Juniper Kite", "OLD-TIME JAM"]
    assert fetcher.requested == [URL, FEED]  # one feed instead of a page per show
    assert "skipped 1 listings that aren't shows" in result.notes


async def test_a_show_read_from_the_feed_keeps_the_key_its_page_gave_it() -> None:
    detail = "https://venue.example.com/event/juniper-kite/"
    from_page, _ = await run_one(DictFetcher({URL: EVENTS_MANAGER_PAGE, detail: jsonld_page(SHOW)}))
    from_feed, _ = await run_one(DictFetcher({URL: EVENTS_MANAGER_PAGE, FEED: FEED_TEXT}))

    assert from_page.method == "jsonld_detail"  # no feed (404): the pages are read instead
    assert from_feed.candidates[0].candidate_key == from_page.candidates[0].candidate_key
