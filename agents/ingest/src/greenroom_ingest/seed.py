"""Load the seeded venues (packages/db/seed/venues.ts) as contract SourceRecords.

The seed file is TypeScript, owned by the database package. Rather than copy it, we ask Node
to import it and print it as JSON: Node 22.18+ runs .ts files directly by stripping the types
(the repo already requires Node 22). Only the local runner, tests and evals use this; the
deployed agent gets its sources from the real get_sources tool.
"""

import json
import re
import subprocess
from dataclasses import dataclass
from functools import cache
from pathlib import Path
from typing import Any, cast

from greenroom_ingest.contracts.tools.get_sources_output import SourceRecord

REPO_ROOT = Path(__file__).resolve().parents[4]  # src/greenroom_ingest/seed.py -> repo root
SEED_FILE = REPO_ROOT / "packages" / "db" / "seed" / "venues.ts"


@dataclass(frozen=True)
class SeedVenue:
    slug: str
    name: str
    address: str
    schedule_pages: list[tuple[str, str]]  # (name, url)


# @cache memoizes: the first call runs Node, later calls return the same list.
@cache
def load_seed_venues(seed_file: Path = SEED_FILE) -> list[SeedVenue]:
    script = (
        f"const m = await import({json.dumps(seed_file.as_uri())});"
        "console.log(JSON.stringify(m.VENUES));"
    )
    completed = subprocess.run(
        ["node", "--input-type=module", "-e", script],
        capture_output=True,  # collect stdout/stderr instead of printing them
        text=True,  # decode bytes to str
        check=True,
    )
    raw: list[dict[str, object]] = json.loads(completed.stdout)
    venues: list[SeedVenue] = []
    for item in raw:
        pages = item.get("schedulePages")
        venues.append(
            SeedVenue(
                slug=str(item["slug"]),
                name=str(item["name"]),
                address=f"{item['street']}, {item['city']}, {item['region']} {item['postalCode']}",
                schedule_pages=[
                    (str(p["name"]), str(p["url"]))
                    for p in cast("list[dict[str, Any]]", pages if isinstance(pages, list) else [])
                ],
            )
        )
    return venues


def source_id_for(slug: str, index: int) -> str:
    """Stand-in source ids for the fake server ("src_the-grey-eagle_1"). The API assigns its own."""
    return re.sub(r"[^a-z0-9_-]", "-", f"src_{slug}_{index + 1}")[:64]


def seed_sources() -> list[SourceRecord]:
    """One venue_site SourceRecord per schedule page in the seed data."""
    sources: list[SourceRecord] = []
    for venue in load_seed_venues():
        for i, (name, url) in enumerate(venue.schedule_pages):
            record = {
                "sourceId": source_id_for(venue.slug, i),
                "type": "venue_site",
                "url": url,
                "name": name,
                "venueId": f"ven_{venue.slug}"[:64],
            }
            sources.append(SourceRecord.model_validate_json(json.dumps(record)))
    return sources
