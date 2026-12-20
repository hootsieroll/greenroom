"""Turn ParsedEvents into contract EventCandidates, validated by the generated pydantic models.

This is the "validate" step of the pipeline: building an ``EventCandidate`` runs every check
in the contract (required fields, lengths, enums, offsets on date-times, http(s) URLs), so an
invalid candidate raises here and never reaches ``submit_event_candidates``.
"""

import hashlib
import json
from dataclasses import dataclass
from datetime import datetime
from typing import Any

from pydantic import ValidationError

from greenroom_ingest.contracts import EventCandidate
from greenroom_ingest.contracts.tools import SubmitEventCandidatesInput
from greenroom_ingest.structured import ParsedEvent

AGENT_NAME = "venue_site"
# What `extractedBy.model` says when no model was involved (structured data was read as is).
DETERMINISTIC = {
    "jsonld": "none:schema.org-jsonld",
    "ical": "none:icalendar",
    "events_api": "none:the-events-calendar-api",
    "rhp_cards": "none:rhp-events-cards",
}
MAX_PER_SUBMIT = 25  # MAX_CANDIDATES_PER_MESSAGE in packages/contracts/src/envelope.ts


@dataclass(frozen=True)
class CandidateContext:
    """Facts shared by every candidate from one source in one run."""

    ingest_run_id: str
    source_type: str
    source_id: str
    venue_id: str | None
    venue_name: str  # fallback when an event doesn't name its venue
    timezone: str
    model_id: str  # model used for "model" extraction


def candidate_key(source_type: str, source_id: str, identity: str) -> str:
    """Stable across runs: the same event at the same source always gets the same key."""
    digest = hashlib.sha256(identity.strip().encode()).hexdigest()[:32]
    return f"{source_type}:{source_id}:{digest}"


def _drop_none(data: dict[str, Any]) -> dict[str, Any]:
    """Remove keys whose value is None: the contract has no nulls, only missing fields."""
    return {key: value for key, value in data.items() if value is not None}


def _iso(value: datetime | None) -> str | None:
    return value.isoformat() if value is not None else None


def build_candidate(
    event: ParsedEvent, ctx: CandidateContext, fetched_at: datetime, snapshot_key: str
) -> EventCandidate:
    """Build and validate one EventCandidate. Raises pydantic.ValidationError if invalid."""
    price = _drop_none(
        {
            "isFree": event.is_free,
            "min": event.price_min,
            "max": event.price_max,
            "currency": "USD",
            "notes": event.price_notes[:500] if event.price_notes else None,
        }
    )
    performers = [
        {"name": name[:200], "role": "headliner" if i == 0 else "support"}
        for i, name in enumerate(event.performers[:50])
    ]
    data = _drop_none(
        {
            "schemaVersion": "1",
            "candidateKey": candidate_key(ctx.source_type, ctx.source_id, event.identity),
            "ingestRunId": ctx.ingest_run_id,
            "source": {
                "type": ctx.source_type,
                "url": event.read_from,
                "fetchedAt": fetched_at.isoformat(),
                "snapshotKey": snapshot_key,
            },
            "venue": _drop_none(
                {
                    "venueId": ctx.venue_id,
                    "name": (event.venue_name or ctx.venue_name)[:200],
                    "address": event.venue_address,
                }
            ),
            "title": event.title[:300],
            "performers": performers,
            "startsAt": event.starts_at.isoformat(),
            "doorsAt": _iso(event.doors_at),
            "endsAt": _iso(event.ends_at),
            "timezone": ctx.timezone,
            "price": price,
            "ageRestriction": event.age,
            "status": event.status,
            "ticketUrl": event.ticket_url,
            "description": event.description,
            "genres": [g.lower()[:50] for g in event.genres[:10]] or None,
            "confidence": max(0.0, min(1.0, event.confidence)),
            "uncertainFields": sorted(set(event.uncertain_fields)),
            "extractedBy": {
                "agent": AGENT_NAME,
                "model": ctx.model_id if event.method == "model" else DETERMINISTIC[event.method],
            },
        }
    )
    # The values above are plain JSON types (str, float, list, dict), the same shape the
    # wire carries. model_validate_json validates them exactly as the TypeScript side will
    # read them, including parsing the date-time strings (strict mode refuses a Python str
    # for a datetime field in model_validate, see LEARNING.md section 6).
    return EventCandidate.model_validate_json(_to_json(data))


def _to_json(data: dict[str, Any]) -> str:
    return json.dumps(data)


@dataclass
class BuildResult:
    candidates: list[EventCandidate]
    rejected: list[str]  # one message per event that failed validation


def build_candidates(
    events: list[ParsedEvent],
    ctx: CandidateContext,
    fetched_at: dict[str, datetime],
    snapshot_keys: dict[str, str],
    not_before: datetime,
) -> BuildResult:
    """Build candidates for upcoming events, de-duplicated by candidate key.

    ``fetched_at`` and ``snapshot_keys`` are keyed by the URL each event was read from.
    Events that started before ``not_before`` are dropped (past shows are not news).
    """
    candidates: dict[str, EventCandidate] = {}
    rejected: list[str] = []
    for event in events:
        if event.starts_at < not_before:
            continue
        try:
            candidate = build_candidate(
                event, ctx, fetched_at[event.read_from], snapshot_keys[event.read_from]
            )
        except ValidationError as error:
            rejected.append(f"{event.title!r}: {error.error_count()} contract error(s): {error}")
            continue
        candidates.setdefault(candidate.candidate_key, candidate)
    return BuildResult(candidates=list(candidates.values()), rejected=rejected)


def submit_batches(
    ingest_run_id: str, candidates: list[EventCandidate]
) -> list[SubmitEventCandidatesInput]:
    """Split candidates into submit_event_candidates inputs of at most 25, each validated."""
    batches: list[SubmitEventCandidatesInput] = []
    for start in range(0, len(candidates), MAX_PER_SUBMIT):  # range(a, b, step) ≈ a for loop
        chunk = candidates[start : start + MAX_PER_SUBMIT]  # slicing ≈ arr.slice(a, b)
        payload = {
            "ingestRunId": ingest_run_id,
            "candidates": [c.model_dump(mode="json", exclude_none=True) for c in chunk],
        }
        batches.append(SubmitEventCandidatesInput.model_validate_json(_to_json(payload)))
    return batches
