"""An in-process stand-in for AgentCore Gateway: the four contract tools, no AWS needed.

It speaks real MCP (the agent connects with ``mcp.Client(server)`` exactly as it will connect
to Gateway), lists each tool with its input schema straight from
``packages/contracts/schema/tools/``, validates every call against the generated models, and
keeps what was submitted in memory so a local run can print or save it.
"""

import json
import uuid
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from mcp import types
from mcp.server import Server
from pydantic import BaseModel, ValidationError

from greenroom_ingest.contracts import EventCandidate
from greenroom_ingest.contracts.tools import (
    TOOLS,
    GetSourcesInput,
    LookupEventsInput,
    RecordSourceFetchInput,
    RecordSourceFetchOutput,
    SubmitEventCandidatesInput,
)
from greenroom_ingest.contracts.tools.get_sources_output import SourceRecord
from greenroom_ingest.seed import REPO_ROOT

TOOL_SCHEMA_DIR = REPO_ROOT / "packages" / "contracts" / "schema" / "tools"

DESCRIPTIONS = {
    "get_sources": "List the sources to check in an ingest run.",
    "lookup_events": "Find events Greenroom already knows about.",
    "submit_event_candidates": "Queue extracted event candidates for validation and storage.",
    "record_source_fetch": "Record that a source was fetched, with its content hash.",
}


@dataclass
class FakeGreenroom:
    """The fake server's state: the sources it serves and everything submitted to it."""

    sources: list[SourceRecord]
    submissions: list[SubmitEventCandidatesInput] = field(
        default_factory=lambda: list[SubmitEventCandidatesInput]()
    )
    fetches: list[RecordSourceFetchInput] = field(
        default_factory=lambda: list[RecordSourceFetchInput]()
    )

    @property
    def candidates(self) -> list[EventCandidate]:
        """Every submitted candidate, as the main contract model.

        The tool input model has its own (identical) EventCandidate class, generated from the
        flattened tool schema, so each one is re-read as greenroom_ingest.contracts.EventCandidate.
        """
        # A comprehension with two `for`s flattens a list of lists (≈ flatMap).
        return [
            EventCandidate.model_validate_json(c.model_dump_json(exclude_none=True))
            for batch in self.submissions
            for c in batch.candidates
        ]


def _input_schema(tool: str) -> dict[str, Any]:
    """The tool's input JSON Schema as emitted by packages/contracts (same as Gateway's)."""
    path: Path = TOOL_SCHEMA_DIR / f"{tool}.input.schema.json"
    schema: dict[str, Any] = json.loads(path.read_text(encoding="utf-8"))
    # $schema/$id/$comment are file metadata, not part of a tool definition.
    return {k: v for k, v in schema.items() if k not in ("$schema", "$id", "$comment")}


def _ok(output: BaseModel) -> types.CallToolResult:
    data: dict[str, Any] = output.model_dump(mode="json", exclude_none=True)
    return types.CallToolResult(
        content=[types.TextContent(type="text", text=json.dumps(data))],
        structured_content=data,
    )


def _error(message: str) -> types.CallToolResult:
    return types.CallToolResult(
        content=[types.TextContent(type="text", text=message)], is_error=True
    )


def gateway_name(tool: str) -> str:
    """How AgentCore Gateway lists a tool: ``<target>___<tool>``, the target in kebab-case."""
    return f"{tool.replace('_', '-')}___{tool}"


def build_fake_server(state: FakeGreenroom, gateway_names: bool = False) -> Server[Any]:
    """Build the MCP server. Pass the result to ``mcp.Client(...)`` to connect in-process.

    ``gateway_names=True`` lists the tools under the prefixed names Gateway uses.
    """

    def listed_name(tool: str) -> str:
        return gateway_name(tool) if gateway_names else tool

    async def list_tools(ctx: Any, params: Any) -> types.ListToolsResult:
        return types.ListToolsResult(
            tools=[
                types.Tool(
                    name=listed_name(name),
                    description=DESCRIPTIONS[name],
                    input_schema=_input_schema(name),
                )
                for name in TOOLS
            ]
        )

    async def call_tool(ctx: Any, params: types.CallToolRequestParams) -> types.CallToolResult:
        name = params.name.rsplit("___", 1)[-1] if gateway_names else params.name
        if name not in TOOLS:
            return _error(f"unknown tool {name!r}")
        input_model, output_model = TOOLS[name]
        try:
            # Validate like the real Lambda does with zod: from JSON, strictly.
            request = input_model.model_validate_json(json.dumps(params.arguments or {}))
        except ValidationError as error:
            return _error(f"invalid input for {name}: {error}")

        if isinstance(request, GetSourcesInput):
            sources = [
                s
                for s in state.sources
                if (request.type is None or s.type == request.type)
                and (request.venue_id is None or s.venue_id == request.venue_id)
            ]
            return _ok(output_model.model_validate({"sources": sources}))
        if isinstance(request, LookupEventsInput):
            # No database here, so nothing is "already known".
            return _ok(output_model.model_validate({"events": [], "truncated": False}))
        if isinstance(request, SubmitEventCandidatesInput):
            state.submissions.append(request)
            return _ok(
                output_model.model_validate_json(
                    json.dumps(
                        {"messageId": str(uuid.uuid4()), "acceptedCount": len(request.candidates)}
                    )
                )
            )
        if isinstance(request, RecordSourceFetchInput):
            state.fetches.append(request)
            if request.listing is None or request.status != "ok":
                return _ok(RecordSourceFetchOutput(recorded=True))
            # No database here, so no show is hidden: say so, as the real server would.
            answer = {
                "recorded": True,
                "listing": {
                    "outcome": "skipped",
                    "removed": 0,
                    "restored": 0,
                    "note": "the fake server keeps no shows",
                },
            }
            return _ok(RecordSourceFetchOutput.model_validate_json(json.dumps(answer)))
        return _error(f"{name} is not implemented by the fake server")

    return Server("greenroom-fake-gateway", on_list_tools=list_tools, on_call_tool=call_tool)
