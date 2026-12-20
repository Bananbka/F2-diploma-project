"""The locustfile exposes exactly one user class (and shape) per scenario. `locust --list` only
imports the file and prints the classes; it starts no users and opens no connection."""

import os
import subprocess
import sys
from pathlib import Path

import pytest

BENCH = Path(__file__).resolve().parents[1]


@pytest.mark.parametrize("scenario,shape,expected", [
    ("delivery", "none", "ChatUser"), ("ramp", "step", "ChatUser"), ("spike", "spike", "ChatUser"),
    ("idle", "none", "IdleWsUser"), ("history", "none", "HistoryUser"), ("payload", "none", "ChatUser"),
])
def test_locustfile_lists_one_user_class(scenario, shape, expected):
    env = {**os.environ, "BENCH_SCENARIO": scenario, "BENCH_SHAPE": shape}
    env.pop("BENCH_RUN_DIR", None)
    res = subprocess.run([sys.executable, "-m", "locust", "-f", str(BENCH / "locustfile.py"), "--list"],
                         cwd=BENCH, env=env, capture_output=True, text=True, timeout=120)
    assert res.returncode == 0, res.stderr[-2000:]
    classes = [ln.strip() for ln in res.stdout.splitlines() if ln.strip() and not ln.startswith("Available")]
    assert classes == [expected], res.stdout
