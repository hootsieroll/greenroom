"""The evals run offline (structured-data cases only) and keep their routing and scores.

This guards the saved fixtures and the scorer. The model case is checked for routing only:
it must stop with "needs_model" when the model is off.
"""

import sys
from pathlib import Path

import pytest

# evals/ sits next to src/, not inside the installed package, so put the project root on
# the import path (≈ adding a path alias). Only tests need this.
sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from evals.run import main  # after the path change, on purpose


def test_evals_pass_without_a_model(capsys: pytest.CaptureFixture[str]) -> None:
    exit_code = main(["--min-f1", "0.85"])

    output = capsys.readouterr().out
    assert exit_code == 0, output
    assert "OVERALL" in output
