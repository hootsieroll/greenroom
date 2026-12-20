"""PoliteFetcher: robots.txt, Content-Signal, blocking and caching, over a mock transport."""

from dataclasses import replace
from pathlib import Path

import httpx
import pytest

from greenroom_ingest.config import Settings
from greenroom_ingest.fetch import (
    FetchBlocked,
    PoliteFetcher,
    RobotsDisallowed,
    parse_content_signals,
)

ROBOTS = """
User-agent: *
Content-Signal: search=yes, ai-train=no, ai-input=no
Crawl-delay: 0
Disallow: /private/

User-agent: GPTBot
Content-Signal: search=no
Disallow: /
"""

SETTINGS = replace(Settings(), min_delay_seconds=0.0)


def test_content_signals_apply_only_to_our_groups() -> None:
    signals = parse_content_signals(ROBOTS, "GreenroomBot")
    assert signals == {"search": "yes", "ai-train": "no", "ai-input": "no"}


def make_fetcher(handler: httpx.MockTransport, cache_dir: Path | None = None) -> PoliteFetcher:
    return PoliteFetcher(SETTINGS, cache_dir=cache_dir, transport=handler)


# Async tests: anyio's pytest plugin (installed with mcp) runs `async def` tests marked
# @pytest.mark.anyio on an event loop (conftest.py picks asyncio).
@pytest.mark.anyio
async def test_obeys_robots_and_reports_content_signals() -> None:
    seen: list[str] = []

    def handle(request: httpx.Request) -> httpx.Response:
        seen.append(f"{request.url.path} {request.headers['user-agent'][:13]}")
        if request.url.path == "/robots.txt":
            return httpx.Response(200, text=ROBOTS)
        return httpx.Response(200, text="<html>ok</html>", headers={"content-type": "text/html"})

    fetcher = make_fetcher(httpx.MockTransport(handle))
    page = await fetcher.fetch("https://venue.example.com/calendar/")
    assert page.text == "<html>ok</html>"
    with pytest.raises(RobotsDisallowed):
        await fetcher.fetch("https://venue.example.com/private/x")
    policy = await fetcher.site_policy("https://venue.example.com/")
    assert policy.allows_ai_input is False
    # robots.txt once, the page once; the disallowed URL was never requested.
    assert seen == ["/robots.txt GreenroomBot/", "/calendar/ GreenroomBot/"]
    await fetcher.aclose()


@pytest.mark.anyio
async def test_403_means_blocked() -> None:
    fetcher = make_fetcher(httpx.MockTransport(lambda request: httpx.Response(403)))
    with pytest.raises(FetchBlocked):
        await fetcher.fetch("https://brewery.example.com/calendar/")
    await fetcher.aclose()


@pytest.mark.anyio
async def test_disk_cache_sends_conditional_requests(tmp_path: Path) -> None:
    # tmp_path is a pytest fixture: a fresh temporary folder for this test.
    conditional: list[str | None] = []

    def handle(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/robots.txt":
            return httpx.Response(404)
        conditional.append(request.headers.get("if-none-match"))
        if request.headers.get("if-none-match") == '"v1"':
            return httpx.Response(304)
        return httpx.Response(200, text="first", headers={"etag": '"v1"'})

    first = make_fetcher(httpx.MockTransport(handle), cache_dir=tmp_path)
    assert (await first.fetch("https://venue.example.com/")).text == "first"
    await first.aclose()

    second = make_fetcher(httpx.MockTransport(handle), cache_dir=tmp_path)
    page = await second.fetch("https://venue.example.com/")
    assert page.text == "first"
    assert page.from_cache
    assert conditional == [None, '"v1"']
    await second.aclose()
