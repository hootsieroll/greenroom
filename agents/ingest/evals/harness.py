"""Replay saved pages through the real venue-site specialist, with no network.

A fixture is a folder under ``evals/fixtures/<case>/``:

    case.json      the SourceRecord, the pass's "now", page files by URL, what to expect
    pages/*.html   pages saved by ``save_fixture.py`` (slimmed: no CSS, SVG or scripts
                   other than JSON-LD)
    expected.json  hand-checked expected candidates (only the fields that are scored)

The harness serves those pages from a ``FixtureFetcher`` and runs the specialist against the
in-process fake MCP server, so what's measured is exactly what a real pass would submit.
"""

import json
from dataclasses import dataclass, field
from datetime import datetime
from pathlib import Path
from typing import Any

from mcp import Client

from greenroom_ingest.browser import NoBrowser
from greenroom_ingest.config import Settings
from greenroom_ingest.contracts import EventCandidate
from greenroom_ingest.contracts.tools.get_sources_output import SourceRecord
from greenroom_ingest.extract import Extractor
from greenroom_ingest.fake_mcp import FakeGreenroom, build_fake_server
from greenroom_ingest.fetch import FetchBlocked, FetchError, FetchResult, SitePolicy
from greenroom_ingest.snapshots import MemorySnapshotStore
from greenroom_ingest.structured import soup_of
from greenroom_ingest.tools_client import McpIngestTools
from greenroom_ingest.venue_site import SourceResult, VenueSiteSpecialist

FIXTURES_DIR = Path(__file__).parent / "fixtures"


@dataclass
class Case:
    name: str
    folder: Path
    source: SourceRecord
    now: datetime
    max_detail_pages: int
    pages: dict[str, str]  # URL -> file name under pages/
    content_types: dict[str, str]
    blocked: list[str]  # URLs that answer 403
    content_signals: dict[str, str]
    expect_status: str
    expect_method: str
    needs_model: bool
    expect_status_without_model: str
    expected: list[dict[str, Any]] = field(default_factory=lambda: list[dict[str, Any]]())


def load_case(folder: Path) -> Case:
    meta: dict[str, Any] = json.loads((folder / "case.json").read_text(encoding="utf-8"))
    expected_path = folder / "expected.json"
    expected: list[dict[str, Any]] = (
        json.loads(expected_path.read_text(encoding="utf-8")) if expected_path.exists() else []
    )
    return Case(
        name=folder.name,
        folder=folder,
        source=SourceRecord.model_validate_json(json.dumps(meta["source"])),
        now=datetime.fromisoformat(meta["now"]),
        max_detail_pages=int(meta.get("maxDetailPages", 5)),
        pages=meta.get("pages", {}),
        content_types=meta.get("contentTypes", {}),
        blocked=meta.get("blocked", []),
        content_signals=meta.get("contentSignals", {}),
        expect_status=meta["expectStatus"],
        expect_method=meta.get("expectMethod", "none"),
        needs_model=bool(meta.get("needsModel", False)),
        expect_status_without_model=meta.get("expectStatusWithoutModel", "needs_model"),
        expected=expected,
    )


def load_cases(names: list[str] | None = None) -> list[Case]:
    folders = sorted(p for p in FIXTURES_DIR.iterdir() if (p / "case.json").exists())
    return [load_case(f) for f in folders if not names or f.name in names]


class FixtureFetcher:
    """A Fetcher that serves saved pages. Unknown URLs are 404s, as if the site had no page.

    With ``model_only``, it hides everything the specialist could read without a model: only
    the listing page is served, with its JSON-LD removed.
    """

    def __init__(self, case: Case, model_only: bool = False) -> None:
        self._case = case
        self._model_only = model_only
        self.requested: list[str] = []

    async def fetch(self, url: str) -> FetchResult:
        self.requested.append(url)
        if url in self._case.blocked:
            raise FetchBlocked(f"{url}: HTTP 403 (fixture)")
        name = self._case.pages.get(url)
        if name is None or (self._model_only and url != str(self._case.source.url)):
            raise FetchError(f"{url}: HTTP 404 (not in fixture)")
        body = (self._case.folder / "pages" / name).read_bytes()
        if self._model_only:
            soup = soup_of(body.decode())
            for script in soup.find_all("script"):
                script.decompose()
            body = str(soup).encode()
        return FetchResult(
            url=url,
            status=200,
            content_type=self._case.content_types.get(url, "text/html; charset=UTF-8"),
            body=body,
            fetched_at=self._case.now,
        )

    async def site_policy(self, url: str) -> SitePolicy:
        return SitePolicy(content_signals=dict(self._case.content_signals))


@dataclass
class CaseRun:
    case: Case
    result: SourceResult
    candidates: list[EventCandidate]
    requested: list[str]


async def run_case(
    case: Case, extractor: Extractor | None, settings: Settings, model_only: bool = False
) -> CaseRun:
    state = FakeGreenroom(sources=[case.source])
    fetcher = FixtureFetcher(case, model_only)
    async with Client(build_fake_server(state)) as client:
        specialist = VenueSiteSpecialist(
            settings=settings,
            tools=McpIngestTools(client),
            fetcher=fetcher,
            snapshots=MemorySnapshotStore(),
            renderer=NoBrowser(),
            extractor=extractor,
            now=case.now,
        )
        result = await specialist.run(case.source, ingest_run_id=f"eval-{case.name}")
    return CaseRun(case, result, state.candidates, fetcher.requested)
