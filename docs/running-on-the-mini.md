# Running ingestion on the mini

The plan for running the daily ingest pass on the Mac mini while Bedrock is closed to this
account ([ADR-011](adr/0011-swappable-extractors.md)). Written 2026-12-12, updated 2026-12-20.
Steps 1 and 2 are done. **Step 3 is prepared but not deployed, and nothing is installed on the mini.**

```
Mac mini                                        AWS (us-east-1)
launchd ─▶ greenroom_ingest.daily               AgentCore Gateway ─▶ 4 tool Lambdas
             └▶ greenroom-ingest ── signed ───▶   get_sources, lookup_events, record_source_fetch ─▶ Aurora
                  ├▶ venue websites               submit_event_candidates ─▶ SQS ─▶ worker ─▶ Aurora
                  ├▶ Ollama (localhost)
                  └▶ snapshots ───────────────▶ S3 artifacts bucket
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
| Daily wrapper and launchd template                                     | built, not installed. A dry run of the wrapper passed on 2026-12-12 (125 events, under 3 minutes; both model venues were unchanged that day, so they were skipped) | `agents/ingest`        |
| AWS identity for the job                                               | missing                                                                                                                                                            | step 4                 |
| Email when a pass fails                                                | missing                                                                                                                                                            | step 8                 |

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

| What happens                | Result                                                                                                                                        |
| --------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| The mini is asleep at 06:00 | launchd starts the job when it wakes                                                                                                          |
| The mini is off at 06:00    | The job starts at the next login                                                                                                              |
| Reboot, and nobody logs in  | **Nothing runs until someone logs in.** With FileVault on, macOS can't log in by itself. The email alarm in step 8 is what catches this       |
| A pass fails                | Tried again at the next start, up to four or five times a day. Unchanged pages aren't processed again                                         |
| A pass hangs                | Stopped after 60 minutes, counted as failed                                                                                                   |
| Two starts overlap          | Can't happen: launchd never runs a second copy of a job                                                                                       |
| Ollama isn't running        | The wrapper opens it and waits up to 90 seconds. If that fails, venues with structured data are still ingested, and the pass counts as failed |

**Logs** are in `~/Library/Logs/greenroom-ingest/`: `run-<time>.log` (output), `run-<time>.json`
(full report) and `state.json` (last success, last problem). They are deleted after 30 days.

**Finding out about a failure:**

1. A macOS notification, at most once a day. Already built, but only seen at the mini.
2. An email from AWS when there has been **no successful pass for 30 hours**. The wrapper reports
   each success as a CloudWatch metric; an alarm treats silence as failure and emails through
   SNS. That one alarm covers a failed pass, a crashed job, a mini that's off and lost internet,
   because it waits for good news instead of relying on the mini to send bad news. Not built: it
   needs AWS resources and one more permission.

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
`cloudwatch:PutMetricData`, limited by a `cloudwatch:namespace` condition to `Greenroom/Ingest`.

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
5. 🔑 **Create the key and store it.** The user does this themselves, so it never passes through a
   Claude session. This command asks for the JSON line instead of taking it as an argument, so it
   isn't saved in the shell history:

   ```bash
   security add-generic-password -s greenroom-ingest-aws -a "$USER" -T /usr/bin/security -w
   ```

6. 🔑 **One real pass by hand, for one venue,** writing to the real database. Highland
   Brewing is the smallest (10 events, one page). Then check the events through the REST API and that the dead-letter queue is
   empty. Then one full pass.
7. 🔑 **Install the job.** Use a separate clone that only follows `main`, such as
   `~/Services/greenroom`, so switching branches during development can't change or break it. Fill
   in the template, save it as `~/Library/LaunchAgents/dev.greenroom.ingest.plist` and load it:

   ```bash
   launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/dev.greenroom.ingest.plist
   ```

   Also set Ollama to open at login.

8. 🔑 **Add the email alarm** (CloudWatch metric, alarm, SNS topic, one permission), plus an alarm
   for anything in the dead-letter queue. Confirm the subscription email, then test it by leaving
   the job unloaded for 30 hours.

To stop it all: `launchctl bootout gui/$(id -u)/dev.greenroom.ingest`, then disable the key.
