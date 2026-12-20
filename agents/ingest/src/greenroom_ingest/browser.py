"""Fallback for pages plain HTTP can't get: a real browser (Amazon Bedrock AgentCore Browser).

Two kinds of source need it:

- **Blocked**: the site answers scripted requests with 403 (bot protection). Highland Brewing
  and Sierra Nevada do this today.
- **Rendered by JavaScript**: the HTML has no listings until a script runs. Fleetwood's
  calendar is a ticketing widget injected by JavaScript.

AgentCore Browser is a managed, sandboxed Chromium that the agent drives over CDP (Chrome
DevTools Protocol), usually with Playwright. It runs only in AWS and bills per session-second,
so this module defines the interface the specialist uses and ships only a stub. The real
renderer is planned with the AgentCore Runtime deployment (see the README).
"""

from dataclasses import dataclass
from datetime import datetime
from typing import Protocol


@dataclass(frozen=True)
class RenderedPage:
    """The page as a browser saw it after scripts ran."""

    url: str
    html: str
    fetched_at: datetime


class BrowserUnavailable(Exception):
    """No browser is configured in this environment."""


class PageRenderer(Protocol):
    async def render(self, url: str) -> RenderedPage: ...


class NoBrowser:
    """The stub: always says no browser is available.

    The specialist catches BrowserUnavailable and reports the source as `needs_browser`, so a
    pass still finishes and the run summary shows which sources are waiting on the browser.
    """

    async def render(self, url: str) -> RenderedPage:
        raise BrowserUnavailable(f"no browser configured; {url} needs AgentCore Browser")


# What the real implementation will look like (kept here as a sketch, not code to call):
#
#   class AgentCoreBrowser:
#       async def render(self, url: str) -> RenderedPage:
#           # bedrock_agentcore.tools.browser_client.browser_session(region) starts a session
#           # and returns a CDP websocket URL plus signed headers; Playwright connects with
#           # chromium.connect_over_cdp(ws_url, headers=headers), opens the page, waits for
#           # network idle, and returns page.content(). One short session per source, closed
#           # in a `finally`, with the same user agent and robots.txt rules as plain HTTP.
