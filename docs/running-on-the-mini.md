# Running ingestion on the mini

How the daily ingest pass runs on the Mac mini while Bedrock is closed to this account
([ADR-011](adr/0011-swappable-extractors.md)): the schedule, what happens when it fails, its
AWS key, and how to install it. **Installed and running since 2026-12-20.**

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

## Checking on it

On the mini:

```bash
cat ~/Library/Logs/greenroom/state.json                         # last success, last problem
less "$(ls -t ~/Library/Logs/greenroom/run-*.log | head -1)"    # the latest pass, venue by venue
```

In AWS, two things show that what the agent sent was saved: both queues of `GreenroomIngest` are
empty, and the worker's log has a "message processed" line for each batch of up to 25 shows. A
batch that fails is retried after 12 minutes, up to three tries in all.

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
| Reboot, and nobody logs in  | **Nothing runs until someone logs in.** With FileVault on, macOS can't log in by itself. The email alarm is what catches this                 |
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

**Chosen: the IAM user, with its key in the Keychain.** What decides it is how little the
key can do. Someone who copied it could submit made-up event candidates, read and overwrite
saved copies of public web pages, and see file names in the bucket. They couldn't reach the
database, other AWS services or any private data. Roles Anywhere protects better against a copied
key, but not against someone already on the mini, who could use either. For this risk its
certificate upkeep isn't worth it.

It does break the repo's "no access keys are stored anywhere" rule, so it is a deliberate,
temporary exception: replace the key every 90 days (made on 2026-12-20, so by 2027-03-20), and delete the user when ingestion moves to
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
    },
    {
      "Sid": "ReportSuccessfulPasses",
      "Effect": "Allow",
      "Action": "cloudwatch:PutMetricData",
      "Resource": "*",
      "Condition": { "StringEquals": { "cloudwatch:namespace": "Greenroom/Ingest" } }
    }
  ]
}
```

It is defined in `GreenroomIngestRunner` (`infra/lib/ingest-runner-stack.ts`). `ListBucket` is
there because S3 answers "forbidden" instead of "not found" for a missing file without it, and a
venue's first pass looks for a `latest.json` that doesn't exist yet. `PutMetricData` can't be
limited by resource, only by namespace.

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

## Install the job

For a new Mac, or to change the schedule. The stacks must be deployed first. Everything here needs
the owner's go-ahead: it creates a key and writes to the live database.

1. **Confirm the alarm email.** After the first deploy, AWS sends a "Subscription Confirmation" to
   the budget address. Until its link is clicked, no alarm email is delivered.
2. **Create the key and store it.** Sign in with `aws login --profile greenroom`, then run this
   yourself, so the key never passes through a Claude session. It goes from AWS straight into the
   Keychain and is never shown. If storing it fails, the script deletes it from AWS again:

   ```bash
   agents/ingest/scripts/create-runner-key.sh
   ```

3. **Set Ollama to open at login** and download the model
   ([command](../agents/ingest/README.md#the-local-model-schematron)).
4. **Install.** The two values are stack outputs, read with the admin profile. Rehearse first:

   ```bash
   export GREENROOM_GATEWAY_URL=$(aws cloudformation describe-stacks --profile greenroom --stack-name GreenroomIngest --query "Stacks[0].Outputs[?OutputKey=='GatewayUrl'].OutputValue" --output text)
   export GREENROOM_ARTIFACTS_BUCKET=$(aws cloudformation describe-stacks --profile greenroom --stack-name GreenroomData --query "Stacks[0].Outputs[?OutputKey=='ArtifactsBucketName'].OutputValue" --output text)
   agents/ingest/launchd/install.sh --dry-run
   agents/ingest/launchd/install.sh
   ```

   The script clones the repo to `~/Services/greenroom` (if it isn't there), runs `uv sync`, fills
   in the template, saves it as `~/Library/LaunchAgents/dev.greenroom.ingest.plist` and loads it.
   **Loading starts a real pass at once** (`RunAtLoad`). Run it again to change the plist.

The user must be logged in at the Mac's desktop. The script also works over SSH then, because it
loads the job into that login session, which is what lets the job read the Keychain. A command
started directly over SSH can't read it.

## Replace the key

The script won't overwrite a key, so remove the old one first. Passes fail between the two steps;
the next start tries again:

```bash
aws iam list-access-keys --profile greenroom --user-name greenroom-ingest-runner
aws iam delete-access-key --profile greenroom --user-name greenroom-ingest-runner --access-key-id <old key id>
security delete-generic-password -s greenroom-ingest-aws
agents/ingest/scripts/create-runner-key.sh
```

## Stop it

`agents/ingest/launchd/uninstall.sh` (or `launchctl bootout gui/$(id -u)/dev.greenroom.ingest`),
then delete the key as above. The no-successful-pass alarm emails about 30 hours later.

## Cost

Cents a month for Gateway, Lambda, SQS and logs. Aurora is the part to watch, since each pass
wakes it: $0.06–0.12 for each hour awake, so about $1–4 a month for one pass a day (an estimate).
