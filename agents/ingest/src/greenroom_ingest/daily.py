"""The unattended daily pass on the Mac mini: what launchd starts (see docs/running-on-the-mini.md).

    uv run python -m greenroom_ingest.daily            # what the launchd job runs
    uv run python -m greenroom_ingest.daily --dry-run  # the same, against the fake server

launchd starts it at login and several times a day, and the first run that succeeds ends the
day: later ones see that and stop. So a reboot, a power cut or a failed pass costs a few hours,
not a day, with no retry logic beyond "try again at the next start".

Each run: already done today? → wake Ollama → run greenroom-ingest → log → tell the user if it
failed, or tell CloudWatch if it worked. The pass runs as a separate process, so a crash or a
hang in it can't stop the report.

The email when something breaks comes from AWS, not from here: an alarm goes off when no
"pass succeeded" metric has arrived for 30 hours (infra/lib/ingest-alerts.ts). Waiting for good
news also catches the failures this program can't report, such as the mini being switched off.
"""

import argparse
import json
import subprocess
import sys
import time
from collections.abc import Callable
from dataclasses import asdict, dataclass
from datetime import datetime, timedelta
from pathlib import Path
from typing import Any, cast

import boto3
import httpx

from greenroom_ingest.config import Settings, settings_from_env

STATE_DIR = Path.home() / "Library" / "Logs" / "greenroom"
KEEP_LOGS = timedelta(days=30)
PASS_TIMEOUT_SECONDS = 60 * 60  # a normal pass takes about 15 minutes
OLLAMA_WAIT_SECONDS = 90
# Must match infra/lib/ingest-alerts.ts, which alarms on this metric.
METRIC_NAMESPACE = "Greenroom/Ingest"
PASS_SUCCEEDED_METRIC = "PassSucceeded"


@dataclass
class State:
    """What the last runs did, kept in ``state.json`` between them."""

    last_success: str | None = None  # ISO date, in the machine's time zone
    last_attempt: str | None = None
    last_problem: str | None = None
    notified_on: str | None = None


def read_state(folder: Path) -> State:
    path = folder / "state.json"
    # **dict passes each key as a keyword argument (≈ spreading an object into named options).
    return State(**json.loads(path.read_text())) if path.exists() else State()


def write_state(folder: Path, state: State) -> None:
    (folder / "state.json").write_text(json.dumps(asdict(state), indent=2))


def delete_old_logs(folder: Path, now: datetime) -> None:
    for log in folder.glob("run-*"):
        if now.timestamp() - log.stat().st_mtime > KEEP_LOGS.total_seconds():
            log.unlink()


# ------------------------------------------------------------------------------- Ollama


def ollama_problem(settings: Settings) -> str | None:
    """Why Ollama can't read pages right now, or None when it can."""
    try:
        response = httpx.get(f"{settings.ollama_url}/api/tags", timeout=5)
        response.raise_for_status()
    except httpx.HTTPError as error:
        return f"Ollama isn't answering: {type(error).__name__}"
    names = {model["name"] for model in response.json()["models"]}
    if settings.schematron_model not in names:
        return f"Ollama doesn't have {settings.schematron_model}"
    return None


def wake_ollama(settings: Settings, wait_seconds: float = OLLAMA_WAIT_SECONDS) -> str | None:
    """Start the Ollama app if it isn't answering. Returns what is still wrong, if anything."""
    problem = ollama_problem(settings)
    if problem is None or "isn't answering" not in problem:
        return problem
    subprocess.run(["/usr/bin/open", "-g", "-a", "Ollama"], check=False)  # -g: in the background
    deadline = time.monotonic() + wait_seconds
    while problem is not None and time.monotonic() < deadline:
        time.sleep(3)
        problem = ollama_problem(settings)
    return problem


# ------------------------------------------------------------------------- telling the user


def notify(message: str) -> None:
    """Show a macOS notification. Seen only by someone at the mini; see the plan for email."""
    # The message goes in as an argument, not into the script text, so quotes can't break it.
    script = "on run argv\ndisplay notification (item 1 of argv) with title (item 2 of argv)\nend"
    subprocess.run(
        ["/usr/bin/osascript", "-e", script, message[:200], "Greenroom ingest failed"], check=False
    )


def report_success(profile: str, region: str) -> str | None:
    """Tell CloudWatch a pass succeeded. Returns what went wrong, or None.

    The runner's IAM policy allows PutMetricData only in this one namespace.
    """
    try:
        session = boto3.Session(profile_name=profile, region_name=region)
        # Only the S3 type stubs are installed (see cli.py), so pyright can't know this
        # client's methods. cast() (≈ `as any` in TS) turns checking off for this one call.
        cloudwatch = cast("Any", session.client("cloudwatch"))  # pyright: ignore[reportUnknownMemberType]
        cloudwatch.put_metric_data(
            Namespace=METRIC_NAMESPACE,
            MetricData=[{"MetricName": PASS_SUCCEEDED_METRIC, "Value": 1, "Unit": "Count"}],
        )
    # Any error at all (no network, a refused key): a pass that worked still worked. Missing
    # reports set the alarm off after 30 hours, which is the right outcome if it keeps failing.
    except Exception as error:
        return f"couldn't report the success to CloudWatch: {type(error).__name__}: {error}"
    return None


# --------------------------------------------------------------------------------- the run


def run_pass(arguments: list[str], log: Path, timeout: float = PASS_TIMEOUT_SECONDS) -> str | None:
    """Run greenroom-ingest, with its output in ``log``. Returns the problem, or None."""
    command = [sys.executable, "-m", "greenroom_ingest.cli", *arguments]
    with log.open("a") as output:
        try:
            done = subprocess.run(
                command, stdout=output, stderr=subprocess.STDOUT, timeout=timeout, check=False
            )
        except subprocess.TimeoutExpired:
            return f"the pass was stopped after {timeout / 60:.0f} minutes"
    if done.returncode == 0:
        return None
    lines = [line for line in log.read_text().splitlines() if line.strip()]
    said = [line.removeprefix("problem: ") for line in lines if line.startswith("problem: ")]
    return "; ".join(said) or (lines[-1] if lines else f"exit code {done.returncode}")


def run_daily(
    settings: Settings,
    folder: Path,
    now: datetime,
    arguments: list[str],
    force: bool = False,
    wake: Callable[[Settings], str | None] = wake_ollama,
    run: Callable[[list[str], Path], str | None] = run_pass,
    tell: Callable[[str], None] = notify,
    report: Callable[[], str | None] | None = None,
) -> int:
    """One start of the job. The last four parameters are swapped for fakes in tests.

    ``report`` tells CloudWatch about a success; None (a dry run) tells nobody.
    """
    folder.mkdir(parents=True, exist_ok=True)
    state = read_state(folder)
    today = now.date().isoformat()
    if state.last_success == today and not force:
        return 0
    delete_old_logs(folder, now)
    name = f"run-{now:%Y-%m-%dT%H%M%S}"
    log = folder / f"{name}.log"

    # Five of the venues don't need the model, so a missing Ollama doesn't stop the pass.
    ollama = wake(settings) if settings.extractor == "schematron" else None
    problem = run([*arguments, "--out", str(folder / f"{name}.json")], log)
    # With Ollama down, a pass can still look fine if no page needed the model today.
    problem = "; ".join(p for p in (ollama, problem) if p) or None

    state.last_attempt, state.last_problem = now.isoformat(timespec="seconds"), problem
    reported = None
    if problem is None:
        state.last_success = today
        reported = report() if report else None  # ≈ `report ? report() : null`
    elif state.notified_on != today:  # once a day, however often it is retried
        tell(problem)
        state.notified_on = today
    write_state(folder, state)
    with log.open("a") as output:
        if reported:
            output.write(f"warning: {reported}\n")
        output.write(f"result: {problem or 'ok'}\n")
    return 1 if problem else 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Run today's ingest pass, unless it's done.")
    parser.add_argument("--force", action="store_true", help="run even if today's pass is done")
    parser.add_argument("--dry-run", action="store_true", help="use the fake server, write nothing")
    parser.add_argument("--profile", help="AWS profile for the Gateway and S3")
    args = parser.parse_args(argv)
    settings = settings_from_env()
    if not args.dry_run and not (args.profile and settings.gateway_url):
        # Without this, a job with a missing setting would "succeed" against the fake server
        # every day, or run with whatever AWS profile happens to be the default.
        parser.error("a real run needs --profile and GREENROOM_GATEWAY_URL (or use --dry-run)")
    arguments = ["--dry-run"] if args.dry_run else ["--profile", args.profile]
    folder = STATE_DIR / "dry-run" if args.dry_run else STATE_DIR
    # A lambda is a one-line nameless function (≈ an arrow function), so the profile and region
    # are fixed now and the call happens later, only after a successful pass.
    report = None if args.dry_run else lambda: report_success(args.profile, settings.region)
    now = datetime.now().astimezone()
    return run_daily(settings, folder, now, arguments, args.force, report=report)


if __name__ == "__main__":
    sys.exit(main())
