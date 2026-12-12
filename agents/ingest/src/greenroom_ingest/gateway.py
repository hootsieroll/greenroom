"""Connect to the real tools: AgentCore Gateway, over HTTPS, with every request signed.

Gateway accepts only callers that IAM allows (``bedrock-agentcore:InvokeGateway``), and they
prove who they are with AWS Signature Version 4: a signature over each request, made with the
caller's secret key, which itself is never sent.

``mcp.Client`` speaks the protocol and ``McpIngestTools`` the contract. All this module adds
is the signing, so everything above it is the same code the fake server exercises.
"""

from collections.abc import AsyncGenerator, Generator
from contextlib import asynccontextmanager

import boto3
import httpx2  # the HTTP library inside the mcp package; its clients only accept this one
from botocore.auth import SigV4Auth
from botocore.awsrequest import AWSRequest
from mcp import Client
from mcp.client.streamable_http import streamable_http_client

SERVICE = "bedrock-agentcore"
# Tools that read the database can take ~30 s: Aurora pauses when idle and has to wake up.
TIMEOUT_SECONDS = 60.0


class GatewayConfigError(Exception):
    """The Gateway settings can't work, so nothing was sent."""


class SignedRequests(httpx2.Auth):
    """Signs each request just before it is sent."""

    requires_request_body = True  # the signature covers the body, so httpx2 must load it first

    def __init__(self, session: boto3.Session, region: str) -> None:
        self._session = session
        self._region = region

    # A generator with `yield` in the middle: httpx2 runs it up to the yield, sends the
    # request it gets, and would hand the response back in. One yield means no second try.
    def auth_flow(
        self, request: httpx2.Request
    ) -> Generator[httpx2.Request, httpx2.Response, None]:
        # Asked for on every request, so temporary credentials that were renewed are picked up.
        credentials = self._session.get_credentials()
        if credentials is None:
            raise GatewayConfigError("no AWS credentials to sign Gateway requests with")
        to_sign = AWSRequest(
            method=request.method,
            url=str(request.url),
            data=request.content,
            headers={"Host": request.url.netloc.decode()},
        )
        SigV4Auth(credentials.get_frozen_credentials(), SERVICE, self._region).add_auth(to_sign)
        for name in ("Authorization", "X-Amz-Date", "X-Amz-Security-Token"):
            if name in to_sign.headers:
                request.headers[name] = to_sign.headers[name]
        yield request


# @asynccontextmanager turns a generator into something `async with` accepts: the code before
# `yield` runs on entry, the code after it on exit.
@asynccontextmanager
async def gateway_client(
    url: str,
    session: boto3.Session,
    region: str,
    transport: httpx2.AsyncBaseTransport | None = None,  # tests pass an in-process server
) -> AsyncGenerator[Client]:
    """An open MCP session with the Gateway at ``url`` (the stack's ``GatewayUrl`` output)."""
    if not url.startswith("https://"):
        raise GatewayConfigError(f"the Gateway URL must start with https://, got {url!r}")
    async with (
        httpx2.AsyncClient(
            auth=SignedRequests(session, region), timeout=TIMEOUT_SECONDS, transport=transport
        ) as http,
        # "legacy" is the initialize handshake that every MCP server supports.
        Client(streamable_http_client(url, http_client=http), mode="legacy") as client,
    ):
        yield client
