"""The launchd scripts: the wrapper that updates the clone, and the install dry run.

These run the real bash scripts against throwaway git repos and fake programs in tmp_path,
so nothing here touches launchd, the real clone or AWS.
"""

import os
import plistlib
import shutil
import subprocess
from pathlib import Path

import pytest

LAUNCHD = Path(__file__).parents[1] / "launchd"


def git(*arguments: str, cwd: Path) -> str:
    done = subprocess.run(["git", *arguments], cwd=cwd, check=True, capture_output=True, text=True)
    return done.stdout.strip()


def fake_program(path: Path, body: str) -> None:
    """Write a small executable shell script at ``path``."""
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(f"#!/bin/bash\n{body}\n")
    path.chmod(0o755)  # 0o755 is an octal number, like chmod 755


class Service:
    """An "origin" repo and a clone of it laid out like the real one, with fake uv and python."""

    def __init__(self, root: Path) -> None:
        self.origin = root / "origin"
        self.clone = root / "clone"
        self.bin = root / "bin"
        self.calls = root / "calls.txt"
        self.origin.mkdir()
        git("init", "--quiet", "--initial-branch=main", cwd=self.origin)
        for key, value in (("user.name", "test"), ("user.email", "test@example.com")):
            git("config", key, value, cwd=self.origin)
        scripts = self.origin / "agents" / "ingest" / "launchd"
        scripts.mkdir(parents=True)
        shutil.copy(LAUNCHD / "run-daily.sh", scripts)
        self.commit("first")
        git("clone", "--quiet", str(self.origin), str(self.clone), cwd=root)
        for key, value in (("user.name", "test"), ("user.email", "test@example.com")):
            git("config", key, value, cwd=self.clone)
        # The clone's "python" records how it was called instead of running a pass.
        fake_program(
            self.clone / "agents" / "ingest" / ".venv" / "bin" / "python",
            f'echo "python $*" >> "{self.calls}"',
        )
        fake_program(self.bin / "uv", f'echo "uv $*" >> "{self.calls}"')

    def commit(self, message: str) -> None:
        (self.origin / "file.txt").write_text(message)
        git("add", "-A", cwd=self.origin)
        git("commit", "--quiet", "-m", message, cwd=self.origin)

    def run(self) -> str:
        environment = {**os.environ, "PATH": f"{self.bin}:{os.environ['PATH']}"}
        wrapper = self.clone / "agents" / "ingest" / "launchd" / "run-daily.sh"
        done = subprocess.run(
            ["/bin/bash", str(wrapper), "--profile", "greenroom-ingest"],
            env=environment, capture_output=True, text=True, check=True,
        )  # fmt: skip
        return done.stdout

    def head(self) -> str:
        return git("log", "-1", "--format=%s", cwd=self.clone)

    def called(self) -> list[str]:
        return self.calls.read_text().splitlines()


@pytest.fixture
def service(tmp_path: Path) -> Service:
    return Service(tmp_path)


def test_the_wrapper_fast_forwards_then_runs_the_daily_job(service: Service) -> None:
    service.commit("second")
    output = service.run()
    assert service.head() == "second"
    assert "at " in output
    assert service.called() == [
        "uv sync --frozen --quiet",
        "python -m greenroom_ingest.daily --profile greenroom-ingest",
    ]


def test_the_wrapper_leaves_a_clone_with_local_changes_alone(service: Service) -> None:
    (service.clone / "file.txt").write_text("edited by hand")
    service.commit("second")
    output = service.run()
    assert "not updated: the clone has local changes" in output
    assert service.head() == "first"
    assert service.called()[-1].startswith("python -m greenroom_ingest.daily")  # still runs


def test_the_wrapper_leaves_a_clone_on_another_branch_alone(service: Service) -> None:
    git("switch", "--quiet", "-c", "experiment", cwd=service.clone)
    service.commit("second")
    assert "is on 'experiment', not main" in service.run()
    assert service.head() == "first"


def test_the_wrapper_never_merges_a_clone_that_has_moved_away(service: Service) -> None:
    (service.clone / "other.txt").write_text("a local commit")
    git("add", "-A", cwd=service.clone)
    git("commit", "--quiet", "-m", "local", cwd=service.clone)
    service.commit("second")
    assert "can't be fast-forwarded" in service.run()
    assert service.head() == "local"


# ----------------------------------------------------------------------------- install.sh


def install_dry_run(home: Path, **environment: str) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        ["/bin/bash", str(LAUNCHD / "install.sh"), "--dry-run"],
        env={"PATH": os.environ["PATH"], "HOME": str(home), **environment},
        capture_output=True, text=True, check=False,
    )  # fmt: skip


def test_install_dry_run_fills_in_the_plist_and_changes_nothing(tmp_path: Path) -> None:
    done = install_dry_run(
        tmp_path,
        GREENROOM_GATEWAY_URL="https://gw.example/mcp?a=1&b=2",  # & would break naive XML
        GREENROOM_ARTIFACTS_BUCKET="artifacts-bucket",
    )
    assert done.returncode == 0, done.stderr
    plist = plistlib.loads(done.stdout.encode())
    clone = f"{tmp_path}/Services/greenroom"
    assert plist["Label"] == "dev.greenroom.ingest"
    assert plist["ProgramArguments"] == [
        "/usr/bin/caffeinate", "-i", "/bin/bash",
        f"{clone}/agents/ingest/launchd/run-daily.sh", "--profile", "greenroom-ingest",
    ]  # fmt: skip
    assert plist["WorkingDirectory"] == f"{clone}/agents/ingest"
    variables = plist["EnvironmentVariables"]
    assert variables["GREENROOM_GATEWAY_URL"] == "https://gw.example/mcp?a=1&b=2"
    assert variables["GREENROOM_ARTIFACTS_BUCKET"] == "artifacts-bucket"
    assert variables["PATH"].endswith(":/usr/bin:/bin:/usr/sbin:/sbin")
    assert plist["StandardOutPath"] == f"{tmp_path}/Library/Logs/greenroom/launchd.log"
    assert "__" not in done.stdout
    assert "would run: git clone" in done.stderr
    assert "would run: launchctl bootstrap" in done.stderr
    assert list(tmp_path.iterdir()) == []  # not even a folder was made


def test_install_refuses_to_run_without_the_stack_outputs(tmp_path: Path) -> None:
    done = install_dry_run(tmp_path, GREENROOM_ARTIFACTS_BUCKET="artifacts-bucket")
    assert done.returncode == 1
    assert "GREENROOM_GATEWAY_URL is not set" in done.stderr
