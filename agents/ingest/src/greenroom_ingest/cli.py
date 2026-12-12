"""Command line: run one ingest pass on this machine against the fake MCP server.

    uv run greenroom-ingest --dry-run                 # all seeded venues, no AWS writes
    uv run greenroom-ingest --dry-run --only grey-eagle --show-candidates
    uv run greenroom-ingest --dry-run --extractor schematron   # read pages with local Ollama
    uv run greenroom-ingest --no-model --out run.json  # skip model extraction, save the report

The fake server (fake_mcp.py) serves the seeded sources and collects the submitted
candidates, so the whole agent runs without AgentCore Gateway or the API.
"""

import argparse
import asyncio
import json
import sys
from pathlib import Path
from typing import Any

import boto3
from mcp import Client

from greenroom_ingest.browser import NoBrowser
from greenroom_ingest.config import EXTRACTOR_NAMES, Settings, settings_from_env
from greenroom_ingest.extract import Extractor, StrandsExtractor
from greenroom_ingest.fake_mcp import FakeGreenroom, build_fake_server
from greenroom_ingest.fetch import PoliteFetcher
from greenroom_ingest.orchestrator import ORCHESTRATOR_PROMPT, Orchestrator, RunReport
from greenroom_ingest.schematron import SchematronExtractor
from greenroom_ingest.seed import seed_sources
from greenroom_ingest.snapshots import LocalSnapshotStore, S3SnapshotStore, SnapshotStore
from greenroom_ingest.tools_client import McpIngestTools
from greenroom_ingest.venue_site import VenueSiteSpecialist

PACKAGE_ROOT = Path(__file__).resolve().parents[2]  # agents/ingest
LOCAL_DIR = PACKAGE_ROOT / ".local"  # git-ignored: HTTP cache and dry-run snapshots


def parse_args(argv: list[str]) -> argparse.Namespace:
    # argparse ≈ commander/yargs: declare flags, get a parsed object back.
    parser = argparse.ArgumentParser(
        prog="greenroom-ingest", description=(__doc__ or "").split("\n")[0]
    )
    parser.add_argument(
        "--dry-run", action="store_true", help="no AWS writes (snapshots stay local)"
    )
    parser.add_argument("--no-model", action="store_true", help="never call the model")
    parser.add_argument(
        "--extractor",
        choices=EXTRACTOR_NAMES,
        help="what reads pages with no structured data: Claude on Bedrock (default), or "
        "Schematron in Ollama on this machine",
    )
    parser.add_argument("--force", action="store_true", help="process sources even if unchanged")
    parser.add_argument(
        "--routing", choices=["table", "agent"], default="table", help="how sources are routed"
    )
    parser.add_argument("--only", action="append", default=[], help="source id or URL substring")
    parser.add_argument("--max-detail-pages", type=int, help="event pages to read per source")
    parser.add_argument("--profile", help="AWS profile for Bedrock and S3 (default: env)")
    parser.add_argument("--out", type=Path, help="write the run report and candidates as JSON")
    parser.add_argument("--show-candidates", action="store_true", help="print each candidate")
    return parser.parse_args(argv)


def make_snapshot_store(settings: Settings, session: boto3.Session) -> SnapshotStore:
    if settings.dry_run or not settings.artifacts_bucket:
        return LocalSnapshotStore(LOCAL_DIR)
    # boto3-stubs (a dev-only package) tells pyright that client("s3") is an S3Client. We
    # only install the S3 stubs, so the overloads for other services stay "unknown".
    s3 = session.client("s3", region_name=settings.region)  # pyright: ignore[reportUnknownMemberType]
    return S3SnapshotStore(settings.artifacts_bucket, s3)


def make_extractor(settings: Settings, session: boto3.Session) -> Extractor | None:
    """The page reader the settings ask for, or None when models are turned off."""
    if not settings.use_model:
        return None
    if settings.extractor == "schematron":
        return SchematronExtractor(model=settings.schematron_model, base_url=settings.ollama_url)
    return StrandsExtractor(settings, session)


async def run(args: argparse.Namespace) -> tuple[RunReport, FakeGreenroom]:
    settings = settings_from_env(
        dry_run=args.dry_run,
        use_model=not args.no_model,
        extractor=args.extractor,
        force=args.force,
        max_detail_pages=args.max_detail_pages,
    )
    if args.profile:
        session = boto3.Session(profile_name=args.profile, region_name=settings.region)
    else:
        session = boto3.Session(region_name=settings.region)
    if not settings.dry_run and not settings.artifacts_bucket:
        print("note: GREENROOM_ARTIFACTS_BUCKET is not set; snapshots stay local", file=sys.stderr)

    state = FakeGreenroom(sources=seed_sources())
    fetcher = PoliteFetcher(settings, cache_dir=LOCAL_DIR / "http-cache")
    try:
        # `async with` enters an async context manager: the MCP session opens here and is
        # closed when the block ends, even on errors (≈ `await using` in TS).
        async with Client(build_fake_server(state)) as client:
            tools = McpIngestTools(client)
            specialist = VenueSiteSpecialist(
                settings=settings,
                tools=tools,
                fetcher=fetcher,
                snapshots=make_snapshot_store(settings, session),
                renderer=NoBrowser(),
                extractor=make_extractor(settings, session),
            )

            def agent_factory(agent_tools: list[Any]) -> Any:
                from strands import Agent
                from strands.models import BedrockModel

                model = BedrockModel(
                    boto_session=session, model_id=settings.model_id, max_tokens=2_000
                )
                return Agent(
                    model=model,
                    system_prompt=ORCHESTRATOR_PROMPT,
                    tools=agent_tools,
                    callback_handler=None,
                )

            orchestrator = Orchestrator(
                tools,
                [specialist],
                max_concurrent_sources=settings.max_concurrent_sources,
                routing=args.routing,
                agent_factory=agent_factory,
            )
            only: list[str] = args.only

            def selected(source: Any) -> bool:
                return not only or any(o in source.source_id or o in str(source.url) for o in only)

            report = await orchestrator.run_pass(only=selected)
    finally:
        await fetcher.aclose()
    return report, state


def print_report(report: RunReport, show_candidates: bool) -> None:
    print(f"ingest run {report.ingest_run_id} (routing: {report.routing})")
    for r in report.results:
        tokens = f", tokens {r.input_tokens}+{r.output_tokens}" if r.input_tokens else ""
        print(
            f"  {r.status:<17} {r.method:<13} {r.submitted:>3} submitted, "
            f"{r.pages_fetched:>2} pages{tokens}  {r.source_id}"
        )
        for note in r.notes:
            print(f"      - {note[:200]}")
        if show_candidates:
            for c in r.candidates:
                print(f"      * {c.starts_at:%Y-%m-%d %H:%M} {c.title}  [{c.age_restriction}]")
    print(f"total submitted: {report.submitted}")


def main(argv: list[str] | None = None) -> int:
    args = parse_args(sys.argv[1:] if argv is None else argv)
    report, state = asyncio.run(run(args))  # asyncio.run starts the event loop for main()
    print_report(report, args.show_candidates)
    if args.out:
        data = report.as_dict()
        data["candidates"] = [
            c.model_dump(mode="json", exclude_none=True) for c in state.candidates
        ]
        args.out.write_text(json.dumps(data, indent=2), encoding="utf-8")
        print(f"wrote {args.out}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
