# agents/ingest

The Python agent that finds Asheville shows. It runs once a day on a Mac mini
([how](../../docs/running-on-the-mini.md)), reads each venue's calendar and submits
`EventCandidate`s through MCP tools on AgentCore Gateway (see `packages/contracts`).

| Part | Job | State |
| --- | --- | --- |
| Orchestrator | Load the source list, route each source to a specialist, write the run report | live |
| Venue-site specialist | Read a venue's own calendar with plain HTTP | live |
| Browser for sites that need one | Render pages plain HTTP can't read (AgentCore Browser) | stub |
| Social / calendar specialist | Public pages, feeds and calendars only (no logged-in scraping) | not built |
| Flyer specialist | Read flyer images with a multimodal model | not built |
| Dedupe reviewer | Settle ambiguous duplicate pairs flagged by the ingest worker | not built |

A pass is ordinary code. A model is used only to read pages with no event data: Schematron-3B
on the mini, or Claude on Bedrock through Strands Agents. With `--routing agent`, a Strands
agent does the routing too. The original design, with everything on AgentCore Runtime, is in
[ADR-001](../../docs/adr/0001-overall-architecture.md);
[ADR-011](../../docs/adr/0011-swappable-extractors.md) says why it runs on the mini for now.

New to Python? [LEARNING.md](LEARNING.md) explains every idiom used here in TypeScript terms.

## Tooling

Managed with **uv** (Python 3.12, pinned in `.python-version`), not pnpm. The
`package.json` here is only a shim with no dependencies: its scripts call `uv run ...`
so Turborepo can run this package's tasks in order with the TypeScript packages
(contracts codegen before the Python tests). See [ADR-002](../../docs/adr/0002-monorepo-and-tooling.md).

```bash
uv sync                          # first time, or after pulling: install into .venv
```

| Task | pnpm (from this folder or via turbo) | Direct |
| --- | --- | --- |
| Generate contract models | `pnpm codegen` | `uv run python scripts/codegen.py` |
| Tests | `pnpm test` | `uv run pytest` |
| Lint + format check | `pnpm lint` | `uv run ruff check && uv run ruff format --check` |
| Auto-fix + format | `pnpm format` | `uv run ruff check --fix && uv run ruff format` |
| Type check (strict) | `pnpm typecheck` | `uv run pyright` |
| Evals | `pnpm eval` | `uv run python -m evals.run` |

## Contract models are generated

`src/greenroom_ingest/contracts/` is **generated** by `scripts/codegen.py` from
`packages/contracts/schema/*.schema.json` and `schema/tools/*.schema.json` (which are
themselves emitted from zod). Do not edit
it: change the zod schema and run `pnpm codegen`. The files are committed, and CI fails if
re-running codegen changes them ([ADR-005](../../docs/adr/0005-event-contract.md)).
ruff skips that folder.

`tests/test_contracts.py` validates (from raw JSON text, in strict mode) every fixture in
`packages/contracts/fixtures/<schema>/{valid,invalid}/*.json` against the generated models,
the same fixtures the TypeScript side uses. It skips until the models and fixtures exist.

## Run it locally

```bash
uv run greenroom-ingest --dry-run --no-model          # all seeded venues; no AWS at all
uv run greenroom-ingest --dry-run --only jack-of-the-wood --show-candidates
uv run greenroom-ingest --dry-run --profile greenroom  # dry run, but may call Bedrock
uv run greenroom-ingest --dry-run --extractor schematron  # local model in Ollama, no Bedrock
uv run greenroom-ingest --profile greenroom            # snapshots go to S3 (see below)
```

By default the CLI runs one ingest pass against an **in-process fake MCP server**
([fake_mcp.py](src/greenroom_ingest/fake_mcp.py)). The fake loads its sources from the
venue seed (`packages/db/seed/venues.ts`, read through Node) and records the
candidates it receives instead of writing them anywhere. It validates every call with the
contract's tool schemas, as the real tools do.

| Flag | Effect |
| --- | --- |
| `--dry-run` | no AWS writes: snapshots go to `.local/snapshots/` (git-ignored) |
| `--extractor NAME` | what reads pages with no structured data: `bedrock` (default) or `schematron` |
| `--gateway-url URL` | call the real tools at this AgentCore Gateway (ignored with `--dry-run`) |
| `--no-model` | never call a model; sources that need it end as `needs_model` |
| `--force` | process sources even if the listing page is unchanged since last time |
| `--only X` | only sources whose id or URL contains `X` (repeatable) |
| `--routing agent` | let the orchestrator model route sources (default: a routing table) |
| `--max-detail-pages N` | event pages read per source when the calendar itself has no data (default 40) |
| `--max-show-pages N` | also open up to N new or changed shows' pages for descriptions (default 0: off) |
| `--out file.json` | write the run report and every candidate |

With `GREENROOM_GATEWAY_URL` set and no `--dry-run`, the CLI calls the real tools instead
([gateway.py](src/greenroom_ingest/gateway.py)): MCP over HTTPS, each request signed with the
`--profile` credentials. It also needs `GREENROOM_ARTIFACTS_BUCKET`, since stored events point
at their snapshots. It exits 1 if a source failed, the model was down or there was nothing to
check.

Without `--dry-run`, snapshots go to the artifacts bucket named in
`GREENROOM_ARTIFACTS_BUCKET` (its lifecycle rule expires `snapshots/` after a year).
Other settings: `GREENROOM_MODEL_ID`, `AWS_REGION`, and for the local model
`GREENROOM_EXTRACTOR`, `GREENROOM_OLLAMA_URL` and `GREENROOM_SCHEMATRON_MODEL`. The HTTP cache lives in
`.local/http-cache/`.

## How a pass works

```
orchestrator ── get_sources ──▶ for each source (3 at a time) ──▶ specialist by type
                                                                  │
venue_site:  fetch listing ─▶ unchanged? stop ─▶ snapshot ─▶ extract ─▶ validate ─▶ submit
                                                              │
        1. the calendar plugin's events API, when the page names it (The Events Calendar)
        2. JSON-LD Event objects on the listing page
        3. the show cards of the rhp-events calendar plugin
        4. an iCal feed
        5. JSON-LD on each event's own page (up to 40; gives up after 3 pages with none)
        6. the model, on the page's text, only when 1–5 found nothing
```

- **Fetching** ([fetch.py](src/greenroom_ingest/fetch.py)): plain HTTP with an identifying
  user agent (`GreenroomBot/0.1 (+repo URL; personal non-commercial project; respects
  robots.txt)`). robots.txt is read once per site and obeyed, including `Crawl-delay`.
  Requests to one host are serialized with at least 3 seconds between them. Responses are
  cached on disk and re-requested with `If-None-Match` / `If-Modified-Since`.
- **Content signals**: if robots.txt says `Content-Signal: ai-input=no`, the page is never
  sent to a model.
- **Browser**: a 401/403/429, or a listing that's clearly drawn by JavaScript, goes to the
  `PageRenderer` interface ([browser.py](src/greenroom_ingest/browser.py)). For now that's
  a stub, so those sources end as `needs_browser`.
- **Snapshots** ([snapshots.py](src/greenroom_ingest/snapshots.py)):
  `snapshots/venue_site/<sourceId>/<sha256>.<ext>`, one per page read. The key of the
  listing page is the candidate's `source.snapshotKey`. A `latest.json` next to them holds
  the last listing hash, which is how unchanged sources are skipped (see contract notes).
- **Not shows**: skating, yoga, bingo, run clubs, trivia nights and "Closed" notices are left
  out by title. So are shows an rhp-events calendar lists at another place; a venue's own
  rooms count as the venue (`_ROOMS` in [rhp_events.py](src/greenroom_ingest/rhp_events.py)).
- **Dropped shows**: after a complete read, the agent sends the key of every show the calendar
  listed, and the API hides upcoming shows that are gone
  ([rules](../../apps/api/README.md#dropped-listings)). A model's read never counts as complete.
- **Candidates** ([candidates.py](src/greenroom_ingest/candidates.py)) are built as plain
  dicts and validated with the generated `EventCandidate` model before submitting, in
  batches of 25. Past events are dropped. Shows with a date but no time get a 20:00
  placeholder and `uncertainFields: ["startsAt"]`.
- **The model** ([extract.py](src/greenroom_ingest/extract.py)) gets the page's main text
  with each link's URL written after it, and returns a typed list via Strands' structured
  output. Links it returns that aren't on the page are dropped, and its confidence is capped
  at 0.85.

### Model and cost

`us.anthropic.claude-haiku-5-5` on Bedrock (US cross-region inference profile), max 8,000
output tokens, page text capped at 24,000 characters (about 6,000 tokens). Only sources
with no structured data use it: 1 of the 9 seeded venues today (Harrah's), one call per pass. A call is roughly 7k input + 2–5k output tokens, about
**$0.002–0.003 at Haiku 5.5's first-party price** ($0.10 / $0.50 per million), so well
under a cent per pass. Check the Bedrock price page before relying on that. A daily pass costs
well under $1/month in model calls.

**Status:** not in use. AWS hasn't opened Bedrock model access for this account, so model
sources end as `needs_model` with this extractor. The daily job uses Schematron instead.

### The local model: Schematron

`--extractor schematron` reads pages with
[Schematron-3B](https://huggingface.co/inference-net/Schematron-3B), a small open HTML-to-JSON
model running in [Ollama](https://ollama.com) on this machine: no AWS, no cost per call. See
[ADR-011](../../docs/adr/0011-swappable-extractors.md). One-time setup, a 3.4 GB
download:

```bash
ollama pull hf.co/mradermacher/Schematron-3B-GGUF:Q8_0
```

The model only copies text as shown. [schematron.py](src/greenroom_ingest/schematron.py) does
the rest: it cleans the HTML, cuts it into pieces of about 6,000 characters between elements,
works out years and 24-hour times, and checks every fact against the event's own card on the
page. A date, price, name or link found only in a neighbour's card is dropped or corrected.

It takes about 40 seconds per piece on an M4 Mac mini with 16 GB: 4 minutes for Harrah's.
Ollama handles one piece at a time, so venues queue. `--routing agent`
still needs Bedrock.

### Seeded venues today

| Venue | Method | Notes |
| --- | --- | --- |
| The Orange Peel | rhp-events cards | one page for every show; includes its downstairs room, Pulp |
| The Grey Eagle | rhp-events cards | same plugin; prices are on the cards |
| Asheville Music Hall | rhp-events cards | same plugin; includes The One Stop, downstairs |
| Jack of the Wood | iCal | the feed isn't linked from the page; robots.txt `Crawl-delay: 10` |
| Asheville Yards | JSON-LD on the listing | ice rink sessions are left out |
| Highland Brewing | events API | 13–14 shows, two requests |
| Harrah's Cherokee Center | model | no structured data; iCal link is gone (410) |
| Fleetwood's | needs the browser | listings come from a JavaScript widget that challenges scripted requests |
| Sierra Nevada (Mills River) | needs the browser | behind a bot challenge, which we don't work around |

## Evals

```bash
uv run python -m evals.run                  # or: pnpm eval. Offline, free, ~2 s
uv run python -m evals.run --with-model --profile greenroom   # adds the model cases
```

```bash
uv run python -m evals.run --with-model --extractor schematron    # ~8 min, no AWS
uv run python -m evals.run --with-model --extractor schematron --model-only  # ~25 min
```

`--model-only` hides the structured data, so the model has to read all five listings with
shows on them. That is how to see whether a rule works beyond the page it was written for.

`evals/fixtures/<case>/` holds pages saved from six seeded venues (slimmed to text, links
and JSON-LD), the pass's date, and a hand-checked `expected.json`. The specialist runs on
them through the fake MCP server, so the score is for exactly what a real pass submits.
Scoring is per field (title, start, doors, ticket link, age, status, price, performers):
precision is "of what we said, how much was right", recall is "of what was there, how much
we found". An unknown value counts as saying nothing. `tests/test_evals.py` runs them in
CI and fails below 0.85 field F1 or if any case ends with the wrong status.

Current scores (structured-data cases, no model):

| | precision | recall |
| --- | --- | --- |
| events | 100% | 100% |
| fields | 100% | 87.1% |

Misses are performers (JSON-LD on these sites doesn't name them) and one ticket link that
only appears as a button. The saved pages are from before the rhp-events and iCal
readers were pointed at these venues, so those readers are covered by their own tests instead
(`tests/test_rhp_events.py`). The two model cases (Harrah's, Asheville Music Hall) are scored
only with `--with-model`; without it they're checked to stop at `needs_model`. To add a
case: `uv run python -m evals.save_fixture <case> --source-url <url>` (fetches politely,
once), then write `expected.json` by reading the saved pages.

Schematron scores with `--model-only` (events are 100% / 100% on all five):

| Listing | Fields precision | Fields recall | |
| --- | --- | --- | --- |
| Harrah's | 99.0% | 95.1% | needs a model |
| Asheville Music Hall | 97.5% | 98.0% | read from its cards since December 2026 |
| The Grey Eagle | 100% | 88.1% | first 5 events checked; 4 of 5 misses aren't shown on the listing |
| Jack of the Wood | 100% | 95.5% | first 5 events checked |
| Asheville Yards | 83.3% | 83.3% | 1 event; the "mistake" is a support act missing from `expected.json` |

What's left is nearly all performers: acts the model didn't list, and names only a person could
split ("Bird and Byron" is one band, "Chicago Farmer and Ed Jurdi" is two acts).

## Contract notes (for packages/contracts)

- **Recording a fetch.** The orchestrator calls `record_source_fetch` once per fetched
  source per run (`ok` / `unchanged` with the hash and snapshot key, `failed` with the
  error).
  The S3 `latest.json` pointer stays as the fallback for skipping unchanged sources.
- **Venue names.** `get_sources` gives a `venueId` but no venue name, so `venue.name` on
  each candidate comes from the event's JSON-LD location, the page's `og:site_name`, or the
  source name.
- **Date-only shows** use a 20:00 placeholder plus `uncertainFields: ["startsAt"]`.
- **Non-music events** (wrestling, gymnastics) are skipped by the model prompt. The other
  readers submit whatever a venue publishes, apart from the titles listed under "Not shows".
- **Gateway tool names** are prefixed (`get-sources___get_sources`); the MCP client maps
  them back to the contract names.

## Running every day on the Mac mini

Installed since 2026-12-20: a pass runs at 06:00, with later starts as retries.
[Running ingestion on the mini](../../docs/running-on-the-mini.md) covers the schedule, logs,
alarms and AWS key. Rehearse it without AWS:

```bash
uv run python -m greenroom_ingest.daily --dry-run   # logs: ~/Library/Logs/greenroom/dry-run
```

`launchd/` has the job: the plist template, `run-daily.sh` (what launchd starts: fast-forwards
the service clone to `origin/main`, then runs `greenroom_ingest.daily`), and `install.sh` /
`uninstall.sh`, both with `--dry-run`.

## Deploying to AgentCore Runtime (later, once Bedrock is open)

What AgentCore Runtime deployment will need:

- **Container**: an arm64 image with this package and an entrypoint
  (`bedrock_agentcore` app) that runs `Orchestrator.run_pass()` once per invocation.
- **Agent CDK stack** in `infra/`: the Runtime, an execution role, and an EventBridge
  Scheduler rule (daily) that invokes it.
- **MCP over Gateway**: done in `gateway.py`. The role needs `bedrock-agentcore:InvokeGateway`.
- **IAM**: `bedrock:InvokeModel*` on the Haiku inference profile; `s3:GetObject` and
  `s3:PutObject` on `artifacts/snapshots/*`.
- **AgentCore Browser**: a `PageRenderer` backed by a Browser session (Playwright over
  CDP) for Fleetwood's and Sierra Nevada, plus `bedrock-agentcore:*BrowserSession*`.
- **Later specialists**: social/calendar (public pages only), flyer, dedupe reviewer.

## Layout

- `src/greenroom_ingest/`
  - `orchestrator.py`: one pass: sources → specialists → run report
  - `venue_site.py`: the venue-site specialist (fetch → snapshot → extract → submit)
  - `fetch.py`, `browser.py`: polite HTTP, and the browser interface (stubbed)
  - `events_api.py`, `rhp_events.py`: readers for two calendar plugins
  - `structured.py`: JSON-LD, iCal and page-text helpers
  - `extract.py`: model extraction (Strands + Bedrock), and the `Extractor` interface
  - `schematron.py`: the same job with a local model in Ollama
  - `candidates.py`: ParsedEvent → validated EventCandidate, batching
  - `snapshots.py`: S3 / local snapshot stores
  - `gateway.py`: signed MCP connection to the real tools on AgentCore Gateway
  - `daily.py`: the unattended daily run on the mini; `launchd/` has its job template
  - `tools_client.py`, `fake_mcp.py`: the MCP tools, and an in-process fake server
  - `seed.py`, `config.py`, `cli.py`: seed sources, settings, the `greenroom-ingest` CLI
  - `base.py`: `ContractModel`: strict mode, camelCase output, shared by all models
  - `contracts/`: generated pydantic models (see above); `contracts/tools/` holds the MCP
    tool inputs and outputs
- `scripts/codegen.py`: JSON Schema → pydantic; `create-runner-key.sh`: the daily job's AWS key
- `tests/`: pytest (no network: fake fetchers, a scripted model, the fake MCP server)
- `evals/`: saved pages, expected candidates, and the scorer
