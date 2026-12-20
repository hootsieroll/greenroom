"""The unattended wrapper: when it runs, what counts as failure, and who hears about it."""

import os
import plistlib
from collections.abc import Callable
from datetime import datetime, timedelta
from pathlib import Path

import pytest

from greenroom_ingest import cli, daily
from greenroom_ingest.config import Settings
from greenroom_ingest.daily import read_state, run_daily, run_pass
from greenroom_ingest.orchestrator import RunReport
from greenroom_ingest.venue_site import SourceResult, Status

NOW = datetime.fromisoformat("2026-12-14T06:00:00-05:00")
SETTINGS = Settings(extractor="schematron")
TEMPLATE = Path(__file__).parents[1] / "launchd" / "greenroom-ingest.plist.template"


class Job:
    """Runs the daily job with fakes and records what it did."""

    def __init__(self, folder: Path) -> None:
        self.folder = folder
        self.passes = 0
        self.told: list[str] = []
        self.reported = 0
        self.report_problem: str | None = None

    def start(self, now: datetime, problem: str | None = None, ollama: str | None = None) -> int:
        def run(arguments: list[str], log: Path) -> str | None:
            self.passes += 1
            return problem

        def report() -> str | None:
            self.reported += 1
            return self.report_problem

        wake: Callable[[Settings], str | None] = lambda _settings: ollama  # noqa: E731
        return run_daily(
            SETTINGS, self.folder, now, [], wake=wake, run=run, tell=self.told.append, report=report
        )


@pytest.fixture
def job(tmp_path: Path) -> Job:
    return Job(tmp_path)


def test_one_success_ends_the_day(job: Job) -> None:
    assert job.start(NOW) == 0
    assert job.start(NOW + timedelta(hours=4)) == 0
    assert job.passes == 1
    job.start(NOW + timedelta(days=1))
    assert job.passes == 2


def test_a_failed_pass_is_retried_and_reported_once_a_day(job: Job) -> None:
    assert job.start(NOW, problem="Gateway said no") == 1
    assert job.start(NOW + timedelta(hours=4), problem="Gateway said no") == 1
    assert job.told == ["Gateway said no"]
    assert job.start(NOW + timedelta(hours=8)) == 0
    assert job.passes == 3
    assert read_state(job.folder).last_problem is None
    job.start(NOW + timedelta(days=1), problem="Gateway said no")
    assert len(job.told) == 2


def test_only_a_success_is_reported_to_cloudwatch(job: Job) -> None:
    job.start(NOW, problem="Gateway said no")
    assert job.reported == 0
    job.start(NOW + timedelta(hours=4))
    job.start(NOW + timedelta(hours=8))  # the day is already done: no second report
    assert job.reported == 1


def test_a_failed_report_is_logged_but_the_pass_still_counts(job: Job) -> None:
    job.report_problem = "couldn't report the success to CloudWatch: EndpointConnectionError"
    assert job.start(NOW) == 0
    assert read_state(job.folder).last_success == NOW.date().isoformat()
    assert job.told == []  # the alarm, not a notification, deals with reports that never arrive
    (log,) = job.folder.glob("run-*.log")
    assert "warning: couldn't report the success" in log.read_text()


def test_the_metric_is_the_one_the_alarm_watches() -> None:
    alerts = (Path(__file__).parents[3] / "infra" / "lib" / "ingest-alerts.ts").read_text()
    assert f'INGEST_METRIC_NAMESPACE = "{daily.METRIC_NAMESPACE}"' in alerts
    assert f'PASS_SUCCEEDED_METRIC = "{daily.PASS_SUCCEEDED_METRIC}"' in alerts


def test_the_pass_still_runs_without_ollama_but_is_not_a_success(job: Job) -> None:
    assert job.start(NOW, ollama="Ollama isn't answering") == 1
    assert job.passes == 1
    assert read_state(job.folder).last_success is None


def test_old_logs_are_deleted(job: Job) -> None:
    old, recent = job.folder / "run-old.log", job.folder / "run-recent.log"
    for path, age in ((old, 31), (recent, 2)):
        path.write_text("")
        then = (NOW - timedelta(days=age)).timestamp()
        os.utime(path, (then, then))
    job.start(NOW)
    assert not old.exists()
    assert recent.exists()


def test_run_pass_reports_what_a_crashed_process_said(tmp_path: Path) -> None:
    log = tmp_path / "run.log"
    problem = run_pass(["--no-such-flag"], log)  # a real process that exits with an error
    assert problem is not None
    assert "--no-such-flag" in problem


def test_run_pass_stops_a_pass_that_hangs(tmp_path: Path) -> None:
    problem = run_pass(["--dry-run"], tmp_path / "run.log", timeout=0.01)
    assert problem is not None
    assert "stopped after" in problem


@pytest.mark.parametrize("arguments", [[], ["--profile", "greenroom-ingest"]])
def test_a_real_run_refuses_to_start_half_configured(
    arguments: list[str], monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.delenv("GREENROOM_GATEWAY_URL", raising=False)
    with pytest.raises(SystemExit):
        daily.main(arguments)


def result(name: str, status: Status, *notes: str) -> SourceResult:
    return SourceResult(f"src_{name}", name, "https://x.example", status, notes=list(notes))


def test_known_gaps_are_not_problems_but_failures_are() -> None:
    report = RunReport("run-1", NOW, "table")
    assert cli.problems(report) == ["no sources to check"]
    report.results = [
        result("Fine", "submitted"),
        result("Browser", "needs_browser", "listings load with JavaScript"),
        result("Robots", "blocked_by_robots", "robots.txt says no"),
    ]
    assert cli.problems(report) == []
    report.results += [
        result("Broken", "failed", "HTTP 500"),
        result("Model", "needs_model", "model unavailable: Ollama: ConnectError"),
        result("Unrecorded", "submitted", "record_source_fetch failed: boom"),
    ]
    assert [p.split(":")[0] for p in cli.problems(report)] == ["Broken", "Model", "Unrecorded"]


def test_the_launchd_template_is_valid_and_runs_the_wrapper() -> None:
    plist = plistlib.loads(TEMPLATE.read_bytes())
    assert plist["ProgramArguments"][-3:] == [
        "__CLONE__/agents/ingest/launchd/run-daily.sh", "--profile", "greenroom-ingest",
    ]  # fmt: skip
    assert plist["EnvironmentVariables"]["GREENROOM_EXTRACTOR"] == "schematron"
    assert plist["RunAtLoad"] is True
