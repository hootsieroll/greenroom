"""Hand-written models for record_source_fetch, until its schema lands in packages/contracts.

The tool is being added on the TypeScript side. Field names follow the plan shared so far and
may change. When the schema merges, run `pnpm codegen` (it will generate
``contracts/tools/record_source_fetch_*.py``), switch the imports to those, and delete this
file.
"""

from typing import Annotated, Literal

from pydantic import AwareDatetime, ConfigDict, Field

from greenroom_ingest.base import ContractModel

FetchStatus = Literal["ok", "unchanged", "failed"]


class RecordSourceFetchInput(ContractModel):
    """One source's fetch in one ingest run. Send it once per source, failures included."""

    model_config = ConfigDict(extra="forbid")

    source_id: Annotated[str, Field(alias="sourceId", min_length=1)]
    ingest_run_id: Annotated[str, Field(alias="ingestRunId", min_length=1)]
    fetched_at: Annotated[AwareDatetime, Field(alias="fetchedAt")]
    # ok / unchanged store the hash; failed keeps the last good one, so the source is retried.
    status: FetchStatus
    content_hash: Annotated[
        str | None, Field(alias="contentHash", min_length=1, max_length=128)
    ] = None
    snapshot_key: Annotated[
        str | None, Field(alias="snapshotKey", min_length=1, max_length=1024)
    ] = None
    error: Annotated[str | None, Field(max_length=1000)] = None


class RecordSourceFetchOutput(ContractModel):
    recorded: bool
