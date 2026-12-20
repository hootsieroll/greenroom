"""The agent's only door to Greenroom: the MCP tools from the contract.

``IngestTools`` is what the orchestrator and specialists depend on. ``McpIngestTools``
implements it over any MCP connection: the in-process fake server for local runs
(``fake_mcp.py``), or AgentCore Gateway once the agent is deployed. Inputs are validated
against the generated tool models before sending, and outputs after receiving.
"""

import asyncio
import json
from typing import Any, Protocol, TypeVar

from mcp import Client
from pydantic import BaseModel, ValidationError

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


class ToolCallError(Exception):
    """The tool returned an error result (for example, the server rejected the input)."""


class IngestTools(Protocol):
    async def get_sources(self, request: GetSourcesInput) -> GetSourcesOutput: ...

    async def lookup_events(self, request: LookupEventsInput) -> LookupEventsOutput: ...

    async def submit_event_candidates(
        self, request: SubmitEventCandidatesInput
    ) -> SubmitEventCandidatesOutput: ...

    async def record_source_fetch(
        self, request: RecordSourceFetchInput
    ) -> RecordSourceFetchOutput: ...


# A TypeVar is a generic type parameter, like <T extends BaseModel> in TS.
OutputT = TypeVar("OutputT", bound=BaseModel)


class McpIngestTools:
    """IngestTools over an open ``mcp.Client`` session."""

    def __init__(self, client: Client, get_sources_delays: tuple[float, ...] = ()) -> None:
        """``get_sources_delays``: seconds to wait before each retry of ``get_sources``."""
        self._client = client
        self._get_sources_delays = get_sources_delays
        self._names: dict[str, str] | None = None  # contract name -> name on this server

    async def _server_name(self, name: str) -> str:
        """The server's name for a tool.

        AgentCore Gateway prefixes each tool with its target, so ``get_sources`` is listed
        as ``get-sources___get_sources``. The fake server uses the bare names.
        """
        if self._names is None:
            listed = await self._client.list_tools()
            self._names = {}
            for tool in listed.tools:
                bare = tool.name.rsplit("___", 1)[-1]  # split once, from the right
                self._names[bare] = tool.name
        return self._names.get(name, name)

    async def get_sources(self, request: GetSourcesInput) -> GetSourcesOutput:
        # The first call of a pass, so it's the one that finds the database asleep. It only
        # reads, so asking again is safe.
        for delay in self._get_sources_delays:
            try:
                return await self._call("get_sources", request, GetSourcesOutput)
            except ToolCallError:
                await asyncio.sleep(delay)
        return await self._call("get_sources", request, GetSourcesOutput)

    async def lookup_events(self, request: LookupEventsInput) -> LookupEventsOutput:
        return await self._call("lookup_events", request, LookupEventsOutput)

    async def submit_event_candidates(
        self, request: SubmitEventCandidatesInput
    ) -> SubmitEventCandidatesOutput:
        return await self._call("submit_event_candidates", request, SubmitEventCandidatesOutput)

    async def record_source_fetch(self, request: RecordSourceFetchInput) -> RecordSourceFetchOutput:
        return await self._call("record_source_fetch", request, RecordSourceFetchOutput)

    async def _call(self, name: str, request: BaseModel, output: type[OutputT]) -> OutputT:
        # mode="json" turns datetimes and URLs into strings; exclude_none drops unset optional
        # fields (the contract has no nulls).
        arguments: dict[str, Any] = request.model_dump(mode="json", exclude_none=True)
        result = await self._client.call_tool(await self._server_name(name), arguments)
        text = "".join(getattr(block, "text", "") for block in result.content)
        if result.is_error:
            raise ToolCallError(f"{name} failed: {text or 'no details'}")
        # Prefer structured content; fall back to the JSON text block.
        raw = json.dumps(result.structured_content) if result.structured_content else text
        try:
            return output.model_validate_json(raw)
        except ValidationError as error:
            # Such as a Lambda's crash report passed on as if it were a normal answer.
            raise ToolCallError(f"{name} gave an unexpected answer: {text[:300]}") from error
