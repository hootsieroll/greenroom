"""The complete listing a read sends with record_source_fetch, so Greenroom can hide shows a
venue dropped from its calendar: which reads may send one, what is in it, and what the run
summary says about the answer.
"""

from dataclasses import replace
from datetime import datetime
from typing import Any

import pytest
from mcp import Client
from test_pipeline import (
    API_PAGE,
    API_TODAY,
    FEED,
    FEED_TEXT,
    JUNIPER,
    LATE,
    PAST_SHOW,
    SETTINGS,
    SHOW,
    URL,
    DictFetcher,
    FakeExtractor,
    api_answer,
    jsonld_page,
    run_one,
    source,
)

from greenroom_ingest.browser import NoBrowser
from greenroom_ingest.candidates import candidate_key
from greenroom_ingest.contracts.tools import (
    GetSourcesInput,
    GetSourcesOutput,
    LookupEventsInput,
    LookupEventsOutput,
    RecordSourceFetchInput,
    RecordSourceFetchOutput,
    SubmitEventCandidatesInput,
    SubmitEventCandidatesOutput,
)
from greenroom_ingest.extract import ExtractedEvent, ExtractedListing
from greenroom_ingest.fake_mcp import FakeGreenroom, build_fake_server
from greenroom_ingest.orchestrator import Orchestrator, listing_of
from greenroom_ingest.snapshots import MemorySnapshotStore
from greenroom_ingest.tools_client import McpIngestTools
from greenroom_ingest.venue_site import MAX_API_PAGES, SourceResult, VenueSiteSpecialist

pytestmark = pytest.mark.anyio

SOURCE_ID = "src_example_1"


def key(url: str) -> str:
    return candidate_key("venue_site", SOURCE_ID, url)


async def test_a_jsonld_read_lists_every_show_it_named_past_ones_included() -> None:
    result, _ = await run_one(DictFetcher({URL: jsonld_page(SHOW, PAST_SHOW)}))

    assert result.method == "jsonld"
    # Both have the same URL, so the same key: one entry. Past shows are named too (harmless:
    # Greenroom only ever compares upcoming ones).
    assert result.listed_keys == [key(SHOW["url"])]
    assert result.listed_through is not None
    assert result.listed_through.isoformat() == "2026-12-12T21:00:00-05:00"


async def test_listings_that_arent_shows_are_not_named_so_an_old_one_can_be_hidden() -> None:
    result, _ = await run_one(DictFetcher({URL: EVENTS_MANAGER_FEED_PAGE, FEED: FEED_TEXT}))

    assert result.method == "ical"
    assert result.listed_keys is not None
    closed = [k for k in result.listed_keys if k == key("https://venue.example.com/event/closed/")]
    assert closed == []  # "CLOSED for CHRISTMAS" is no show
    assert len(result.listed_keys) == 2


EVENTS_MANAGER_FEED_PAGE = (
    '<link rel="stylesheet" href="/wp-content/plugins/events-manager/em.min.css">'
    '<a href="https://venue.example.com/event/juniper-kite/">Juniper Kite</a>' + "<p>text</p>" * 300
)


async def test_the_events_api_read_to_the_end_lists_its_shows() -> None:
    second = API_TODAY + "&page=2"
    pages = {URL: API_PAGE, API_TODAY: api_answer(JUNIPER, following=second)}
    result, _ = await run_one(DictFetcher(pages | {second: api_answer(LATE)}))

    assert result.method == "events_api"
    assert result.listed_keys == sorted(
        [
            key("https://venue.example.com/event/juniper-kite/"),
            key("https://venue.example.com/event/late/"),
        ]
    )


async def test_an_events_api_cut_off_after_its_page_limit_lists_nothing() -> None:
    pages: dict[str, str] = {URL: API_PAGE}
    page_url = API_TODAY
    for n in range(MAX_API_PAGES):
        following = f"{API_TODAY}&page={n + 2}"
        pages[page_url] = api_answer(JUNIPER, following=following)
        page_url = following
    result, _ = await run_one(DictFetcher(pages))

    assert result.method == "events_api"
    assert result.listed_keys is None
    assert result.incomplete is not None
    assert "more pages" in result.incomplete


async def test_a_detail_crawl_with_a_page_that_failed_lists_nothing() -> None:
    good = "https://venue.example.com/event/juniper-kite/"
    gone = "https://venue.example.com/event/gone/"
    listing = f'<a href="{good}">Juniper Kite</a><a href="{gone}">Gone</a>' + "<p>text</p>" * 300
    result, _ = await run_one(DictFetcher({URL: listing, good: jsonld_page(SHOW)}))

    assert (result.status, result.method) == ("submitted", "jsonld_detail")
    assert result.listed_keys is None


async def test_a_detail_crawl_that_read_every_page_lists_its_shows() -> None:
    good = "https://venue.example.com/event/juniper-kite/"
    listing = f'<a href="{good}">Juniper Kite</a>' + "<p>text</p>" * 300
    result, _ = await run_one(DictFetcher({URL: listing, good: jsonld_page(SHOW)}))

    assert result.method == "jsonld_detail"
    assert result.listed_keys == [key(good)]


async def test_a_model_read_never_lists_its_shows() -> None:
    page = "<html><body>" + "<p>Sat Dec 12 - Juniper Kite</p>" * 60 + "</body></html>"
    listing = ExtractedListing(
        events=[
            ExtractedEvent(
                title="Juniper Kite", date="2026-12-12", year_shown=False, confidence=0.9
            )
        ]
    )
    result, _ = await run_one(DictFetcher({URL: page}), FakeExtractor(listing))

    assert (result.status, result.method) == ("submitted", "model")
    assert result.listed_keys is None
    assert result.incomplete is not None
    assert "model" in result.incomplete


def test_a_listing_too_long_for_the_contract_is_not_sent() -> None:
    def with_keys(n: int) -> SourceResult:
        result = SourceResult(SOURCE_ID, "Example", URL, "submitted")
        result.listed_keys = [f"k{i}" for i in range(n)]
        return result

    assert listing_of(with_keys(2001)) is None
    sent = listing_of(with_keys(3))
    assert sent is not None
    assert len(sent.candidate_keys) == 3


# ------------------------------------------------------------------- orchestrator


async def test_the_listing_goes_with_an_ok_fetch_and_the_answer_is_reported() -> None:
    state = FakeGreenroom(sources=[source()])
    async with Client(build_fake_server(state)) as client:
        tools = McpIngestTools(client)
        specialist = _specialist(tools, DictFetcher({URL: jsonld_page(SHOW)}))
        report = await Orchestrator(tools, [specialist]).run_pass()

    [fetch] = state.fetches
    assert fetch.status == "ok"
    assert fetch.listing is not None
    assert [k.root for k in fetch.listing.candidate_keys] == [key(SHOW["url"])]
    assert report.results[0].listing_check == "skipped"  # the fake server keeps no shows
    assert report.as_dict()["sources"][0]["listingCheck"] == "skipped"


async def test_a_model_read_sends_no_listing() -> None:
    page = "<html><body>" + "<p>Sat Dec 12 - Juniper Kite</p>" * 60 + "</body></html>"
    extractor = FakeExtractor(
        ExtractedListing(
            events=[
                ExtractedEvent(
                    title="Juniper Kite", date="2026-12-12", year_shown=False, confidence=0.9
                )
            ]
        )
    )
    state = FakeGreenroom(sources=[source()])
    async with Client(build_fake_server(state)) as client:
        tools = McpIngestTools(client)
        specialist = _specialist(tools, DictFetcher({URL: page}), extractor)
        await Orchestrator(tools, [specialist]).run_pass()

    [fetch] = state.fetches
    assert (fetch.status, fetch.listing) == ("ok", None)


class HeldTools:
    """IngestTools whose record_source_fetch answers as Greenroom does when it holds a check."""

    def __init__(self) -> None:
        self.fetches: list[RecordSourceFetchInput] = []

    async def get_sources(self, request: GetSourcesInput) -> GetSourcesOutput:
        return GetSourcesOutput(sources=[source()])

    async def lookup_events(self, request: LookupEventsInput) -> LookupEventsOutput:
        return LookupEventsOutput(events=[], truncated=False)

    async def submit_event_candidates(
        self, request: SubmitEventCandidatesInput
    ) -> SubmitEventCandidatesOutput:
        return SubmitEventCandidatesOutput.model_validate(
            {"messageId": "0190f6a8-1c2b-7d3e-8f40-123456789abc", "acceptedCount": 1}
        )

    async def record_source_fetch(self, request: RecordSourceFetchInput) -> RecordSourceFetchOutput:
        self.fetches.append(request)
        return RecordSourceFetchOutput.model_validate(
            {
                "recorded": True,
                "listing": {
                    "outcome": "held",
                    "removed": 0,
                    "restored": 1,
                    "note": "12 of 30 shows are no longer listed",
                },
            }
        )


async def test_a_held_check_is_noted_in_the_run_summary() -> None:
    tools = HeldTools()
    specialist = _specialist(tools, DictFetcher({URL: jsonld_page(SHOW)}))
    report = await Orchestrator(tools, [specialist]).run_pass()

    [result] = report.results
    assert result.listing_check == "held"
    assert "listing check: hid 0 dropped shows, showed 1 again" in result.notes
    assert "listing check held: 12 of 30 shows are no longer listed" in result.notes


def _specialist(
    tools: Any, fetcher: DictFetcher, extractor: FakeExtractor | None = None
) -> VenueSiteSpecialist:
    now = datetime.fromisoformat("2026-12-07T17:00:00+00:00")
    return VenueSiteSpecialist(
        replace(SETTINGS), tools, fetcher, MemorySnapshotStore(), NoBrowser(), extractor, now=now
    )
