"""Polite HTTP fetching: robots.txt, one request per host at a time, and a small cache.

The venue-site specialist never calls httpx directly; it asks a ``Fetcher``. That keeps the
politeness rules in one place and lets tests and evals swap in saved pages
(``evals/harness.py``) without touching the network.
"""

import asyncio
import hashlib
import json
import time
from dataclasses import dataclass, field
from datetime import UTC, datetime
from pathlib import Path
from typing import Protocol
from urllib.parse import urlsplit
from urllib.robotparser import RobotFileParser

import httpx

from greenroom_ingest.config import ROBOTS_AGENT_NAME, Settings


@dataclass(frozen=True)
class FetchResult:
    """One fetched page. ``body`` is the raw bytes; ``text`` decodes it."""

    url: str  # final URL, after redirects
    status: int
    content_type: str
    body: bytes
    fetched_at: datetime
    from_cache: bool = False

    # @property makes a method read like a field: `result.text` (≈ a TS getter).
    @property
    def text(self) -> str:
        # errors="replace" swaps undecodable bytes for "�" instead of raising.
        return self.body.decode("utf-8", errors="replace")


# Custom exceptions are plain classes that extend Exception (≈ `class X extends Error {}`).
class FetchError(Exception):
    """The page could not be fetched (network error, timeout, 404, 5xx...)."""


class FetchBlocked(FetchError):
    """The site refused a scripted request (401, 403, 429...): try a real browser instead."""


class RobotsDisallowed(FetchError):
    """robots.txt asks us not to fetch this URL, so we don't."""


@dataclass(frozen=True)
class SitePolicy:
    """What a site's robots.txt says about us."""

    crawl_delay: float | None = None
    # Content-Signal (https://contentsignals.org), for example {"ai-input": "no"}.
    # `field(default_factory=dict)` gives each instance its own dict. A plain `= {}` default
    # would be shared by every instance, a classic Python trap.
    content_signals: dict[str, str] = field(default_factory=lambda: dict[str, str]())

    @property
    def allows_ai_input(self) -> bool:
        """False when the site says its content must not be fed to AI models."""
        return self.content_signals.get("ai-input", "").lower() != "no"


# A Protocol is a structural interface, exactly like a TS `interface`: any class with these
# methods matches, without inheriting from it.
class Fetcher(Protocol):
    async def fetch(self, url: str) -> FetchResult: ...

    async def site_policy(self, url: str) -> SitePolicy: ...


def parse_content_signals(robots_txt: str, agent_name: str) -> dict[str, str]:
    """Collect Content-Signal values from the robots.txt groups that apply to us.

    Python's RobotFileParser ignores this newer directive, so we read it ourselves: a group
    applies if one of its User-agent lines is `*` or our own name.
    """
    signals: dict[str, str] = {}
    group_agents: list[str] = []
    in_rules = False  # True once the current group has had a non-User-agent line
    for raw_line in robots_txt.splitlines():
        line = raw_line.split("#", 1)[0].strip()
        if ":" not in line:
            continue
        # str.partition splits on the first ":" into (before, sep, after).
        key, _, value = line.partition(":")
        key, value = key.strip().lower(), value.strip()
        if key == "user-agent":
            if in_rules:  # a User-agent after rules starts a new group
                group_agents, in_rules = [], False
            group_agents.append(value.lower())
            continue
        in_rules = True
        applies = "*" in group_agents or agent_name.lower() in group_agents
        if key == "content-signal" and applies:
            for pair in value.split(","):
                name, _, setting = pair.partition("=")
                if name.strip():
                    signals[name.strip().lower()] = setting.strip().lower()
    return signals


class PoliteFetcher:
    """Fetches pages over plain HTTP, politely.

    - Identifies itself with Settings.user_agent.
    - Reads each host's robots.txt once and obeys Disallow and Crawl-delay.
    - Waits at least Settings.min_delay_seconds between requests to the same host.
    - Remembers responses for the rest of the run, and optionally on disk with their ETag /
      Last-Modified, so repeated local runs send conditional requests (304s are cheap).
    """

    def __init__(
        self,
        settings: Settings,
        cache_dir: Path | None = None,
        transport: httpx.AsyncBaseTransport | None = None,  # tests pass httpx.MockTransport
    ) -> None:
        self._settings = settings
        self._cache_dir = cache_dir
        self._client = httpx.AsyncClient(
            headers={"User-Agent": settings.user_agent},
            timeout=settings.request_timeout_seconds,
            follow_redirects=True,
            transport=transport,
        )
        self._robots: dict[str, tuple[RobotFileParser | None, SitePolicy]] = {}
        self._memory: dict[str, FetchResult] = {}
        # One asyncio.Lock per host serializes requests to that host. A Lock is like a mutex:
        # `async with lock:` waits until no one else holds it.
        self._host_locks: dict[str, asyncio.Lock] = {}
        self._last_request_at: dict[str, float] = {}

    async def aclose(self) -> None:
        await self._client.aclose()

    # `async def` declares a coroutine function, like an `async function` in TS. Calling it
    # returns an awaitable; `await` runs it. asyncio is Python's event loop (≈ Node's).
    async def site_policy(self, url: str) -> SitePolicy:
        _, policy = await self._robots_for(url)
        return policy

    async def fetch(self, url: str) -> FetchResult:
        if url in self._memory:
            return self._memory[url]
        parser, policy = await self._robots_for(url)
        if parser is not None and not parser.can_fetch(ROBOTS_AGENT_NAME, url):
            raise RobotsDisallowed(f"robots.txt disallows {url}")
        result = await self._get(url, policy)
        self._memory[url] = result
        return result

    async def _robots_for(self, url: str) -> tuple[RobotFileParser | None, SitePolicy]:
        parts = urlsplit(url)
        origin = f"{parts.scheme}://{parts.netloc}"
        if origin in self._robots:
            return self._robots[origin]
        robots_url = f"{origin}/robots.txt"
        try:
            response = await self._throttled_get(robots_url, SitePolicy(), headers={})
        except httpx.HTTPError:
            response = None
        parser: RobotFileParser | None = None
        policy = SitePolicy()
        if response is not None and response.status_code == 200:
            parser = RobotFileParser(robots_url)
            parser.parse(response.text.splitlines())
            delay = parser.crawl_delay(ROBOTS_AGENT_NAME)
            policy = SitePolicy(
                crawl_delay=float(delay) if delay is not None else None,
                content_signals=parse_content_signals(response.text, ROBOTS_AGENT_NAME),
            )
        elif response is not None and response.status_code in (401, 403):
            # A site that blocks even robots.txt is blocking scripted clients in general (bot
            # protection). The page fetch will be refused too and fall back to a browser.
            parser = None
        # 404 or a network error: no robots.txt, so everything is allowed (RFC 9309).
        self._robots[origin] = (parser, policy)
        return parser, policy

    async def _get(self, url: str, policy: SitePolicy) -> FetchResult:
        cached = self._read_disk_cache(url)
        headers: dict[str, str] = {}
        if cached is not None:
            meta, _ = cached
            if meta.get("etag"):
                headers["If-None-Match"] = meta["etag"]
            if meta.get("last_modified"):
                headers["If-Modified-Since"] = meta["last_modified"]
        try:
            response = await self._throttled_get(url, policy, headers=headers)
        except httpx.HTTPError as error:  # `as error` binds the exception (≈ catch (error))
            raise FetchError(f"{url}: {type(error).__name__}: {error}") from error

        now = datetime.now(UTC)
        if response.status_code == 304 and cached is not None:
            meta, body = cached
            return FetchResult(
                url=meta.get("final_url", url),
                status=200,
                content_type=meta.get("content_type", ""),
                body=body,
                fetched_at=now,
                from_cache=True,
            )
        if response.status_code in (401, 403, 429):
            raise FetchBlocked(f"{url}: HTTP {response.status_code}")
        if response.status_code >= 400:
            raise FetchError(f"{url}: HTTP {response.status_code}")

        result = FetchResult(
            url=str(response.url),
            status=response.status_code,
            content_type=response.headers.get("content-type", ""),
            body=response.content,
            fetched_at=now,
        )
        self._write_disk_cache(url, result, response.headers)
        return result

    async def _throttled_get(
        self, url: str, policy: SitePolicy, headers: dict[str, str]
    ) -> httpx.Response:
        host = urlsplit(url).netloc
        # dict.setdefault returns the existing value, or stores and returns the default.
        lock = self._host_locks.setdefault(host, asyncio.Lock())
        delay = max(self._settings.min_delay_seconds, policy.crawl_delay or 0.0)
        async with lock:
            wait = self._last_request_at.get(host, 0.0) + delay - time.monotonic()
            if wait > 0:
                await asyncio.sleep(wait)  # ≈ await new Promise(r => setTimeout(r, ms))
            try:
                return await self._client.get(url, headers=headers)
            finally:
                self._last_request_at[host] = time.monotonic()

    # --- optional on-disk cache (local runs only) ---------------------------------------

    def _cache_paths(self, url: str) -> tuple[Path, Path] | None:
        if self._cache_dir is None:
            return None
        name = hashlib.sha256(url.encode()).hexdigest()[:32]
        return self._cache_dir / f"{name}.body", self._cache_dir / f"{name}.json"

    def _read_disk_cache(self, url: str) -> tuple[dict[str, str], bytes] | None:
        paths = self._cache_paths(url)
        if paths is None or not paths[0].exists() or not paths[1].exists():
            return None
        meta: dict[str, str] = json.loads(paths[1].read_text(encoding="utf-8"))
        return meta, paths[0].read_bytes()

    def _write_disk_cache(self, url: str, result: FetchResult, headers: httpx.Headers) -> None:
        paths = self._cache_paths(url)
        if paths is None:
            return
        etag, last_modified = headers.get("etag"), headers.get("last-modified")
        if not etag and not last_modified:
            return  # nothing to revalidate with, so caching would only serve stale pages
        paths[0].parent.mkdir(parents=True, exist_ok=True)
        paths[0].write_bytes(result.body)
        meta = {
            "url": url,
            "final_url": result.url,
            "content_type": result.content_type,
            "etag": etag or "",
            "last_modified": last_modified or "",
        }
        paths[1].write_text(json.dumps(meta), encoding="utf-8")
