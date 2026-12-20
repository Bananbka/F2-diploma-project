"""Regenerate benchmark/tests/fixtures/ (synthetic run directories for the report tests).

    python benchmark/tests/make_fixtures.py

Each fixture run is a real, short, headless Locust run of tests/fixture_locustfile.py (no network,
fabricated latencies), so the CSV/HTML files have exactly Locust's format. params.json,
docker_stats.csv and the server snapshots are synthesised next to them in run.py's layout.
"""

from __future__ import annotations

import csv
import json
import math
import os
import random
import shutil
import subprocess
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
FIXTURES = HERE / "fixtures"

# (session, variant, scenario, users, seconds, env, extra params)
RUNS = [
    ("delivery", "u10", "delivery", 10, 8, {"FIXTURE_LABEL": "private"}, {}),
    ("delivery", "u20", "delivery", 20, 8, {"FIXTURE_LABEL": "private"}, {}),
    ("delivery", "u40", "delivery", 40, 8, {"FIXTURE_LABEL": "private", "FIXTURE_SLOWDOWN": "0.5"}, {}),
    ("delivery-limits-on", "u20", "delivery", 20, 8,
     {"FIXTURE_LABEL": "private", "FIXTURE_SLOWDOWN": "1.3"}, {"limits": "on", "label": "limits on"}),
    ("ramp", "step5-max20", "ramp", 20, 0, {"FIXTURE_LABEL": "group10", "FIXTURE_GROUP": "10",
                                             "FIXTURE_SHAPE": "step", "FIXTURE_SLOWDOWN": "1.5"}, {"shape": "step"}),
    ("idle", "u10", "idle", 10, 6, {"FIXTURE_KIND": "idle"}, {}),
    ("idle", "u30", "idle", 30, 6, {"FIXTURE_KIND": "idle"}, {}),
    ("fanout", "g2", "fanout", 10, 6, {"FIXTURE_KIND": "fanout", "FIXTURE_LABEL": "group2", "FIXTURE_GROUP": "2"},
     {"topology": {"kind": "group", "group_size": 2, "spares": 1, "users": 10}}),
    ("fanout", "g10", "fanout", 10, 6, {"FIXTURE_KIND": "fanout", "FIXTURE_LABEL": "group10", "FIXTURE_GROUP": "10"},
     {"topology": {"kind": "group", "group_size": 10, "spares": 1, "users": 10}}),
    ("payload", "text-100B", "payload", 6, 6, {"FIXTURE_LABEL": "100B", "FIXTURE_PAYLOAD": "100"},
     {"env": {"BENCH_TEXT_SIZE": "100"}}),
    ("payload", "text-64KB", "payload", 6, 6, {"FIXTURE_LABEL": "64KB", "FIXTURE_PAYLOAD": "65536"},
     {"env": {"BENCH_TEXT_SIZE": "65536"}}),
    ("payload", "attach-5MB", "payload", 4, 6, {"FIXTURE_LABEL": "attach 5MB", "FIXTURE_ATTACH": str(5 * 1024 * 1024)},
     {"env": {"BENCH_TEXT_SIZE": "100", "BENCH_ATTACH_SIZE": str(5 * 1024 * 1024)}}),
    ("history", "u10", "history", 10, 6, {"FIXTURE_KIND": "history"}, {}),
]

SERVICES = ["api", "celery-worker", "mongodb", "postgres", "redis", "redis-events", "rustfs", "gateway"]


def docker_stats(run_dir: Path, start: float, end: float, users: int, scenario: str) -> None:
    rng = random.Random(users)
    with (run_dir / "docker_stats.csv").open("w", newline="") as f:
        w = csv.writer(f)
        w.writerow(["ts", "container", "service", "cpu_pct", "mem_bytes", "mem_limit_bytes", "mem_pct",
                    "net_rx_bytes", "net_tx_bytes", "block_read_bytes", "block_write_bytes", "pids"])
        t = start
        while t <= end + 0.01:
            frac = min(1.0, (t - start) / max(1.0, end - start) * 2)
            for svc in SERVICES:
                if svc == "api":
                    per_conn = 0.09 if scenario == "idle" else 0.05
                    mem = (140 + per_conn * users * frac + rng.uniform(-1, 1)) * 1e6
                    cpu = 5 + users * 2.0 * frac + rng.uniform(-3, 3)
                else:
                    mem = (60 + SERVICES.index(svc) * 25 + rng.uniform(-1, 1)) * 1e6
                    cpu = 1 + users * 0.3 * frac * (svc in ("mongodb", "redis-events", "postgres")) + rng.uniform(0, 1)
                w.writerow([f"{t:.3f}", f"messgags-bench-{svc}-1", svc, f"{max(cpu, 0):.2f}", int(mem),
                            int(8e9), f"{mem / 8e9 * 100:.2f}", 0, 0, 0, 0, 20])
            t += 1.0


def snapshots(run_dir: Path, users: int) -> None:
    before = {"phase": "before", "mongo_opcounters": {"insert": 1000, "query": 500, "command": 9000},
              "pg_database": {"xact_commit": 10000, "blks_hit": 500000, "tup_returned": 80000},
              "redis": {"total_commands_processed": 20000, "used_memory": 2_000_000},
              "redis_events": {"total_commands_processed": 5000, "used_memory": 1_500_000}}
    after = json.loads(json.dumps(before))
    after["phase"] = "after"
    after["mongo_opcounters"]["insert"] += users * 40
    after["mongo_opcounters"]["query"] += users * 90
    after["pg_database"]["xact_commit"] += users * 120
    after["redis"]["total_commands_processed"] += users * 300
    after["redis_events"]["total_commands_processed"] += users * 200
    after["mongo_slow_ops_count"] = 2
    after["mongo_slow_ops"] = [{"op": "query", "ns": "messenger_db.messages", "millis": 140, "plan": "IXSCAN { chat_id: 1, _id: -1 }",
                                "docs_examined": 100, "nreturned": 100, "command": '{"find": "messages"}'}]
    (run_dir / "server_before.json").write_text(json.dumps(before, indent=2))
    (run_dir / "server_after.json").write_text(json.dumps(after, indent=2))


def make(session: str, variant: str, scenario: str, users: int, seconds: int, env: dict, extra: dict) -> None:
    run_dir = FIXTURES / f"session-{session}" / variant
    if run_dir.exists():
        shutil.rmtree(run_dir)
    run_dir.mkdir(parents=True)
    penv = {**os.environ, "BENCH_RUN_DIR": str(run_dir), "FIXTURE_SEED": str(users), **env}
    cmd = [sys.executable, "-m", "locust", "-f", str(HERE / "fixture_locustfile.py"), "--headless",
           "--csv", str(run_dir / "locust"), "--csv-full-history", "--html", str(run_dir / "locust_report.html"),
           "--loglevel", "WARNING", "--only-summary"]
    if seconds:
        cmd += ["-u", str(users), "-r", str(users), "-t", f"{seconds}s"]
    import time

    start = time.time()
    subprocess.run(cmd, env=penv, check=False, cwd=HERE)
    end = time.time()
    docker_stats(run_dir, start, end, users, scenario)
    snapshots(run_dir, users)
    params = {
        "scenario": scenario, "variant": variant, "label": "", "users": users, "duration_s": seconds,
        "spawn_rate": users, "shape": "none", "limits": "off", "workers": 1, "api_workers": 1,
        "env": {}, "topology": None, "started_at": start, "finished_at": end, "wall_seconds": round(end - start, 1),
        "slo_p95_ms": 200.0, "slo_error_ratio": 0.01, "locust_exit_code": 0, "api_error_lines": 0,
        "machine": {"platform": "fixture", "cpu_logical": 12}, "fixture": True,
    }
    params.update(extra)
    (run_dir / "params.json").write_text(json.dumps(params, indent=2))
    (run_dir / "locust_report.html").unlink(missing_ok=True)  # ~1 MB each, not needed by the tests
    print(f"fixture {run_dir.relative_to(FIXTURES)}: {math.ceil(end - start)} s")


def main() -> int:
    for spec in RUNS:
        make(*spec)
    return 0


if __name__ == "__main__":
    sys.exit(main())
