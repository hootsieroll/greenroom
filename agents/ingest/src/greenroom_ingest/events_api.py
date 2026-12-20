"""Read The Events Calendar's public JSON API, a WordPress plugin many venues use.

A schedule page made by the plugin names its API in its <head>, with the page's own filter:

    <link rel="alternate" href="https://venue.example/wp-json/tribe/events/v1/events/?categories=live-music">

The API is better than the page: it lists every upcoming show, not just the first dozen, and
has whole descriptions instead of cut-off ones.
"""

import json
from datetime import datetime
from typing import Any, cast
from urllib.parse import parse_qsl, urlencode, urljoin, urlsplit, urlunsplit
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from bs4 import BeautifulSoup

from greenroom_ingest.structured import (
    ParsedEvent,
    age_from_text,
    clean_text,
    doors_from_text,
    says_free_entry,
)

PAGE_SIZE = 50  # the most the API gives at once
_EVENTS_PATH = "/tribe/events/v1/events"


class NotEventsJson(Exception):
    """The answer isn't the API's events list, for example an error page."""


def events_api_url(soup: BeautifulSoup, page_url: str, today: datetime) -> str | None:
    """The API address a schedule page gives for its own listing, from today on, or None.

    Pages that only name the API's root (``.../events/v1/``) are skipped: the root doesn't say
    which of the site's events the page is about.
    """
    for link in soup.find_all("link", attrs={"rel": "alternate"}):
        href = link.get("href")
        if not isinstance(href, str):
            continue
        parts = urlsplit(urljoin(page_url, href))
        if parts.netloc != urlsplit(page_url).netloc:
            continue  # only the venue's own API
        if not parts.path.rstrip("/").endswith(_EVENTS_PATH):
            continue
        # dict() over the pairs, then | merges two dicts (≈ {...a, ...b} in TS).
        query = dict(parse_qsl(parts.query)) | {
            "per_page": str(PAGE_SIZE),
            "start_date": today.date().isoformat(),
        }
        return urlunsplit((parts.scheme, parts.netloc, parts.path, urlencode(query), ""))
    return None


def read_events_page(body: str, api_url: str) -> tuple[list[dict[str, Any]], str | None]:
    """One answer from the API: its events, and the next page's address if there is one."""
    try:
        data: Any = json.loads(body)
    except json.JSONDecodeError as error:
        raise NotEventsJson("not JSON") from error
    answer = cast("dict[str, Any]", data) if isinstance(data, dict) else {}
    events = answer.get("events")
    if not isinstance(events, list):
        raise NotEventsJson("no events list")
    following = answer.get("next_rest_url")
    same_site = isinstance(following, str) and (
        urlsplit(following).netloc == urlsplit(api_url).netloc
    )
    found = [cast("dict[str, Any]", e) for e in cast("list[Any]", events) if isinstance(e, dict)]
    return found, following if same_site else None


def event_from_api(obj: dict[str, Any], tz: ZoneInfo) -> ParsedEvent | None:
    """Turn one API event into a ParsedEvent (None if it lacks a title, start or page)."""
    title = clean_text(obj.get("title"), 300)
    url = obj.get("url")
    zone = _zone(obj.get("timezone"), tz)
    starts_at = _local_time(obj.get("start_date"), zone)
    if title is None or starts_at is None or not isinstance(url, str) or not url:
        return None
    all_day = obj.get("all_day") is True

    details = obj.get("cost_details")
    values: Any = cast("dict[str, Any]", details).get("values") if isinstance(details, dict) else []
    prices = _prices(values)
    description = clean_text(obj.get("description"), 5000)
    cost = clean_text(obj.get("cost"), 100)
    is_free = not prices and (
        (cost or "").lower().startswith("free") or says_free_entry(description)
    )

    place = obj.get("venue")
    venue = cast("dict[str, Any]", place) if isinstance(place, dict) else {}
    address = [venue.get(key) for key in ("address", "city", "state", "zip")]
    return ParsedEvent(
        method="events_api",
        identity=url,  # the same as the page's JSON-LD, so switching makes no duplicates
        title=title,
        starts_at=starts_at,
        read_from=url,
        doors_at=None if all_day else doors_from_text(starts_at, description),
        ends_at=None if all_day else _local_time(obj.get("end_date"), zone),
        description=description,
        price_min=min(prices) if prices else None,
        price_max=max(prices) if prices else None,
        is_free=is_free,
        age=age_from_text(description),
        venue_name=clean_text(venue.get("venue"), 200),
        venue_address=clean_text(", ".join(str(part) for part in address if part), 300),
        uncertain_fields=["startsAt"] if all_day else [],
    )


def api_fingerprint(events: list[ParsedEvent]) -> str:
    """What "the listing changed" means for the API: the facts we keep, in a fixed order."""
    facts = [
        (
            e.identity,
            e.title,
            e.starts_at.isoformat(),
            str(e.ends_at),
            str(e.doors_at),
            e.description,
            e.price_min,
            e.price_max,
            e.is_free,
            e.age,
        )
        for e in events
    ]
    return json.dumps(sorted(facts, key=lambda fact: (fact[0], fact[2])))


def _prices(values: Any) -> list[float]:
    prices: list[float] = []
    for value in cast("list[Any]", values) if isinstance(values, list) else []:
        try:
            price = float(value)
        except (TypeError, ValueError):
            continue
        if price > 0:  # as in JSON-LD, 0 alone often just means "not filled in"
            prices.append(price)
    return prices


def _zone(name: Any, fallback: ZoneInfo) -> ZoneInfo:
    if not isinstance(name, str) or "/" not in name:  # "UTC-5" isn't a place
        return fallback
    try:
        return ZoneInfo(name)
    except (ZoneInfoNotFoundError, ValueError):
        return fallback


def _local_time(value: Any, zone: ZoneInfo) -> datetime | None:
    """ "2026-12-23 18:00:00", in the event's own time zone."""
    if not isinstance(value, str):
        return None
    try:
        return datetime.fromisoformat(value).replace(tzinfo=zone)
    except ValueError:
        return None
