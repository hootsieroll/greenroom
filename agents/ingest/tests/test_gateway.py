"""The Gateway client, against the fake server over real MCP-on-HTTP (in-process, no network)."""

from collections.abc import AsyncGenerator
from contextlib import asynccontextmanager
from typing import Any

import boto3
import httpx2
import pytest
from botocore.auth import SigV4Auth
from botocore.awsrequest import AWSRequest
from mcp import Client, types
from mcp.server import Server

from greenroom_ingest.contracts.tools import GetSourcesInput
from greenroom_ingest.fake_mcp import FakeGreenroom, build_fake_server
from greenroom_ingest.gateway import SERVICE, GatewayConfigError, gateway_client
from greenroom_ingest.seed import seed_sources
from greenroom_ingest.tools_client import McpIngestTools, ToolCallError

pytestmark = pytest.mark.anyio

URL = "https://example.gateway.bedrock-agentcore.us-east-1.amazonaws.com/mcp"
REGION = "us-east-1"
# Made-up credentials: signing is arithmetic, so it works without AWS.
SESSION = boto3.Session("AKIDEXAMPLE", "not-a-real-secret", "a-session-token", REGION)


class RecordingTransport(httpx2.AsyncBaseTransport):
    """Passes requests to the in-process server and keeps them for the test to look at."""

    def __init__(self, inner: httpx2.AsyncBaseTransport) -> None:
        self.inner = inner
        self.requests: list[httpx2.Request] = []

    async def handle_async_request(self, request: httpx2.Request) -> httpx2.Response:
        self.requests.append(request)
        return await self.inner.handle_async_request(request)


@asynccontextmanager
async def fake_gateway(state: FakeGreenroom) -> AsyncGenerator[RecordingTransport]:
    server = build_fake_server(state, gateway_names=True)
    app = server.streamable_http_app(json_response=True, host="0.0.0.0")
    async with app.router.lifespan_context(app):
        yield RecordingTransport(httpx2.ASGITransport(app))


def expected_signature(request: httpx2.Request) -> str:
    """Sign the same request again, the way the server side would check it."""
    again = AWSRequest(
        method=request.method,
        url=str(request.url),
        data=request.content,
        headers={"Host": request.headers["host"]},
    )
    credentials = SESSION.get_credentials()
    assert credentials is not None
    signer = SigV4Auth(credentials.get_frozen_credentials(), SERVICE, REGION)
    again.context["timestamp"] = request.headers["x-amz-date"]
    again.headers["X-Amz-Date"] = request.headers["x-amz-date"]
    again.headers["X-Amz-Security-Token"] = request.headers["x-amz-security-token"]
    return signer.signature(signer.string_to_sign(again, signer.canonical_request(again)), again)


async def test_tools_work_over_http_and_every_request_is_signed() -> None:
    state = FakeGreenroom(sources=seed_sources())
    async with (
        fake_gateway(state) as transport,
        gateway_client(URL, SESSION, REGION, transport) as client,
    ):
        listed = await McpIngestTools(client).get_sources(GetSourcesInput())

    assert len(listed.sources) == len(state.sources)
    assert len(transport.requests) >= 3  # initialize, list tools, call the tool
    for request in transport.requests:
        authorization = request.headers["authorization"]
        assert f"/{REGION}/{SERVICE}/aws4_request" in authorization
        assert authorization.endswith(f"Signature={expected_signature(request)}")
        assert "not-a-real-secret" not in str(request.headers)


async def test_plain_http_is_refused() -> None:
    with pytest.raises(GatewayConfigError, match="https"):
        async with gateway_client("http://example.com/mcp", SESSION, REGION):
            pass


async def test_a_crash_report_sent_as_a_normal_answer_is_retried_then_reported() -> None:
    """A Lambda that dies (say, while the database wakes) answers with JSON of another shape."""
    calls = 0

    async def list_tools(ctx: Any, params: Any) -> types.ListToolsResult:
        return types.ListToolsResult(tools=[])

    async def call_tool(ctx: Any, params: Any) -> types.CallToolResult:
        nonlocal calls  # assign to the outer variable instead of making a new local one
        calls += 1
        crash = '{"errorMessage": "Task timed out after 30.00 seconds"}'
        return types.CallToolResult(content=[types.TextContent(type="text", text=crash)])

    server: Server[Any] = Server("crashing", on_list_tools=list_tools, on_call_tool=call_tool)
    async with Client(server) as client:
        tools = McpIngestTools(client, get_sources_delays=(0.0, 0.0))
        with pytest.raises(ToolCallError, match="timed out"):
            await tools.get_sources(GetSourcesInput())

    assert calls == 3  # the first try and two retries
