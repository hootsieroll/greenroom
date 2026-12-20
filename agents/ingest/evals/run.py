"""Run the evals and print field-level precision and recall.

    uv run python -m evals.run                 # structured-data cases only: free, no AWS
    uv run python -m evals.run --with-model    # also the model case (calls Bedrock, ~$0.001)
    uv run python -m evals.run --with-model --extractor schematron  # local model, no AWS
    # Add --model-only to hide structured data: how well would the model read every venue?
    uv run python -m evals.run --json out.json # machine-readable scores too

How scoring works
-----------------
Each predicted candidate is paired with at most one expected event: same local date, and
titles that share most of their words. Then, field by field (title, startsAt, ticketUrl...):

- a **true positive** is a field both sides have, with equal values;
- a **false positive** is a field we predicted that is wrong, or not expected at all
  (including every field of a candidate that matched nothing);
- a **false negative** is an expected field we left out or got wrong.

precision = TP / (TP + FP): of what we said, how much was right.
recall    = TP / (TP + FN): of what was there, how much we found.

"Unknown" answers (ageRestriction "unknown", no price, isFree false with no price, no
performers) count as saying nothing: they cost recall, never precision. That matches the
contract's rule that unknown beats invented.
"""

import argparse
import asyncio
import json
import re
import sys
import time
from dataclasses import dataclass, field, replace
from datetime import date, datetime
from pathlib import Path
from typing import Any
from zoneinfo import ZoneInfo

from evals.harness import CaseRun, load_cases, run_case
from greenroom_ingest.config import EXTRACTOR_NAMES, Settings
from greenroom_ingest.contracts import EventCandidate

SCORED_FIELDS = [
    "title",
    "startsAt",
    "doorsAt",
    "ticketUrl",
    "ageRestriction",
    "status",
    "price.isFree",
    "price.min",
    "price.max",
    "performers",
]
TZ = ZoneInfo("America/New_York")


def words(title: str) -> set[str]:
    return set(re.findall(r"[a-z0-9]+", title.lower()))


def similar(a: str, b: str) -> bool:
    wa, wb = words(a), words(b)
    if not wa or not wb:
        return False
    return len(wa & wb) / min(len(wa), len(wb)) >= 0.6  # & is set intersection


def predicted_fields(c: EventCandidate) -> dict[str, Any]:
    """The scored fields of a candidate; None means "said nothing"."""
    return {
        "title": c.title,
        "startsAt": c.starts_at,
        "doorsAt": c.doors_at,
        "ticketUrl": str(c.ticket_url) if c.ticket_url else None,
        "ageRestriction": None if c.age_restriction == "unknown" else c.age_restriction,
        "status": c.status,
        # isFree is required in the contract, so "false" with no price is the default, not a
        # claim. Only count it when a price was actually read.
        "price.isFree": c.price.is_free or (False if c.price.min is not None else None),
        "price.min": c.price.min,
        "price.max": c.price.max,
        "performers": [p.name for p in c.performers] or None,
    }


def values_equal(name: str, predicted: Any, expected: Any) -> bool:
    if name == "title":
        return " ".join(str(predicted).lower().split()) == " ".join(str(expected).lower().split())
    if name in ("startsAt", "doorsAt"):
        if isinstance(expected, str) and len(expected) == 10:  # date only: compare the day
            return predicted.astimezone(TZ).date() == date.fromisoformat(expected)
        return predicted == datetime.fromisoformat(expected)
    if name == "performers":
        return [p.lower() for p in predicted] == [e.lower() for e in expected]
    if name in ("price.min", "price.max"):
        return abs(float(predicted) - float(expected)) < 0.01
    return predicted == expected


def expected_date(e: dict[str, Any]) -> date:
    raw = str(e["startsAt"])
    if len(raw) == 10:
        return date.fromisoformat(raw)
    return datetime.fromisoformat(raw).astimezone(TZ).date()


@dataclass
class Counts:
    tp: int = 0
    fp: int = 0
    fn: int = 0

    def add(self, other: "Counts") -> None:
        self.tp, self.fp, self.fn = self.tp + other.tp, self.fp + other.fp, self.fn + other.fn

    @property
    def precision(self) -> float:
        return self.tp / (self.tp + self.fp) if self.tp + self.fp else 1.0

    @property
    def recall(self) -> float:
        return self.tp / (self.tp + self.fn) if self.tp + self.fn else 1.0


@dataclass
class CaseScore:
    name: str
    status_ok: bool
    method_ok: bool
    status: str
    method: str
    events: Counts
    fields: dict[str, Counts] = field(default_factory=lambda: dict[str, Counts]())
    mistakes: list[str] = field(default_factory=lambda: list[str]())
    skipped: str | None = None
    seconds: float = 0.0


def score_case(run: CaseRun, model_only: bool = False) -> CaseScore:
    case, result = run.case, run.result
    # A page that only a browser can read has no method, with or without structured data.
    expect_method = "model" if model_only and case.expect_method != "none" else case.expect_method
    score = CaseScore(
        name=case.name,
        status_ok=result.status == case.expect_status,
        method_ok=result.method == expect_method,
        status=result.status,
        method=result.method,
        events=Counts(),
        fields={name: Counts() for name in SCORED_FIELDS},
    )
    remaining = list(run.candidates)
    pairs: list[tuple[EventCandidate | None, dict[str, Any] | None]] = []
    for expected in case.expected:
        match = next(
            (
                c
                for c in remaining
                if c.starts_at.astimezone(TZ).date() == expected_date(expected)
                and similar(c.title, expected["title"])
            ),
            None,  # next(iterator, default) ≈ array.find(...) ?? default
        )
        if match is not None:
            remaining.remove(match)
        pairs.append((match, expected))
    pairs += [(c, None) for c in remaining]

    for predicted, expected in pairs:
        if predicted is not None and expected is not None:
            score.events.tp += 1
        elif predicted is not None:
            score.events.fp += 1
            score.mistakes.append(f"unexpected event: {predicted.title!r} {predicted.starts_at}")
        else:
            score.events.fn += 1
            assert expected is not None
            score.mistakes.append(f"missed event: {expected['title']!r} {expected['startsAt']}")
        got = predicted_fields(predicted) if predicted is not None else {}
        for name in SCORED_FIELDS:
            p = got.get(name)
            e = expected.get(name) if expected is not None else None
            counts = score.fields[name]
            if p is not None and e is not None and values_equal(name, p, e):
                counts.tp += 1
            else:
                if p is not None:
                    counts.fp += 1
                if e is not None:
                    counts.fn += 1
                if p is not None and e is not None and predicted is not None:
                    score.mistakes.append(f"{predicted.title!r} {name}: got {p!r}, expected {e!r}")
    return score


def drop_unchecked(run: CaseRun) -> None:
    """Forget candidates later than the last event in expected.json.

    The structured-data cases were checked by hand for their first few event pages only, so
    on the full listing nothing says whether a later event is right.
    """
    if run.case.needs_model or not run.case.expected:
        return
    last = max(expected_date(e) for e in run.case.expected)
    run.candidates = [c for c in run.candidates if c.starts_at.astimezone(TZ).date() <= last]


def overall(scores: list[CaseScore]) -> tuple[Counts, dict[str, Counts], Counts]:
    fields = {name: Counts() for name in SCORED_FIELDS}
    events, total = Counts(), Counts()
    for s in scores:
        if s.skipped:
            continue
        events.add(s.events)
        for name, counts in s.fields.items():
            fields[name].add(counts)
            total.add(counts)
    return total, fields, events


def pct(x: float) -> str:
    return f"{100 * x:5.1f}%"


def print_scores(scores: list[CaseScore]) -> None:
    print("case                     status            method         events P/R      fields P/R")
    for s in scores:
        if s.skipped:
            flag = "" if s.status_ok else "  <-- expected different status"
            print(f"{s.name:<24} {s.status:<17} {s.method:<14} {s.skipped}{flag}")
            continue
        total = Counts()
        for c in s.fields.values():
            total.add(c)
        flag = "" if s.status_ok and s.method_ok else "  <-- expected different status/method"
        print(
            f"{s.name:<24} {s.status:<17} {s.method:<14} "
            f"{pct(s.events.precision)}/{pct(s.events.recall)}  "
            f"{pct(total.precision)}/{pct(total.recall)}{flag}"
        )
    total, fields, events = overall(scores)
    print("\nper field (all cases)         precision  recall   tp  fp  fn")
    for name, c in fields.items():
        print(f"  {name:<26} {pct(c.precision)}   {pct(c.recall)}  {c.tp:>3} {c.fp:>3} {c.fn:>3}")
    print(
        f"\nOVERALL  events P {pct(events.precision)} R {pct(events.recall)}   "
        f"fields P {pct(total.precision)} R {pct(total.recall)}"
    )
    if any(s.seconds >= 1 for s in scores):  # only worth saying when a model ran
        print("time     " + ", ".join(f"{s.name} {s.seconds:.0f}s" for s in scores))
    for s in scores:
        for m in s.mistakes[:8]:
            print(f"  [{s.name}] {m}")


async def main_async(args: argparse.Namespace) -> list[CaseScore]:
    settings = replace(Settings(), use_model=args.with_model, extractor=args.extractor, force=True)
    scores: list[CaseScore] = []
    for case in load_cases(args.case or None):
        if case.needs_model and not args.with_model:
            # Still run it, model off: the agent must notice it needs one and stop there.
            run = await run_case(
                case, None, replace(settings, max_detail_pages=case.max_detail_pages)
            )
            status = run.result.status
            ok = status == case.expect_status_without_model
            scores.append(
                CaseScore(
                    case.name,
                    ok,
                    ok,
                    status,
                    run.result.method,
                    Counts(),
                    skipped="scored only with --with-model",
                )
            )
            continue
        extractor = None
        if args.with_model:
            # Imported here so the free, offline run never loads boto3.
            import boto3

            from greenroom_ingest.cli import make_extractor

            session = boto3.Session(profile_name=args.profile, region_name=settings.region)
            extractor = make_extractor(settings, session)
        run_settings = replace(settings, max_detail_pages=case.max_detail_pages)
        started = time.perf_counter()
        run = await run_case(case, extractor, run_settings, model_only=args.model_only)
        if args.model_only:
            drop_unchecked(run)
        score = score_case(run, args.model_only)
        score.seconds = time.perf_counter() - started
        scores.append(score)
    return scores


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Score the ingest agent on saved pages.")
    parser.add_argument("--with-model", action="store_true", help="run the model cases too")
    parser.add_argument(
        "--extractor",
        choices=EXTRACTOR_NAMES,
        default="bedrock",
        help="which model reads pages: Claude on Bedrock, or local Schematron in Ollama",
    )
    parser.add_argument(
        "--model-only",
        action="store_true",
        help="with --with-model: hide structured data, so the model has to read every listing",
    )
    parser.add_argument("--profile", default=None, help="AWS profile for Bedrock")
    parser.add_argument("--case", action="append", default=[], help="only this case (repeatable)")
    parser.add_argument("--json", type=Path, help="also write the scores as JSON")
    parser.add_argument(
        "--min-f1", type=float, default=0.0, help="exit 1 if overall field F1 is below this"
    )
    args = parser.parse_args(argv)
    if args.model_only and not args.with_model:
        parser.error("--model-only needs --with-model")
    scores = asyncio.run(main_async(args))
    print_scores(scores)
    total, fields, events = overall(scores)
    f1 = (
        2 * total.precision * total.recall / (total.precision + total.recall)
        if total.precision + total.recall
        else 0.0
    )
    if args.json:
        data = {
            "fields": {"precision": total.precision, "recall": total.recall, "f1": f1},
            "events": {"precision": events.precision, "recall": events.recall},
            "perField": {
                n: {"precision": c.precision, "recall": c.recall} for n, c in fields.items()
            },
            "cases": [
                {"name": s.name, "status": s.status, "method": s.method, "skipped": s.skipped}
                for s in scores
            ],
        }
        args.json.write_text(json.dumps(data, indent=2), encoding="utf-8")
    routing_ok = all(s.status_ok and s.method_ok for s in scores)
    if not routing_ok:
        print("FAIL: a case ended with an unexpected status or method", file=sys.stderr)
        return 1
    if f1 < args.min_f1:
        print(f"FAIL: field F1 {f1:.3f} is below --min-f1 {args.min_f1}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
