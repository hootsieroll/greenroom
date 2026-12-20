# ADR-011: Swappable extractors, with ingestion on the Mac mini for now

- **Status:** Accepted (2026-12-12)
- **Date:** 2026-12-12
- **Related:** [ADR-001](0001-overall-architecture.md), [ADR-005](0005-event-contract.md),
  ADR-008 (agent framework and per-agent models, not yet written)

## Context

ADR-001 has the ingest agents read structured data first and use a Bedrock model only for pages
that have none. Today that is 2 of the 9 seeded venues: Harrah's Cherokee Center and Asheville
Music Hall.

Bedrock is closed to this AWS account. AWS refused access on 2026-12-08 and gave no date, and
every Bedrock model tried on 2026-12-12 was blocked. Until that changes, those two venues
produce no events.

The model step is already behind a small interface (`Extractor`: one page in, events out), so
another model can fill it without touching the rest of the pipeline.

## Decision

1. **The extractor is a setting.** `--extractor` or `GREENROOM_EXTRACTOR` picks `bedrock` or
   `schematron`. **Bedrock stays the default.** Each candidate records the model that read it
   (`extractedBy.model`), so reads from different models can be told apart later.
2. **The second extractor is Schematron-3B**, an open HTML-to-JSON model (Llama 3.2 license),
   run locally in Ollama on an M4 Mac mini with 16 GB.
3. **The model copies, code decides.** A 3B model copies text well and reasons badly. It returns
   text as shown ("Dec 10", "Show: 9 pm"). Code works out years and times, then checks each fact
   against the event's own card on the page. What isn't there is dropped: unknown beats invented
   (ADR-005).
4. **Rules must be general.** A mistake that only a page-specific rule would fix is accepted.
   `evals.run --model-only` scores the extractor on venues the rules weren't written for.

### Scores

Precision / recall, on saved pages.

| Listing | | Events | Fields before | Fields after |
| --- | --- | --- | --- | --- |
| Harrah's | needs a model | 69.0 / 95.2 → **100 / 100** | 74.6 / 83.3 | **99.0 / 95.1** |
| Asheville Music Hall | needs a model | 100 / 100 → **100 / 100** | 95.0 / 96.0 | **97.5 / 98.0** |
| The Grey Eagle | held out | 100 / 100 → **100 / 100** | 92.5 / 88.1 | **100 / 88.1** |
| Jack of the Wood | held out | 100 / 100 → **100 / 100** | 91.3 / 95.5 | **100 / 95.5** |
| Asheville Yards | held out | 0 of 1 found → **1 of 1** | nothing read | **83.3 / 83.3** |

"Before" is the first version for the two venues that need a model. For the held-out venues it
is the version with card checks, scored before anyone had looked at how it did on them.

How far to trust this:

- **The "before" column is the fair test for held-out venues.** It exposed real bugs (an event
  title inside a `<header>` was thrown away, "7 pm - 9:30 pm" was read as doors and show), and
  fixing them used up those pages as unseen data. A new venue may expose more.
- **The held-out answer keys are short:** 5, 5 and 1 events. For The Grey Eagle the whole listing
  was also compared with a one-off parser for that page: all 61 events were found, and start
  time, doors and ticket link were right on the 60 whose titles matched exactly.
- **The Grey Eagle's recall is understated.** 4 of its 5 misses are facts its listing doesn't
  show; the answer key took them from the event pages. The "mistake" at Asheville Yards is a
  support act that is on the page but not in the answer key.
- **No Bedrock score exists to compare with**, because Bedrock has never run on this account.

Reading takes about 40 seconds per 6,000 characters of cleaned HTML, so about 4 minutes each for
Harrah's and Asheville Music Hall. Unchanged pages are skipped, so most passes would take less.

### Where ingestion runs

5. **The whole pass runs on the Mac mini, once a day, while Bedrock is closed.** The mini fetches
   the pages, reads them with Schematron where needed, and submits candidates through the same
   AgentCore Gateway tools the agents would use in AWS. Everything behind the Gateway (queue,
   worker, database, API) stays in AWS as ADR-001 has it. Only that job sets
   `GREENROOM_EXTRACTOR=schematron`.

   The mini only makes outbound calls, it adds no AWS cost of its own, and going back is a
   settings change. The plan is in [Running ingestion on the mini](../running-on-the-mini.md).

**What would make us switch back to Bedrock:** AWS grants this account model access, and a Haiku
run of `evals.run --with-model` on Harrah's and Asheville Music Hall does at least as well as
Schematron (events 100 / 100, fields 98.0 / 97.0 over the two) within the $25 a month budget.
Then the pass moves to AgentCore Runtime as ADR-001 planned, the launchd job is unloaded and its
AWS credentials are deleted. Revisit sooner if the mini misses passes for more than a few days
in a month.

## Consequences

- Both venues that need a model can be read today, at no cost per call and with no Bedrock.
- Switching back to Bedrock is one setting, and the evals can compare the two on the same pages.
- Ingestion depends on one home machine, its power and its internet connection. If it stops, the
  site keeps serving the events it has, and they slowly go out of date.
- The mini holds AWS credentials for an unattended job, so they can do very little (see the plan).
- AgentCore Runtime, the Browser tool and agent routing go unused for now, since they need AWS or
  Bedrock. Fleetwood's and Sierra Nevada still need a browser either way.
- There are two extractors to maintain. `schematron.py` has more rules than `extract.py`, since
  code does what a larger model would do itself.
- The card checks rely on a page giving each event its own block. Where no card can be found, a
  fact only has to appear somewhere in the same piece of the page.
- Performers are the weak spot: 88% precision and 79% recall on the saved pages, and worse in a
  live dry run on 2026-12-12. That run found every show (43 at Asheville Music Hall, 20 at
  Harrah's), but about 18 of the 63 came back with no performers although the title names the
  act ("Seven Teller", "DOOM GONG"). The model skips the field for some pieces of a page and not
  others. The act is still in the title, and code doesn't guess it, because the same rule would
  make "Throwback Thursday" a band.

## Alternatives considered

Where ingestion runs:

- **Split: AWS runs the pass, the mini reads the pages that need a model from S3.** The other
  venues wouldn't depend on the mini, but it means two schedules and a hand-off to build for two
  venues.
- **A tunnel from AWS to Ollama on the mini.** The pipeline would stay in AWS, but it exposes a
  home machine, and Ollama has no sign-in of its own.
- **Schematron in AWS.** No home machine, but a CPU Lambda would be slow and a GPU instance would
  break the $25 a month budget.
- **Wait for Bedrock.** No change to ADR-001, but there is no date, and
  Harrah's and Asheville Music Hall would stay empty until then.

Which model:

- **Schematron-8B:** likely better at performers, but about 8.5 GB at the same precision on a
  16 GB machine, and probably more than twice as slow. Not worth it for the mistakes that are
  left while events, dates and links are right. It is the next thing to try if
  missing performers turn out to matter, for example for deduplication.
- **A paid model API outside AWS:** simple and cheap at this volume, but another account and key
  to look after, and it moves away from the all-AWS design in ADR-001.
- **A hand-written parser per venue:** exact and fast for two venues, but it breaks silently when
  a site is redesigned, and every new venue needs another one.
- **Leaving the two venues out:** they include the city's largest venue. Rejected.
