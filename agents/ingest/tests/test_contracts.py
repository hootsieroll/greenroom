"""Check the generated pydantic models against the shared contract fixtures.

Fixtures live in packages/contracts/fixtures/<schema-stem>/{valid,invalid}/*.json and are
the same files the TypeScript side tests its zod schemas with, so both languages must agree
on what is and isn't a valid message.
"""

import importlib
import json
from pathlib import Path
from typing import NamedTuple

import pytest
from pydantic import BaseModel, ValidationError

# Paths are relative to THIS file, not to wherever pytest was started from.
# (Path(__file__).parent ≈ path.dirname(fileURLToPath(import.meta.url)).)
FIXTURES_DIR = Path(__file__).parent.parent.parent.parent / "packages" / "contracts" / "fixtures"


class Case(NamedTuple):
    """One fixture file. A NamedTuple is an immutable, typed record: like a TS readonly tuple
    whose members also have names (case.stem, case.path)."""

    stem: str  # schema stem, e.g. "event-candidate"
    expect_valid: bool
    path: Path


def collect_cases() -> list[Case]:
    """Find every fixture. Runs once, at import time, so pytest can make one test per file."""
    # A list comprehension with two `for`s is a nested loop, like
    # dirs.flatMap(d => kinds.flatMap(k => files(d, k).map(f => new Case(...)))).
    return [
        Case(stem=schema_dir.name, expect_valid=(kind == "valid"), path=fixture)
        for schema_dir in sorted(FIXTURES_DIR.glob("*/"))
        for kind in ("valid", "invalid")
        for fixture in sorted((schema_dir / kind).glob("*.json"))
    ]


def load_models() -> dict[str, type[BaseModel]] | None:
    """Return the generated MODELS table, or None if codegen hasn't run yet."""
    try:  # try/except ≈ try/catch, but you catch by exception *type*
        contracts = importlib.import_module("greenroom_ingest.contracts")  # ≈ await import(...)
    except ModuleNotFoundError:
        return None
    models: dict[str, type[BaseModel]] = contracts.MODELS
    return models


CASES = collect_cases()
MODELS = load_models()


# Readable test ids: "event-candidate/valid/minimal" instead of "test_fixture[case3]".
def case_id(case: Case) -> str:
    return f"{case.stem}/{case.path.parent.name}/{case.path.stem}"


# Decorators (@...) wrap the function below them, like TS decorators. parametrize makes one
# test per item in CASES, the way `test.each(cases)` does in Vitest.
@pytest.mark.skipif(MODELS is None, reason="no generated models yet: run `pnpm codegen`")
@pytest.mark.skipif(not CASES, reason=f"no contract fixtures yet under {FIXTURES_DIR}")
@pytest.mark.parametrize("case", CASES, ids=case_id)
def test_fixture(case: Case) -> None:
    assert MODELS is not None  # narrows the type for pyright, like a TS non-null check
    model = MODELS.get(case.stem)  # .get returns None for a missing key instead of raising
    if model is None:
        pytest.fail(f"fixtures/{case.stem}/ has no generated model; known: {sorted(MODELS)}")

    # Validate from the raw JSON *text*, as data arrives over the wire. The models are in
    # strict mode, so model_validate(json.load(f)) would reject every date-time (a Python
    # str is not a datetime), while model_validate_json parses the text itself and accepts them.
    text = case.path.read_text(encoding="utf-8")

    if case.expect_valid:
        # model_validate_json ≈ zod's schema.parse(JSON.parse(text)): returns a typed
        # instance or raises.
        model.model_validate_json(text)
    else:
        # pytest.raises is a context manager: the block must raise ValidationError
        # (≈ expect(() => schema.parse(data)).toThrow(ZodError)).
        with pytest.raises(ValidationError):
            model.model_validate_json(text)


VALID_CASES = [case for case in CASES if case.expect_valid]


@pytest.mark.skipif(MODELS is None, reason="no generated models yet: run `pnpm codegen`")
@pytest.mark.skipif(not VALID_CASES, reason="no valid contract fixtures yet")
@pytest.mark.parametrize("case", VALID_CASES, ids=case_id)
def test_dump_round_trips_to_the_same_json(case: Case) -> None:
    """Parse a valid fixture, dump it again and get the same JSON (same camelCase names)."""
    assert MODELS is not None
    text = case.path.read_text(encoding="utf-8")
    model = MODELS[case.stem].model_validate_json(text)

    # serialize_by_alias is on by default (see greenroom_ingest/base.py), so no by_alias=True.
    # exclude_none leaves out optional fields that were never set: the contract has no nulls.
    dumped = model.model_dump_json(exclude_none=True)

    # Compare parsed values, not strings, so key order and spacing don't matter
    # (≈ expect(JSON.parse(a)).toEqual(JSON.parse(b))).
    assert json.loads(dumped) == json.loads(text)
