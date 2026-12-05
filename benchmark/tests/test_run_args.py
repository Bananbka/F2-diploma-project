"""run.py planning and command building, plus topology planning. No Docker involved."""

import argparse
import sys
from pathlib import Path

import pytest

import run
from bench.config import parse_size, size_label
from bench.topology import plan_topology


def args(*argv: str) -> argparse.Namespace:
    return run.build_parser().parse_args(list(argv))


@pytest.mark.parametrize("text,seconds", [("90", 90), ("90s", 90), ("5m", 300), ("1h", 3600), ("1h30m", 5400)])
def test_parse_duration(text, seconds):
    assert run.parse_duration(text) == seconds


@pytest.mark.parametrize("bad", ["5x", "m5", "", "1h 30"])
def test_parse_duration_rejects(bad):
    with pytest.raises(argparse.ArgumentTypeError):
        run.parse_duration(bad)


def test_sizes():
    assert [parse_size(s) for s in ("100B", "4KB", "64k", "5MB", "50m")] == [100, 4096, 65536, 5 * 2**20, 50 * 2**20]
    assert [size_label(n) for n in (100, 4096, 5 * 2**20)] == ["100B", "4KB", "5MB"]


def test_mode_is_required_and_exclusive():
    with pytest.raises(SystemExit):
        args()
    with pytest.raises(SystemExit):
        args("--scenario", "delivery", "--matrix")


def test_delivery_one_run_per_user_level():
    vs = run.plan_scenario(args("--scenario", "delivery", "--users", "100,500,1000", "--duration", "5m"), "delivery")
    assert [(v.name, v.users, v.duration_s, v.accounts_needed) for v in vs] == [
        ("u100", 100, 300, 100), ("u500", 500, 300, 500), ("u1000", 1000, 300, 1000)]
    assert vs[0].topology == {"kind": "mixed", "group_size": 10, "spares": 0, "users": 100}
    assert vs[0].env["BENCH_SCENARIO"] == "delivery" and vs[0].env["BENCH_LIMITS"] == "off"


def test_fanout_rounds_users_to_whole_groups_and_adds_spares():
    vs = run.plan_scenario(args("--scenario", "fanout", "--users", "200"), "fanout")
    assert [(v.name, v.users, v.accounts_needed) for v in vs] == [
        ("g2", 200, 300), ("g10", 200, 220), ("g50", 200, 204), ("g200", 200, 201)]
    assert all(v.env["BENCH_ROTATE_EVERY"] == "30.0" for v in vs)


def test_payload_text_and_attachments():
    vs = run.plan_scenario(args("--scenario", "payload"), "payload")
    assert [v.name for v in vs] == ["text-100B", "text-4KB", "text-64KB", "attach-100KB", "attach-5MB", "attach-50MB"]
    attach = vs[-1]
    assert attach.env["BENCH_ATTACH_SIZE"] == str(50 * 2**20) and attach.users == 4
    assert float(attach.env["BENCH_DELIVERY_TIMEOUT"]) >= 120


def test_ramp_and_spike_use_shapes():
    ramp = run.plan_scenario(args("--scenario", "ramp", "--step-users", "100", "--step-max", "500",
                                  "--step-time", "2m"), "ramp")[0]
    assert ramp.shape == "step" and ramp.expected_seconds == 5 * 120 and ramp.accounts_needed == 500
    spike = run.plan_scenario(args("--scenario", "spike", "--spike-base", "20"), "spike")[0]
    assert spike.shape == "spike" and spike.users == 200 and spike.expected_seconds == 180


def test_history_uses_dedicated_accounts():
    v = run.plan_scenario(args("--scenario", "history", "--users", "50"), "history")[0]
    assert v.accounts_needed == 0 and v.topology is None


def test_matrix_covers_user_levels():
    sessions = run.plan(args("--matrix", "--matrix-users", "100,500,1000"))
    by = {sc: [v.users for v in vs] for sc, vs in sessions}
    assert by["delivery"] == by["idle"] == by["history"] == [100, 500, 1000]
    assert "ramp" in by and "fanout" in by and "payload" in by


def test_compose_commands_are_always_scoped_to_the_bench_project():
    cmd = run.compose_cmd("down", "-v")
    assert cmd[:4] == ["docker", "compose", "-p", "messgags-bench"]
    assert cmd[cmd.index("-f", 5) + 1] == "../benchmark/docker-compose.bench.yml"


def test_locust_commands(tmp_path: Path):
    v = run.plan_scenario(args("--scenario", "delivery", "--users", "50", "--duration", "2m"), "delivery")[0]
    single = run.locust_cmds(v, tmp_path, 1)
    assert len(single) == 1
    c = single[0]
    assert c[0] == sys.executable and "--headless" in c and "--csv-full-history" in c
    assert c[c.index("-u") + 1] == "50" and c[c.index("-t") + 1] == "120s"
    dist = run.locust_cmds(v, tmp_path, 3)
    assert "--master" in dist[0] and dist[0][dist[0].index("--expect-workers") + 1] == "3"
    assert all("--worker" in w for w in dist[1:]) and len(dist) == 4
    ramp = run.plan_scenario(args("--scenario", "ramp"), "ramp")[0]
    assert "-u" not in run.locust_cmds(ramp, tmp_path, 1)[0]  # the shape drives the user count


def test_dry_run_touches_nothing(capsys):
    assert run.main(["--scenario", "delivery", "--users", "10,20", "--dry-run"]) == 0
    out = capsys.readouterr().out
    assert "u10" in out and "u20" in out


@pytest.mark.parametrize("kind,size,expected", [
    ("private", 10, [[0, 1], [2, 3], [4, 5], [6, 7], [8, 9]]),
    ("group", 4, [[0, 1, 2, 3], [4, 5, 6, 7], [8, 9]]),
])
def test_plan_topology(kind, size, expected):
    assert [c["members"] for c in plan_topology(10, kind, size)] == expected


def test_plan_topology_mixed_gives_everyone_a_peer_and_a_group():
    plan = plan_topology(20, "mixed", 5)
    for u in range(20):
        kinds = sorted(c["kind"] for c in plan if u in c["members"])
        assert kinds == ["group", "private"]
    private_peer = {u: next(c["members"] for c in plan if c["kind"] == "private" and u in c["members"]) for u in range(20)}
    groups = [c["members"] for c in plan if c["kind"] == "group"]
    assert any(set(private_peer[0]) - set(g) for g in groups if 0 in g)
