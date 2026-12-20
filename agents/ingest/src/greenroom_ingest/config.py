"""Settings for one ingest pass, with the defaults the project runs on.

Everything tunable lives here, so the rest of the code takes a ``Settings`` and never reads
environment variables itself (≈ one typed `config.ts` instead of `process.env` everywhere).
"""

import os
from dataclasses import dataclass, replace
from typing import Literal, cast, get_args

# Bedrock model for the few steps that need judgement (extracting events from a page that
# has no structured data, and the optional agent orchestrator). Claude Haiku 5.5 is the
# smallest current Claude model; "us." is the cross-region inference profile, which is how
# Bedrock serves it in us-east-1 (checked with ListInferenceProfiles on 2026-12-07).
DEFAULT_MODEL_ID = "us.anthropic.claude-haiku-5-5"

# Which model reads pages with no structured data: Claude on Bedrock, or Schematron, a small
# open model served by Ollama on this machine. See docs/adr/0011.
ExtractorName = Literal["bedrock", "schematron"]
# The names as a plain tuple, ("bedrock", "schematron"), for argparse and for checking input.
EXTRACTOR_NAMES: tuple[str, ...] = get_args(ExtractorName)
DEFAULT_OLLAMA_URL = "http://localhost:11434"
DEFAULT_SCHEMATRON_MODEL = "hf.co/mradermacher/Schematron-3B-GGUF:Q8_0"

# Identify ourselves honestly so venue webmasters can see who we are and how to reach us.
DEFAULT_USER_AGENT = (
    "GreenroomBot/0.1 (+https://github.com/hootsieroll/greenroom; "
    "personal non-commercial project; respects robots.txt)"
)

# The robots.txt product token we answer to (the part of the user agent before the "/").
ROBOTS_AGENT_NAME = "GreenroomBot"


# @dataclass writes __init__, __repr__ and __eq__ for us from the annotated fields, like a
# TS class with a constructor that assigns every property. frozen=True makes instances
# read-only (≈ `Readonly<Settings>`); use `replace(settings, field=...)` to get a copy.
@dataclass(frozen=True)
class Settings:
    """Knobs for one ingest pass. Defaults are the production values."""

    region: str = "us-east-1"
    model_id: str = DEFAULT_MODEL_ID
    extractor: ExtractorName = "bedrock"
    # Only used when extractor is "schematron".
    ollama_url: str = DEFAULT_OLLAMA_URL
    schematron_model: str = DEFAULT_SCHEMATRON_MODEL
    # Bucket for raw source snapshots (the `snapshots/` prefix). None means "no S3": dry runs
    # and tests write snapshots to a local folder instead.
    artifacts_bucket: str | None = None
    # MCP endpoint of the real tools (AgentCore Gateway). None means the in-process fake
    # server, which stores nothing. Dry runs always use the fake.
    gateway_url: str | None = None
    timezone: str = "America/New_York"
    user_agent: str = DEFAULT_USER_AGENT

    # Politeness. At most one request per host every `min_delay_seconds`, or the host's own
    # robots.txt Crawl-delay if that is longer.
    min_delay_seconds: float = 3.0
    request_timeout_seconds: float = 30.0
    # How many event detail pages to read per source per pass (only used when the listing
    # page has no structured data of its own but its detail pages do).
    max_detail_pages: int = 40
    # How many shows' own pages to open per source per pass for their descriptions (rhp-events
    # cards). Only new or changed shows are opened; the rest wait for the next pass.
    # 0, the default, opens none: shows are read from the calendar page alone, without
    # descriptions. `--max-show-pages 80` turns it on.
    max_show_pages: int = 0
    # Sources processed at the same time. Requests to one host are still serialized.
    max_concurrent_sources: int = 3

    # Model budget. The page text sent for extraction is cut to this many characters
    # (about a quarter as many tokens), and the reply is capped.
    max_model_input_chars: int = 24_000
    max_model_output_tokens: int = 8_000  # ~35 shows with links fit; a cap, not a target
    # False skips model extraction entirely (sources that need it are reported as such).
    use_model: bool = True

    # Ignore "unchanged since last fetch" and process every source anyway.
    force: bool = False
    # No AWS writes: snapshots go to a local folder. (Model calls are reads, and still run
    # unless use_model is False.)
    dry_run: bool = False


def settings_from_env(**overrides: object) -> Settings:
    """Build Settings from GREENROOM_* environment variables, then apply ``overrides``.

    ``**overrides`` collects keyword arguments into a dict (≈ a rest parameter `...overrides`
    typed as an object). Only overrides that are not None are applied, so a CLI can pass every
    flag through unchanged.
    """
    extractor = os.environ.get("GREENROOM_EXTRACTOR") or "bedrock"
    if extractor not in EXTRACTOR_NAMES:
        raise ValueError(f"GREENROOM_EXTRACTOR must be one of {EXTRACTOR_NAMES}, not {extractor!r}")
    env = Settings(
        region=os.environ.get("AWS_REGION", "us-east-1"),
        model_id=os.environ.get("GREENROOM_MODEL_ID", DEFAULT_MODEL_ID),
        # cast() only informs the type checker (≈ `as ExtractorName`); the check is above.
        extractor=cast(ExtractorName, extractor),
        ollama_url=os.environ.get("GREENROOM_OLLAMA_URL") or DEFAULT_OLLAMA_URL,
        schematron_model=os.environ.get("GREENROOM_SCHEMATRON_MODEL") or DEFAULT_SCHEMATRON_MODEL,
        gateway_url=os.environ.get("GREENROOM_GATEWAY_URL") or None,
        artifacts_bucket=os.environ.get("GREENROOM_ARTIFACTS_BUCKET") or None,
    )
    changes = {key: value for key, value in overrides.items() if value is not None}
    # replace() copies a frozen dataclass with some fields changed (≈ `{ ...env, ...changes }`).
    return replace(env, **changes)
