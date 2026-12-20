"""The orchestrator: one ingest pass over every source.

    get_sources → route each source to a specialist → record a result per source

Routing comes in two flavours (ADR-001 asks for the cheap one wherever the source type
already decides):

- ``table`` (default): a plain lookup from source type to specialist. No model calls.
- ``agent``: a Strands agent on Bedrock sees the source list and calls the specialists as
  tools. It costs a few thousand tokens a pass and earns its keep once there are sources a
  table can't route (social posts, flyers, ambiguous pages), and as the hook for retries.

Either way every source ends up with exactly one ``SourceResult``.
"""

import asyncio
import json
import uuid
from collections.abc import Callable
from dataclasses import dataclass, field
from datetime import UTC, datetime
from typing import Any, Literal, Protocol

from greenroom_ingest.contracts.tools import GetSourcesInput, RecordSourceFetchInput
from greenroom_ingest.contracts.tools.get_sources_output import SourceRecord
from greenroom_ingest.contracts.tools.record_source_fetch_input import SourceListing
from greenroom_ingest.tools_client import IngestTools
from greenroom_ingest.venue_site import SourceResult

RoutingMode = Literal["table", "agent"]
FetchStatus = Literal["ok", "unchanged", "failed"]  # RecordSourceFetchInput.status
MAX_LISTED_KEYS = 2000  # MAX_LISTED_CANDIDATE_KEYS in packages/contracts/src/tools.ts


class Specialist(Protocol):
    source_type: str

    async def run(self, source: SourceRecord, ingest_run_id: str) -> SourceResult: ...


@dataclass
class RunReport:
    ingest_run_id: str
    started_at: datetime
    routing: RoutingMode
    results: list[SourceResult] = field(default_factory=lambda: list[SourceResult]())
    orchestrator_input_tokens: int = 0
    orchestrator_output_tokens: int = 0

    @property
    def submitted(self) -> int:
        return sum(r.submitted for r in self.results)  # sum() of a generator ≈ reduce

    def as_dict(self) -> dict[str, Any]:
        return {
            "ingestRunId": self.ingest_run_id,
            "startedAt": self.started_at.isoformat(),
            "routing": self.routing,
            "submitted": self.submitted,
            "orchestratorTokens": {
                "input": self.orchestrator_input_tokens,
                "output": self.orchestrator_output_tokens,
            },
            "sources": [
                {
                    "sourceId": r.source_id,
                    "name": r.name,
                    "url": r.url,
                    "status": r.status,
                    "method": r.method,
                    "pagesFetched": r.pages_fetched,
                    "candidates": len(r.candidates),
                    "submitted": r.submitted,
                    "rejected": r.rejected,
                    "modelTokens": {"input": r.input_tokens, "output": r.output_tokens},
                    "listingCheck": r.listing_check,
                    "notes": r.notes,
                }
                for r in self.results
            ],
        }


def listing_of(result: SourceResult) -> SourceListing | None:
    """The complete listing to send with an "ok" fetch, or None when the read can't vouch for it."""
    if result.listed_keys is None or len(result.listed_keys) > MAX_LISTED_KEYS:
        return None
    data: dict[str, Any] = {"candidateKeys": result.listed_keys}
    if result.listed_through is not None:
        data["listedThrough"] = result.listed_through.isoformat()
    # Through JSON, like the candidates: strict mode wants the wire types (see candidates.py).
    return SourceListing.model_validate_json(json.dumps(data))


def new_ingest_run_id(now: datetime) -> str:
    return f"run-{now:%Y-%m-%d}-{uuid.uuid4().hex[:8]}"  # f"{dt:%Y-%m-%d}" formats a date


def unsupported(source: SourceRecord, reason: str) -> SourceResult:
    return SourceResult(
        source.source_id, source.name, str(source.url), "unsupported", notes=[reason]
    )


class Orchestrator:
    def __init__(
        self,
        tools: IngestTools,
        specialists: list[Specialist],
        max_concurrent_sources: int = 3,
        routing: RoutingMode = "table",
        agent_factory: Callable[[list[Any]], Any] | None = None,
    ) -> None:
        self._tools = tools
        # A dict comprehension builds the routing table: {"venue_site": VenueSiteSpecialist}.
        self._by_type = {s.source_type: s for s in specialists}
        self._limit = asyncio.Semaphore(max_concurrent_sources)
        self._routing: RoutingMode = routing
        self._agent_factory = agent_factory

    async def run_pass(
        self,
        request: GetSourcesInput | None = None,
        only: Callable[[SourceRecord], bool] | None = None,
    ) -> RunReport:
        started = datetime.now(UTC)
        report = RunReport(new_ingest_run_id(started), started, self._routing)
        listed = await self._tools.get_sources(request or GetSourcesInput())
        sources = [s for s in listed.sources if only is None or only(s)]
        if self._routing == "agent":
            await self._run_with_agent(sources, report)
        else:
            # asyncio.gather runs the coroutines concurrently and waits for all of them
            # (≈ Promise.all). The semaphore caps how many run at once.
            report.results = list(
                await asyncio.gather(*(self._route(s, report.ingest_run_id) for s in sources))
            )
        return report

    async def _route(self, source: SourceRecord, ingest_run_id: str) -> SourceResult:
        specialist = self._by_type.get(source.type)
        if specialist is None:
            return unsupported(source, f"no specialist for source type {source.type!r} yet")
        async with self._limit:
            try:
                result = await specialist.run(source, ingest_run_id)
            except Exception as error:  # one broken source must not end the whole pass
                result = SourceResult(source.source_id, source.name, str(source.url), "failed")
                result.notes.append(f"{type(error).__name__}: {error}")
        await self._record_fetch(result, ingest_run_id)
        return result

    async def _record_fetch(self, result: SourceResult, ingest_run_id: str) -> None:
        """Tell Greenroom this source was fetched (record_source_fetch), failures included.

        Only a finished run stores the hash ("ok"/"unchanged"); anything else is "failed",
        which keeps the last good hash so the source is tried again next time. A failure to
        record is noted, not fatal: the S3 latest.json pointer is the fallback.

        A complete read ("ok" with ``listed_keys``) also sends the full list of shows it named,
        and Greenroom hides upcoming shows only this source listed that it no longer names.
        What came of that goes in ``result.listing_check`` and the run summary.
        """
        if result.status == "unchanged":
            status: FetchStatus = "unchanged"
        elif result.status in ("submitted", "no_events"):
            status = "ok"
        else:
            status = "failed"
        ok = status != "failed"
        request = RecordSourceFetchInput(
            source_id=result.source_id,
            ingest_run_id=ingest_run_id,
            fetched_at=result.fetched_at or datetime.now(UTC),
            status=status,
            content_hash=result.content_hash if ok else None,
            snapshot_key=result.snapshot_key if ok else None,
            error=None if ok else ("; ".join(result.notes) or result.status)[:1000],
            listing=listing_of(result) if status == "ok" else None,
        )
        try:
            answer = await self._tools.record_source_fetch(request)
        except Exception as error:
            result.notes.append(f"record_source_fetch failed: {type(error).__name__}: {error}")
            return
        if answer.listing is not None:
            check = answer.listing
            result.listing_check = check.outcome
            if check.removed or check.restored:
                result.notes.append(
                    f"listing check: hid {check.removed} dropped shows, "
                    f"showed {check.restored} again"
                )
            if check.outcome == "held":
                result.notes.append(f"listing check held: {check.note or 'no reason given'}")

    # ---- agent routing ---------------------------------------------------------------

    async def _run_with_agent(self, sources: list[SourceRecord], report: RunReport) -> None:
        from strands import tool  # pyright: ignore[reportUnknownVariableType]  # agent mode only

        by_id = {s.source_id: s for s in sources}
        results: dict[str, SourceResult] = {}

        # @tool turns a typed, documented function into a tool the model can call; Strands
        # builds the tool's JSON Schema from the type hints and the docstring.
        @tool
        async def run_specialist(source_id: str, specialist: str) -> str:
            """Run one source through a specialist and return a one-line result.

            Args:
                source_id: The sourceId to process, from the list you were given.
                specialist: The specialist to use: one of the specialist names you were given.
            """
            source = by_id.get(source_id)
            if source is None:
                return f"error: unknown source_id {source_id!r}"
            if source_id in results:
                return f"already done: {results[source_id].summary()}"
            chosen = self._by_type.get(specialist)
            if chosen is None:
                return f"error: unknown specialist {specialist!r}"
            result = await self._route_to(chosen, source, report.ingest_run_id)
            results[source_id] = result
            return result.summary()

        @tool
        def skip_source(source_id: str, reason: str) -> str:
            """Record that no specialist fits a source, so it is skipped this pass.

            Args:
                source_id: The sourceId to skip.
                reason: Why it is skipped, in a few words.
            """
            source = by_id.get(source_id)
            if source is None:
                return f"error: unknown source_id {source_id!r}"
            results.setdefault(source_id, unsupported(source, f"skipped by orchestrator: {reason}"))
            return "skipped"

        if self._agent_factory is None:
            raise ValueError("agent routing needs an agent_factory")
        agent = self._agent_factory([run_specialist, skip_source])
        listing = [
            {"sourceId": s.source_id, "type": s.type, "name": s.name, "url": str(s.url)}
            for s in sources
        ]
        prompt = (
            f"Specialists: {json.dumps(sorted(self._by_type))}.\n"
            f"Sources ({len(sources)}):\n{json.dumps(listing)}"
        )
        agent_result = await agent.invoke_async(prompt)
        usage = agent_result.metrics.accumulated_usage
        report.orchestrator_input_tokens = int(usage.get("inputTokens", 0))
        report.orchestrator_output_tokens = int(usage.get("outputTokens", 0))

        # Anything the agent didn't get to still gets a result, by table routing.
        for source in sources:
            if source.source_id not in results:
                results[source.source_id] = await self._route(source, report.ingest_run_id)
                results[source.source_id].notes.append("not routed by the agent; ran by table")
        report.results = [results[s.source_id] for s in sources]

    async def _route_to(
        self, specialist: Specialist, source: SourceRecord, ingest_run_id: str
    ) -> SourceResult:
        if specialist.source_type != source.type:
            return unsupported(
                source, f"{specialist.source_type} specialist can't take a {source.type} source"
            )
        return await self._route(source, ingest_run_id)


ORCHESTRATOR_PROMPT = """You run one Greenroom ingest pass. For every source in the list,
call run_specialist with the specialist whose name matches the source type, or skip_source if
none fits. Handle each source exactly once; you may call tools in parallel. When every source
is handled, reply with one short line. Do not repeat the results."""
