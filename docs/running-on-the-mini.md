# Running ingestion on the mini

The plan for running the daily ingest pass on the Mac mini while Bedrock is closed to this
account ([ADR-011](adr/0011-swappable-extractors.md)). Written 2026-12-12, updated 2026-12-20
(the job's install script and the email alarms).
Steps 1 and 2 are done. **Step 3 is prepared but not deployed, and nothing is installed on the mini.**

```
Mac mini                                        AWS (us-east-1)
launchd ─▶ run-daily.sh (git fast-forward)      AgentCore Gateway ─▶ 4 tool Lambdas
           └▶ greenroom_ingest.daily              get_sources, lookup_events, record_source_fetch ─▶ Aurora
             ├▶ greenroom-ingest ── signed ───▶   submit_event_candidates ─▶ SQS ─▶ worker ─▶ Aurora
             │    ├▶ venue websites                                          └▶ DLQ ─▶ alarm ─▶ email
             │    ├▶ Ollama (localhost)
             │    └▶ snapshots ───────────────▶ S3 artifacts bucket
             └▶ "pass succeeded" metric ─────▶ CloudWatch ─▶ alarm after 30 h of silence ─▶ email
```

## What exists and what is missing

Checked against the account, read-only: on 2026-12-12 (the stacks and the live API) and on
2026-12-20 (`cdk diff`).

| Piece                                                                  | State                                                                                                                                                              | Where                  |
| ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------- |
| CI roles and budget (`GreenroomCi`)                                    | deployed                                                                                                                                                           | `main`                 |
| VPC, Aurora, artifacts bucket (`GreenroomData`)                        | deployed                                                                                                                                                           | `main`                 |
| REST API (`GreenroomApi`)                                              | deployed                                                                                                                                                           | `main`                 |
| Database tables, `greenroom_app` user, venue seed                      | in place: the live API returns all 9 venues (and no events yet)                                                                                                    | `packages/db`          |
| Source seed                                                            | **not checked directly**. It is in the same SQL as the venues, which `packages/db/README.md` says was run on 2026-12-07, so it is probably there. Step 6 shows it  | `packages/db`          |
| Gateway, 4 tools, queue, dead-letter queue, worker (`GreenroomIngest`) | **not deployed**                                                                                                                                                   | `claude/ingest-deploy` |
| Ingest agent                                                           | on `main`                                                                                                                                                          | `agents/ingest`        |
| Schematron extractor                                                   | on `main`                                                                                                                                                          | `agents/ingest`        |
| Gateway client (`gateway.py`)                                          | built, tested over HTTP against the fake server and the real tool code (step 3), **never run against the real Gateway**                                            | `agents/ingest`        |
| Daily wrapper, launchd template, install script                        | built, not installed. A dry run of the wrapper passed on 2026-12-12 (125 events, under 3 minutes; both model venues were unchanged that day, so they were skipped) | `agents/ingest`        |
| AWS identity for the job                                               | missing                                                                                                                                                            | step 4                 |
| Email when ingestion stops working                                     | written, **not deployed**: two alarms in `GreenroomIngest`, one permission in `GreenroomIngestRunner`                                                              | step 8                 |

The client needed three things the fake server didn't: SigV4 signing, a timeout long enough for
Aurora to wake (a pass's first call is retried twice), and a refusal to run without a real bucket
for snapshots. Gateway's `target___tool` names were already handled.

Two things can only be learned from the real Gateway: that the `GatewayUrl` output is the full
MCP address, and that it accepts this MCP client's handshake. Step 6 is there to find out.

## The schedule

A **LaunchAgent** (runs as the logged-in user), not a LaunchDaemon: Ollama is a desktop app and
the AWS key sits in the login Keychain, and neither is available before login.

- **Starts:** at login, then 06:00, 10:00, 14:00 and 18:00.
- **One success ends the day.** Later starts see it in `state.json` and stop within a second.
- **Runs from its own clone,** `~/Services/greenroom`, never from a working copy. Before each
  start, `agents/ingest/launchd/run-daily.sh` fast-forwards it to `origin/main` and runs
  `uv sync --frozen`, so a merge to `main` reaches the job at its next start. It only ever
  fast-forwards: a clone on another branch, with local changes or with commits of its own is
  run as it is, with a warning in `launchd.log`. Whatever is on `main` runs on the mini with the
  job's key, so only merge to `main` what should.

| What happens                | Result                                                                                                                                        |
| --------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| The mini is asleep at 06:00 | launchd starts the job when it wakes                                                                                                          |
| The mini is off at 06:00    | The job starts at the next login                                                                                                              |
| Reboot, and nobody logs in  | **Nothing runs until someone logs in.** With FileVault on, macOS can't log in by itself. The email alarm in step 8 is what catches this       |
| A pass fails                | Tried again at the next start, up to four or five times a day. Unchanged pages aren't processed again                                         |
| A pass hangs                | Stopped after 60 minutes, counted as failed                                                                                                   |
| Two starts overlap          | Can't happen: launchd never runs a second copy of a job                                                                                       |
| Ollama isn't running        | The wrapper opens it and waits up to 90 seconds. If that fails, venues with structured data are still ingested, and the pass counts as failed |

**Logs** are in `~/Library/Logs/greenroom/`: `run-<time>.log` (output), `run-<time>.json`
(full report), `state.json` (last success, last problem) and `launchd.log` (the clone update and
anything before a pass starts). Run logs are deleted after 30 days.

**Finding out about a failure:**

1. A macOS notification, at most once a day. Already built, but only seen at the mini.
2. An email from AWS when there has been **no successful pass for 30 hours**. The wrapper reports
   each success as a CloudWatch metric (`Greenroom/Ingest` `PassSucceeded`); an alarm treats
   silence as failure and emails through SNS. That one alarm covers a failed pass, a crashed
   job, a mini that's off and lost internet, because it waits for good news instead of relying
   on the mini to send bad news. If sending the metric fails, the pass still counts and the log
   says so; the alarm goes off if it keeps failing.
3. An email when **anything lands in the candidates dead-letter queue** (a candidate the worker
   failed on three times).

Both alarms email the budget address (`GREENROOM_BUDGET_EMAIL`) and email again when they clear.
They and their topic are in `GreenroomIngest` (`infra/lib/ingest-alerts.ts`) and cost nothing:
two alarms, one metric and a few emails are inside the free tier.

A site that needs a browser or says no in robots.txt is a known gap, not a failure.

## AWS credentials for the job

The job runs with nobody there, so it can't use `aws login`, whose sessions end within a day.
`jay-admin` is ruled out: an unattended key must not be able to change the account.

| Choice                                                               | Cost                                                          | For                                                                                    | Against                                                                                                                          |
| -------------------------------------------------------------------- | ------------------------------------------------------------- | -------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| **IAM user with a tiny policy, key in the Keychain**                 | $0                                                            | About 10 minutes to set up; no extra software; nothing expires without warning         | A copied key works until it is disabled; has to be replaced by hand                                                              |
| **IAM Roles Anywhere** with our own certificate authority            | $0 (AWS Private CA would cost far more than the whole budget) | Hour-long credentials; AWS's own advice for machines outside AWS; no stored access key | A certificate authority to create and keep safe; an AWS helper program on the mini; ingestion stops when the certificate expires |
| **IAM Identity Center or `aws login`**                               | $0                                                            | No stored key                                                                          | Needs a person to sign in again and again                                                                                        |
| **GitHub Actions runner on the mini** (uses the existing OIDC trust) | $0                                                            | No stored key                                                                          | The repo is public, and GitHub advises against self-hosted runners on public repos: a pull request could run code at home        |

**Recommendation: the IAM user, with its key in the Keychain.** What decides it is how little the
key can do. Someone who copied it could submit made-up event candidates, read and overwrite
saved copies of public web pages, and see file names in the bucket. They couldn't reach the
database, other AWS services or any private data. Roles Anywhere protects better against a copied
key, but not against someone already on the mini, who could use either. For this risk its
certificate upkeep isn't worth it.

It does break the repo's "no access keys are stored anywhere" rule, so it is a deliberate,
temporary exception: replace the key every 90 days, and delete the user when ingestion moves to
Bedrock. If the job ever needs broader permissions, move to Roles Anywhere first.

### Exact permissions

The user has no console password, no groups and only this policy:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "CallIngestTools",
      "Effect": "Allow",
      "Action": "bedrock-agentcore:InvokeGateway",
      "Resource": "<GatewayArn output of GreenroomIngest>"
    },
    {
      "Sid": "ReadAndWriteSnapshots",
      "Effect": "Allow",
      "Action": ["s3:GetObject", "s3:PutObject"],
      "Resource": "arn:aws:s3:::<ArtifactsBucketName output of GreenroomData>/snapshots/*"
    },
    {
      "Sid": "TellMissingSnapshotsFromForbiddenOnes",
      "Effect": "Allow",
      "Action": "s3:ListBucket",
      "Resource": "arn:aws:s3:::<ArtifactsBucketName output of GreenroomData>"
    }
  ]
}
```

`ListBucket` is there because S3 answers "forbidden" instead of "not found" for a missing file
without it, and the first pass looks for a `latest.json` that doesn't exist yet. Step 8 adds
`cloudwatch:PutMetricData`, limited by a `cloudwatch:namespace` condition to `Greenroom/Ingest`
(written in `GreenroomIngestRunner`, deployed with step 8):

```json
{
  "Sid": "ReportSuccessfulPasses",
  "Effect": "Allow",
  "Action": "cloudwatch:PutMetricData",
  "Resource": "*",
  "Condition": { "StringEquals": { "cloudwatch:namespace": "Greenroom/Ingest" } }
}
```

### How the job reads the key

The AWS libraries can ask a command for credentials. This goes in `~/.aws/config`, and the key
itself is in no file:

```ini
[profile greenroom-ingest]
region = us-east-1
credential_process = /usr/bin/security find-generic-password -s greenroom-ingest-aws -w
```

The Keychain item holds one line of JSON, in the shape the AWS libraries expect:

```json
{ "Version": 1, "AccessKeyId": "...", "SecretAccessKey": "..." }
```

The wrapper won't start a real pass without `--profile`, so a missing profile is an error and
never falls back to another identity.

## Steps, in order

🔑 marks a step that needs the user's go-ahead.

1. ✅ **Check the account, read-only.** Done 2026-12-12, except for the source seed (table above).
2. ✅ **Merge the ingest agent and the Schematron extractor to `main` and push.** Done (`33d963e`).
3. ✅ **Merge `claude/ingest-deploy` to `main` and push.** Done 2026-12-20 (`7f3c17a`), on the second
   try: AgentCore refuses a Gateway whose MCP configuration is empty. The two read-only tools
   answer the mini, and unsigned requests are refused. **This deployed `GreenroomIngest`:** a push to
   `main` that touches `infra/`, `apps/api/`, `packages/contracts/`, `packages/db/` or the lockfile
   deploys every stack with no further question. Prepared on 2026-12-20:

   - **What changes** (`cdk diff --method=template`, which only reads): `GreenroomIngest` is new
     (the Gateway with 4 targets, 5 Lambdas, the queue and its dead-letter queue, and their roles
     and logs). The live API's Lambda gets new code, including the fix for the error on the first
     request after a quiet spell. `GreenroomData` and `GreenroomCi` don't change.
   - **Who can reach it:** the Gateway's address is on the internet, but it answers only signed
     requests from identities in this account that IAM allows. Nothing else new is public.
   - **Cost:** cents a month for Gateway, Lambda, SQS and logs. Aurora is the part to watch, since
     each pass wakes it: $0.06–0.12 for each hour awake, so about $1–4 a month for one pass a day.
   - **Checked:** the Python client, the Gateway tool schemas from the CDK template, the built tool
     Lambdas, the worker and a real PostgreSQL, run together on the mini. Only AWS's own parts
     were stand-ins: the Gateway, SQS and Aurora.
   - **Known gap:** nothing raises an alarm when a message lands in the dead-letter queue until
     step 8. Until then, look after each pass. Messages stay there for 14 days.

4. ✅ **Add the IAM user and policy above** to the CDK code (`GreenroomIngestRunner`), without a key
   (a key made by CDK would end up in CloudFormation). Merging it deploys it.
5. 🔑 **Create the key and store it.** The user runs this themselves, on the mini or over SSH, so the
   key never passes through a Claude session. It goes from AWS straight into the Keychain and is
   never shown. If storing it fails, the script deletes it from AWS again:

   ```bash
   agents/ingest/scripts/create-runner-key.sh
   ```

6. 🔑 **One real pass by hand, for one venue,** writing to the real database. Highland
   Brewing is the smallest (10 events, one page). Then check the events through the REST API and that the dead-letter queue is
   empty. Then one full pass.
7. 🔑 **Install the job,** after step 8 is deployed (otherwise the first metric is refused and
   every pass logs a warning). On the mini, in the user's own login session (not over SSH: the
   job must be loaded into the GUI session to read the Keychain). The two values are stack
   outputs; read them with the admin profile, then rehearse and install:

   ```bash
   export GREENROOM_GATEWAY_URL=$(aws cloudformation describe-stacks --profile greenroom --stack-name GreenroomIngest --query "Stacks[0].Outputs[?OutputKey=='GatewayUrl'].OutputValue" --output text)
   export GREENROOM_ARTIFACTS_BUCKET=$(aws cloudformation describe-stacks --profile greenroom --stack-name GreenroomData --query "Stacks[0].Outputs[?OutputKey=='ArtifactsBucketName'].OutputValue" --output text)
   agents/ingest/launchd/install.sh --dry-run
   agents/ingest/launchd/install.sh
   ```

   The script clones the repo to `~/Services/greenroom` (if it isn't there), runs `uv sync`, fills
   in the template, saves it as `~/Library/LaunchAgents/dev.greenroom.ingest.plist` and loads it.
   **Loading starts a real pass at once** (`RunAtLoad`). Run it again to change the plist.
   Also set Ollama to open at login.

8. 🔑 **Deploy the alarms** (written: SNS topic, two alarms, one permission). Merging to `main`
   deploys them. AWS then sends a "Subscription Confirmation" email to the budget address:
   **click its link**, or no alarm email is ever delivered. The no-success alarm goes off within
   minutes of the deploy, since no pass has reported yet; an email is sent only when an alarm
   changes state, so one sent before the link is clicked is lost. The first successful pass
   clears it and sends an "OK" email, which tests the whole path.

To stop it all: `agents/ingest/launchd/uninstall.sh` (or
`launchctl bootout gui/$(id -u)/dev.greenroom.ingest`), then disable the key.
