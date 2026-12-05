"""The report generator on the committed synthetic fixtures (tests/fixtures, see make_fixtures.py)."""

import json
import math
from pathlib import Path

import pytest

import analysis as A
import build
from loader import find_runs, load_run

FIX = Path(__file__).resolve().parent / "fixtures"


def run_dir(session: str, variant: str) -> Path:
    return FIX / f"session-{session}" / variant


def test_find_runs_expands_sessions():
    runs = find_runs([FIX])
    assert len(runs) == 13
    assert find_runs([run_dir("delivery", "u10")]) == [run_dir("delivery", "u10")]
    assert len(find_runs([FIX / "session-delivery", FIX / "session-delivery"])) == 3


def test_loader_reads_every_artifact():
    r = load_run(run_dir("delivery", "u20"))
    assert r.scenario == "delivery" and r.users == 20
    assert r.stats and r.history and r.docker and r.server_after
    assert len(r.samples.select("deliver")) > 100
    assert {"Type", "Name", "95%"} <= set(r.stats[0])


def test_latency_summary_matches_numpy():
    vals = [1.0, 2.0, 3.0, 4.0, 100.0]
    s = A.latency_summary(vals)
    assert s["count"] == 5 and s["p50"] == 3.0 and s["max"] == 100.0
    assert math.isnan(A.latency_summary([])["p95"])


def test_deliver_summary_and_errors():
    r = load_run(run_dir("delivery", "u10"))
    d = A.deliver_summary(r)
    assert d["count"] > 100 and 0 < d["p50"] < d["p95"] <= d["p99"]
    assert d["msg_per_s"] > 0 and 0.9 < d["delivery_ratio"] <= 1.01
    e = A.error_ratios(r)
    assert e["requests"] > 0 and 0 <= e["http"] < 0.05 and 0 <= e["overall"] < 0.05


def test_ramp_steps_find_the_breaking_point():
    r = load_run(run_dir("ramp", "step5-max20"))
    steps = A.steps(r, 200.0, 0.01)
    assert [s.users for s in steps] == [5, 10, 15, 20]
    assert steps[0].deliver_p95 < steps[-1].deliver_p95
    brk = A.breaking_point(steps)
    assert brk is not None and brk.users == 15  # the fixture's latency model crosses 200 ms there


def test_idle_memory_fit_is_positive():
    r = load_run(run_dir("idle", "u30"))
    m = A.ws_memory(r)
    assert m["kb_per_conn"] > 0


def test_server_deltas():
    r = load_run(run_dir("delivery", "u10"))
    d = A.server_deltas(r)
    assert d["mongo insert"] == 400 and d["redis commands"] == 3000


@pytest.fixture(scope="module")
def report(tmp_path_factory) -> Path:
    out = tmp_path_factory.mktemp("report")
    return build.build([FIX], out, "test report")


def test_report_is_self_contained(report: Path):
    html = (report / "index.html").read_text(encoding="utf-8")
    assert html.count("data:image/png;base64,") >= 40
    assert "http://" not in html and "https://" not in html  # no CDN, no external asset
    assert "SLO вперше порушено на 15" in html


def test_report_writes_pngs_and_markdown(report: Path):
    pngs = list((report / "charts").glob("*.png"))
    names = {p.name for p in pngs}
    for expected in ("compare__vs_users.png", "compare__fanout.png", "compare__payload.png",
                     "compare__cdf.png", "compare__idle.png", "session-ramp__step5-max20__steps.png",
                     "session-idle__u30__wsmem.png", "session-history__u10__history.png"):
        assert expected in names
    assert all(p.read_bytes()[:8] == b"\x89PNG\r\n\x1a\n" for p in pngs)
    md = (report / "summary.md").read_text(encoding="utf-8")
    assert md.count("| session-") == 13
    assert "SLO broken first at **15 users**" in md
    rows = json.loads((report / "summary.json").read_text(encoding="utf-8"))
    assert len(rows) == 13 and all("deliver_p95" in r for r in rows)


def test_rebuild_from_cli(tmp_path: Path):
    assert build.main([str(run_dir("delivery", "u10")), "--out", str(tmp_path / "r")]) == 0
    assert (tmp_path / "r" / "index.html").exists()
