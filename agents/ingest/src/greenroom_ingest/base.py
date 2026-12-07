"""Base class for every generated contract model.

The code generator makes each model extend this class (``--base-class``), so the settings
below apply to the whole contract in one place. Pydantic merges a subclass's own
``model_config`` (for example ``extra="forbid"``) on top of the parent's.
"""

from pydantic import BaseModel, ConfigDict


class ContractModel(BaseModel):
    """A ``BaseModel`` that behaves like the zod schemas on the TypeScript side."""

    model_config = ConfigDict(
        # Strict mode: no silent coercion. "0.9" is not a number, 1 is not a bool, and a
        # Python str is not a datetime. (zod never coerces either.) Note that strict
        # mode applies to Python input; JSON text is still parsed normally, so a date-time
        # string inside JSON is fine. Use model_validate_json(text) for wire data.
        strict=True,
        # model_dump() / model_dump_json() write the camelCase aliases (startsAt) by default,
        # so output matches what the TypeScript side expects.
        serialize_by_alias=True,
        # Python code may still build models with the snake_case names: starts_at=...
        populate_by_name=True,
    )
