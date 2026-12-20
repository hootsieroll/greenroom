"""Save a live source as an eval fixture (pages only; expected.json is written by hand).

    uv run python -m evals.save_fixture the-grey-eagle --source-url https://www.thegreyeagle.com/calendar/

It runs the real specialist once with a recording fetcher (polite, robots.txt-aware), with
the model turned off, and saves every page it asked for, slimmed down to what the agent reads.
Then write ``expected.json`` by reading the saved pages yourself: that hand check is the
whole point of an eval.
"""

import argparse
import asyncio
import json
import re
from dataclasses import replace
from datetime import UTC, datetime

from bs4 import BeautifulSoup, Comment

from evals.harness import FIXTURES_DIR
from greenroom_ingest.browser import NoBrowser
from greenroom_ingest.config import Settings
from greenroom_ingest.fake_mcp import FakeGreenroom, build_fake_server
from greenroom_ingest.fetch import FetchBlocked, FetchResult, PoliteFetcher, SitePolicy
from greenroom_ingest.seed import seed_sources
from greenroom_ingest.snapshots import MemorySnapshotStore
from greenroom_ingest.tools_client import McpIngestTools
from greenroom_ingest.venue_site import VenueSiteSpecialist


class RecordingFetcher:
    def __init__(self, inner: PoliteFetcher) -> None:
        self.inner = inner
        self.pages: dict[str, FetchResult] = {}
        self.blocked: list[str] = []

    async def fetch(self, url: str) -> FetchResult:
        try:
            result = await self.inner.fetch(url)
        except FetchBlocked:
            self.blocked.append(url)
            raise
        self.pages[url] = result
        return result

    async def site_policy(self, url: str) -> SitePolicy:
        return await self.inner.site_policy(url)


# Attributes the agent reads. Everything else (classes, ids, data-*) is dropped.
KEEP_ATTRS = {"href", "type", "rel", "property", "name", "content", "datetime"}


def slim_html(raw: str) -> str:
    """Keep the text, links and JSON-LD the agent reads; drop everything else.

    Safe to run again on a page that's already slim.
    """
    soup = BeautifulSoup(raw, "html.parser")
    for tag in soup(["style", "svg", "noscript", "iframe", "img", "picture", "form", "select"]):
        tag.decompose()
    for link in soup("link"):
        if link.get("type") != "text/calendar":  # iCal feed links are read; others aren't
            link.decompose()
    for script in soup("script"):
        if script.get("type") != "application/ld+json":
            script.decompose()
    for comment in soup.find_all(string=lambda s: isinstance(s, Comment)):
        comment.extract()
    for tag in soup.find_all(True):
        tag.attrs = {k: v for k, v in tag.attrs.items() if k in KEEP_ATTRS}
    return re.sub(r"\n\s*\n+", "\n", str(soup))


def reslim_all() -> None:
    """Apply the current slim_html to every saved page (no network)."""
    for page in sorted(FIXTURES_DIR.glob("*/pages/*.html")):
        page.write_text(slim_html(page.read_text(encoding="utf-8")), encoding="utf-8")


async def save(case: str, source_url: str, max_detail_pages: int) -> None:
    source = next(s for s in seed_sources() if str(s.url) == source_url)
    settings = replace(Settings(), use_model=False, force=True, max_detail_pages=max_detail_pages)
    fetcher = RecordingFetcher(PoliteFetcher(settings))
    state = FakeGreenroom(sources=[source])
    from mcp import Client

    try:
        async with Client(build_fake_server(state)) as client:
            specialist = VenueSiteSpecialist(
                settings, McpIngestTools(client), fetcher, MemorySnapshotStore(), NoBrowser(), None
            )
            result = await specialist.run(source, "fixture")
        policy = await fetcher.site_policy(source_url)
    finally:
        await fetcher.inner.aclose()

    folder = FIXTURES_DIR / case
    (folder / "pages").mkdir(parents=True, exist_ok=True)
    pages: dict[str, str] = {}
    content_types: dict[str, str] = {}
    for i, (url, page) in enumerate(fetcher.pages.items()):
        is_html = "html" in page.content_type
        name = f"{i:03d}.{'html' if is_html else 'txt'}"
        body = slim_html(page.text) if is_html else page.text
        (folder / "pages" / name).write_text(body, encoding="utf-8")
        pages[url] = name
        content_types[url] = page.content_type
    meta = {
        "source": source.model_dump(mode="json", exclude_none=True),
        "now": datetime.now(UTC).replace(microsecond=0).isoformat(),
        "maxDetailPages": max_detail_pages,
        "pages": pages,
        "contentTypes": content_types,
        "blocked": fetcher.blocked,
        "contentSignals": policy.content_signals,
        "expectStatus": result.status,
        "expectMethod": result.method,
    }
    (folder / "case.json").write_text(json.dumps(meta, indent=2) + "\n", encoding="utf-8")
    print(f"saved {len(pages)} page(s) to {folder}; status {result.status}, method {result.method}")


def main() -> None:
    parser = argparse.ArgumentParser(description=(__doc__ or "").split("\n")[0])
    parser.add_argument("case", nargs="?")
    parser.add_argument("--source-url")
    parser.add_argument("--reslim", action="store_true", help="re-slim saved pages and exit")
    parser.add_argument("--max-detail-pages", type=int, default=5)
    args = parser.parse_args()
    if args.reslim:
        reslim_all()
        return
    if not args.case or not args.source_url:
        parser.error("give a case name and --source-url")
    asyncio.run(save(args.case, args.source_url, args.max_detail_pages))


if __name__ == "__main__":
    main()
