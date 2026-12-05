"""One command to run a benchmark end to end and get a report with charts.

    python benchmark/run.py --scenario delivery --users 100,500,1000 --duration 5m
    python benchmark/run.py --scenario ramp --step-users 50 --step-max 1000
    python benchmark/run.py --matrix
    python benchmark/run.py --down [--volumes]
    python benchmark/run.py --scenario delivery --dry-run      # print the plan, touch nothing

For every invocation it:
  1. brings up the ISOLATED compose project `messgags-bench` (own containers/volumes/ports),
     applies Alembic migrations, and waits for the API;
  2. seeds accounts / chats / history inside the bench API container (benchmark/seed/seed.py);
  3. for each variant (users level, group size, payload size, ...): snapshots server counters,
     starts `collect_stats.py`, runs Locust headless with CSV + HTML output, stops sampling,
     snapshots again, and saves the API log;
  4. writes everything to benchmark/results/<timestamp>-<scenario>/<variant>/ and builds the
     report (benchmark/report/build.py) into benchmark/results/<timestamp>-<scenario>/report/;
  5. stops the bench stack (volumes are kept so the account pool is reused; --down-volumes or
     `run.py --down --volumes` deletes them).

It never runs a compose command without `-p messgags-bench`, so the dev stack is not touched.
"""

from __future__ import annotations

import argparse
import json
import os
import platform
import re
import secrets
import shutil
import subprocess
import sys
import time
import urllib.error
import urllib.request
from dataclasses import dataclass, field
from datetime import datetime
from pathlib import Path

BENCH = Path(__file__).resolve().parent
REPO = BENCH.parent
SRC = REPO / "src"
STATE = BENCH / ".state"
RESULTS = BENCH / "results"
PROJECT = "messgags-bench"
API_URL = "http://localhost:8100"
WS_URL = "ws://localhost:8100/ws"
ORIGIN = "http://localhost:4300"

sys.path.insert(0, str(BENCH))
from bench.config import SCENARIOS, parse_size, size_label  # noqa: E402

DEFAULT_USERS = {
    "delivery": "100", "idle": "100", "history": "50", "fanout": "200", "payload": "20",
    "soak": "100", "ramp": "0", "spike": "0",
}
DEFAULT_DURATION = {
    "delivery": "5m", "idle": "5m", "history": "5m", "fanout": "3m", "payload": "3m",
    "soak": "1h", "ramp": "0", "spike": "0",
}
MATRIX_SCENARIOS = ("delivery", "idle", "history", "fanout", "payload", "ramp")


def parse_duration(text: str) -> int:
    """'90' / '90s' / '5m' / '1h' / '1h30m' -> seconds."""
    text = str(text).strip().lower()
    if re.fullmatch(r"\d+", text):
        return int(text)
    parts = re.findall(r"(\d+)\s*([hms])", text)
    if not parts or "".join(n + u for n, u in parts) != text.replace(" ", ""):
        raise argparse.ArgumentTypeError(f"bad duration: {text!r} (use e.g. 90s, 5m, 1h30m)")
    return sum(int(n) * {"h": 3600, "m": 60, "s": 1}[u] for n, u in parts)


def int_list(text: str) -> list[int]:
    return [int(x) for x in str(text).split(",") if x.strip()]


def size_list(text: str) -> list[int]:
    return [parse_size(x) for x in str(text).split(",") if x.strip()]


@dataclass
class Variant:
    """One Locust run."""

    name: str
    scenario: str
    users: int
    duration_s: int
    spawn_rate: float
    env: dict[str, str] = field(default_factory=dict)
    topology: dict[str, object] | None = None  # args for `seed.py topology`, None = not needed
    accounts_needed: int = 0
    shape: str = "none"

    @property
    def expected_seconds(self) -> int:
        if self.shape == "step":
            steps = int(self.env["BENCH_STEP_MAX_USERS"]) // int(self.env["BENCH_STEP_USERS"])
            return int(steps * float(self.env["BENCH_STEP_TIME"]))
        if self.shape == "spike":
            return int(sum(float(self.env[k]) for k in ("BENCH_SPIKE_AT", "BENCH_SPIKE_HOLD", "BENCH_SPIKE_AFTER")))
        return self.duration_s


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(
        description="Mess&Gags load benchmark (isolated compose project, Locust, report).",
        formatter_class=argparse.RawDescriptionHelpFormatter, epilog=__doc__,
    )
    mode = p.add_mutually_exclusive_group(required=True)
    mode.add_argument("--scenario", choices=SCENARIOS)
    mode.add_argument("--matrix", action="store_true", help="run --matrix-scenarios at --matrix-users")
    mode.add_argument("--down", action="store_true", help="stop the bench stack and exit")

    p.add_argument("--users", help="comma list of concurrent users, one run per value (default per scenario)")
    p.add_argument("--duration", type=parse_duration, help="per run, e.g. 90s, 5m, 1h (default per scenario)")
    p.add_argument("--spawn-rate", type=float, default=20.0, help="users started per second")
    p.add_argument("--limits", choices=["off", "on"], default="off",
                   help="off = raw capacity (RATE_LIMIT_ENABLED=false); on = the server's limits apply")
    p.add_argument("--workers", type=int, default=1,
                   help="Locust worker processes (>1 = master + workers; use ~1 per 300 users)")
    p.add_argument("--api-workers", type=int, default=1, help="uvicorn worker processes in the bench api")
    p.add_argument("--label", default="", help="free text stored with the run, shown in comparisons")

    g = p.add_argument_group("traffic")
    g.add_argument("--chat-kind", choices=["private", "group", "mixed"], default="mixed")
    g.add_argument("--group-size", type=int, default=10)
    g.add_argument("--send-interval", type=float, default=5.0, help="seconds between sends per user")
    g.add_argument("--text-size", default="100", help="plaintext bytes per message (e.g. 100, 4KB)")
    g.add_argument("--delivery-timeout", type=float, default=10.0)

    g = p.add_argument_group("fanout")
    g.add_argument("--group-sizes", default="2,10,50,200")
    g.add_argument("--rotate-every", type=float, default=30.0, help="seconds between membership changes (0 = off)")

    g = p.add_argument_group("payload")
    g.add_argument("--sizes", default="100B,4KB,64KB", help="text envelope plaintext sizes")
    g.add_argument("--attach-sizes", default="100KB,5MB,50MB", help="attachment sizes ('' = none)")
    g.add_argument("--attach-users", type=int, default=4)
    g.add_argument("--attach-interval", type=float, default=10.0)

    g = p.add_argument_group("idle")
    g.add_argument("--storm-every", type=float, default=0.0, help="drop and reconnect every socket every N s")

    g = p.add_argument_group("history")
    g.add_argument("--history-messages", type=int, default=100_000)
    g.add_argument("--history-chats", type=int, default=500)
    g.add_argument("--history-readers", type=int, default=20)
    g.add_argument("--history-method", choices=["mongo", "api"], default="mongo")
    g.add_argument("--reseed-history", action="store_true")

    g = p.add_argument_group("ramp / spike")
    g.add_argument("--step-users", type=int, default=50)
    g.add_argument("--step-time", type=parse_duration, default=60)
    g.add_argument("--step-max", type=int, default=1000)
    g.add_argument("--no-stop-on-breach", action="store_true")
    g.add_argument("--spike-base", type=int, default=50)
    g.add_argument("--spike-factor", type=float, default=10.0)
    g.add_argument("--spike-at", type=parse_duration, default=60)
    g.add_argument("--spike-hold", type=parse_duration, default=60)
    g.add_argument("--spike-after", type=parse_duration, default=60)

    g = p.add_argument_group("SLO")
    g.add_argument("--slo-p95-ms", type=float, default=200.0)
    g.add_argument("--slo-error", type=float, default=0.01)

    g = p.add_argument_group("matrix")
    g.add_argument("--matrix-users", default="100,500,1000")
    g.add_argument("--matrix-scenarios", default=",".join(MATRIX_SCENARIOS))

    g = p.add_argument_group("stack")
    g.add_argument("--no-up", action="store_true", help="assume the bench stack is already up")
    g.add_argument("--no-build", action="store_true", help="up without --build")
    g.add_argument("--keep-up", action="store_true", help="leave the bench stack running afterwards")
    g.add_argument("--down-volumes", "--volumes", dest="volumes", action="store_true",
                   help="with --down / at the end: also delete the bench volumes")
    g.add_argument("--dry-run", action="store_true", help="print the plan and exit")
    g.add_argument("--no-report", action="store_true")
    return p


def _common_env(args: argparse.Namespace, scenario: str) -> dict[str, str]:
    return {
        "BENCH_SCENARIO": scenario,
        "BENCH_LIMITS": args.limits,
        "BENCH_SEND_INTERVAL": str(args.send_interval),
        "BENCH_TEXT_SIZE": str(parse_size(args.text_size)),
        "BENCH_DELIVERY_TIMEOUT": str(args.delivery_timeout),
        "BENCH_SLO_P95_MS": str(args.slo_p95_ms),
        "BENCH_SLO_ERROR": str(args.slo_error),
        "BENCH_SPAWN_RATE": str(args.spawn_rate),
        "BENCH_WORKERS": str(args.workers),
    }


def plan_scenario(args: argparse.Namespace, scenario: str, users_override: str | None = None) -> list[Variant]:
    """Expand one scenario into concrete runs. Pure: no Docker, no files."""
    users = int_list(users_override or args.users or DEFAULT_USERS[scenario])
    duration = args.duration or parse_duration(DEFAULT_DURATION[scenario])
    base = _common_env(args, scenario)
    topo = {"kind": args.chat_kind, "group_size": args.group_size, "spares": 0}
    out: list[Variant] = []

    if scenario in ("delivery", "soak"):
        for u in users:
            out.append(Variant(f"u{u}", scenario, u, duration, args.spawn_rate, dict(base),
                               {**topo, "users": u}, u))
    elif scenario == "idle":
        env = {**base, "BENCH_STORM_EVERY": str(args.storm_every)}
        for u in users:
            out.append(Variant(f"u{u}", scenario, u, duration, args.spawn_rate, dict(env), None, u))
    elif scenario == "history":
        for u in users:
            # History seeds its own dedicated accounts (seed.py history), none from the pool.
            out.append(Variant(f"u{u}", scenario, u, duration, args.spawn_rate, dict(base), None, 0))
    elif scenario == "fanout":
        total = users[0]
        for g in int_list(args.group_sizes):
            groups = max(1, total // g)
            u = groups * g
            spares = 1 if args.rotate_every > 0 else 0
            env = {**base, "BENCH_ROTATE_EVERY": str(args.rotate_every)}
            out.append(Variant(f"g{g}", scenario, u, duration, args.spawn_rate, env,
                               {"kind": "group", "group_size": g, "spares": spares, "users": u},
                               u + spares * groups))
    elif scenario == "payload":
        u = users[0] - users[0] % 2 or 2
        for size in size_list(args.sizes):
            env = {**base, "BENCH_TEXT_SIZE": str(size)}
            out.append(Variant(f"text-{size_label(size)}", scenario, u, duration, args.spawn_rate, env,
                               {"kind": "private", "group_size": 2, "spares": 0, "users": u}, u))
        au = max(2, args.attach_users - args.attach_users % 2)
        for size in size_list(args.attach_sizes):
            env = {**base, "BENCH_TEXT_SIZE": "100", "BENCH_ATTACH_SIZE": str(size),
                   "BENCH_SEND_INTERVAL": str(args.attach_interval),
                   "BENCH_DELIVERY_TIMEOUT": str(max(args.delivery_timeout, 120.0))}
            out.append(Variant(f"attach-{size_label(size)}", scenario, au, duration, args.spawn_rate, env,
                               {"kind": "private", "group_size": 2, "spares": 0, "users": au}, au))
    elif scenario == "ramp":
        env = {**base, "BENCH_SHAPE": "step", "BENCH_STEP_USERS": str(args.step_users),
               "BENCH_STEP_TIME": str(args.step_time), "BENCH_STEP_MAX_USERS": str(args.step_max),
               "BENCH_STOP_ON_BREACH": "0" if args.no_stop_on_breach else "1"}
        out.append(Variant(f"step{args.step_users}-max{args.step_max}", scenario, args.step_max, 0,
                           args.spawn_rate, env, {**topo, "users": args.step_max}, args.step_max, "step"))
    elif scenario == "spike":
        peak = int(args.spike_base * args.spike_factor)
        env = {**base, "BENCH_SHAPE": "spike", "BENCH_SPIKE_BASE": str(args.spike_base),
               "BENCH_SPIKE_FACTOR": str(args.spike_factor), "BENCH_SPIKE_AT": str(args.spike_at),
               "BENCH_SPIKE_HOLD": str(args.spike_hold), "BENCH_SPIKE_AFTER": str(args.spike_after)}
        out.append(Variant(f"spike{args.spike_base}x{args.spike_factor:g}", scenario, peak, 0,
                           args.spawn_rate, env, {**topo, "users": peak}, peak, "spike"))
    return out


def plan(args: argparse.Namespace) -> list[tuple[str, list[Variant]]]:
    if args.matrix:
        sessions = []
        for sc in [s.strip() for s in args.matrix_scenarios.split(",") if s.strip()]:
            users = args.matrix_users if sc in ("delivery", "idle", "history") else None
            sessions.append((sc, plan_scenario(args, sc, users)))
        return sessions
    return [(args.scenario, plan_scenario(args, args.scenario))]


# --- docker / compose ---------------------------------------------------------------------------

def compose_cmd(*args: str) -> list[str]:
    return ["docker", "compose", "-p", PROJECT, "-f", "docker-compose.yml",
            "-f", "../benchmark/docker-compose.bench.yml", *args]


def stack_env(limits_enabled: bool, api_workers: int) -> dict[str, str]:
    """Stable per-machine secrets for the bench stack (kept in .state/stack.json, git-ignored)."""
    STATE.mkdir(parents=True, exist_ok=True)
    path = STATE / "stack.json"
    data = json.loads(path.read_text()) if path.exists() else {}
    if not data.get("bypass_token"):
        data["bypass_token"] = secrets.token_urlsafe(32)
        data["secret_key"] = secrets.token_urlsafe(48)
        path.write_text(json.dumps(data))
    return {
        **os.environ,
        "BENCH_BYPASS_TOKEN": data["bypass_token"],
        "BENCH_SECRET_KEY": data["secret_key"],
        "BENCH_RATE_LIMIT_ENABLED": "true" if limits_enabled else "false",
        "BENCH_API_WORKERS": str(api_workers),
    }


def sh(cmd: list[str], *, env: dict[str, str] | None = None, cwd: Path = SRC, check: bool = True,
       capture: bool = False) -> subprocess.CompletedProcess[str]:
    print("+", " ".join(cmd), flush=True)
    return subprocess.run(cmd, cwd=cwd, env=env, check=check, text=True, capture_output=capture)


def wait_for_api(timeout: float = 240.0) -> None:
    deadline = time.time() + timeout
    while time.time() < deadline:
        try:
            urllib.request.urlopen(f"{API_URL}/profile/me", timeout=5)
            return
        except urllib.error.HTTPError as exc:
            if exc.code in (401, 403):
                return
        except OSError:
            pass
        time.sleep(2)
    raise SystemExit(f"bench API did not come up at {API_URL} within {timeout:.0f}s")


def stack_up(args: argparse.Namespace, *, limits_enabled: bool) -> None:
    env = stack_env(limits_enabled, args.api_workers)
    up = ["up", "-d"] if args.no_build else ["up", "-d", "--build"]
    sh(compose_cmd(*up), env=env)
    wait_for_api()
    sh(compose_cmd("exec", "-T", "api", "alembic", "upgrade", "head"), env=env)


def set_limits(args: argparse.Namespace, enabled: bool) -> None:
    """Recreate only the API-image services with RATE_LIMIT_ENABLED switched."""
    env = stack_env(enabled, args.api_workers)
    sh(compose_cmd("up", "-d", "--no-build", "api", "celery-worker", "celery-beat"), env=env)
    wait_for_api()


def stack_down(volumes: bool) -> None:
    env = stack_env(False, 1)
    sh(compose_cmd("down", *(["-v"] if volumes else [])), env=env, check=False)
    if volumes:
        for name in ("accounts.json", "history.json", "topology.json"):
            (STATE / name).unlink(missing_ok=True)


def seed(args: argparse.Namespace, *cmd: str) -> None:
    env = stack_env(False, args.api_workers)
    sh(compose_cmd("exec", "-T", "-e", "PYTHONPATH=/app", "api", "python", "/benchmark/seed/seed.py", *cmd), env=env)


def machine_info() -> dict[str, object]:
    info: dict[str, object] = {"platform": platform.platform(), "python": platform.python_version()}
    try:
        import psutil  # a Locust dependency

        vm = psutil.virtual_memory()
        info.update(cpu_logical=psutil.cpu_count(), cpu_physical=psutil.cpu_count(logical=False),
                    mem_total_gb=round(vm.total / 1e9, 1), mem_available_gb=round(vm.available / 1e9, 1),
                    cpu_percent_now=psutil.cpu_percent(interval=1.0))
    except Exception:
        pass
    res = subprocess.run(["docker", "info", "--format", "{{.NCPU}} {{.MemTotal}}"],
                         capture_output=True, text=True, check=False)
    if res.returncode == 0 and res.stdout.strip():
        ncpu, mem = res.stdout.split()
        info.update(docker_cpus=int(ncpu), docker_mem_gb=round(int(mem) / 1e9, 1))
    git = subprocess.run(["git", "rev-parse", "--short", "HEAD"], cwd=REPO, capture_output=True, text=True, check=False)
    dirty = subprocess.run(["git", "status", "--porcelain"], cwd=REPO, capture_output=True, text=True, check=False)
    info["git_commit"] = git.stdout.strip() + ("-dirty" if dirty.stdout.strip() else "")
    return info


def preflight(sessions: list[tuple[str, list[Variant]]], args: argparse.Namespace) -> dict[str, object]:
    if shutil.which("docker") is None:
        raise SystemExit("docker is not on PATH")
    if subprocess.run(["docker", "info"], capture_output=True, check=False).returncode != 0:
        raise SystemExit("Docker daemon is not running (start Docker Desktop first)")
    info = machine_info()
    peak = max(v.users for _, vs in sessions for v in vs)
    print(f"machine: {json.dumps(info)}")
    if info.get("mem_available_gb", 99) < 4:  # type: ignore[operator]
        print("WARNING: less than 4 GB RAM available; results will be dominated by swapping.")
    if peak > 300 and args.workers == 1:
        print(f"WARNING: {peak} users in one Locust process; the generator may saturate a core "
              "before the server does. Consider --workers 4 (Locust warns when CPU > 90%).")
    return info


# --- one Locust run ------------------------------------------------------------------------------

def locust_env(variant: Variant, run_dir: Path, limits: str) -> dict[str, str]:
    stack = json.loads((STATE / "stack.json").read_text())
    return {
        **os.environ,
        **variant.env,
        "BENCH_HOST": API_URL,
        "BENCH_WS_URL": WS_URL,
        "BENCH_ORIGIN": ORIGIN,
        "BENCH_BYPASS_TOKEN": stack["bypass_token"],
        "BENCH_LIMITS": limits,
        "BENCH_STATE_DIR": str(STATE),
        "BENCH_TOPOLOGY": str(run_dir / "topology.json"),
        "BENCH_RUN_DIR": str(run_dir),
        "PYTHONUNBUFFERED": "1",
    }


def locust_cmds(variant: Variant, run_dir: Path, workers: int) -> list[list[str]]:
    base = [sys.executable, "-m", "locust", "-f", str(BENCH / "locustfile.py"), "--host", API_URL]
    main = [*base, "--headless", "--csv", str(run_dir / "locust"), "--csv-full-history",
            "--html", str(run_dir / "locust_report.html"), "--stop-timeout", "15",
            "--logfile", str(run_dir / "locust.log"), "--loglevel", "INFO", "--only-summary"]
    if variant.shape == "none":
        main += ["-u", str(variant.users), "-r", str(variant.spawn_rate), "-t", f"{variant.duration_s}s"]
    if workers <= 1:
        return [main]
    main += ["--master", "--expect-workers", str(workers)]
    return [main] + [[*base, "--worker", "--logfile", str(run_dir / f"locust-worker{i}.log")] for i in range(workers)]


def run_variant(args: argparse.Namespace, session_dir: Path, variant: Variant, info: dict[str, object]) -> Path:
    run_dir = session_dir / variant.name
    run_dir.mkdir(parents=True, exist_ok=True)
    rel = run_dir.relative_to(BENCH).as_posix()
    if variant.topology:
        t = variant.topology
        seed(args, "topology", "--users", str(t["users"]), "--kind", str(t["kind"]),
             "--group-size", str(t["group_size"]), "--spares", str(t["spares"]),
             "--out", f"/benchmark/{rel}/topology.json")
    seed(args, "snapshot", "--phase", "before", "--out", f"/benchmark/{rel}/server_before.json")

    started = time.time()
    params = {
        "scenario": variant.scenario, "variant": variant.name, "label": args.label,
        "users": variant.users, "duration_s": variant.duration_s, "spawn_rate": variant.spawn_rate,
        "shape": variant.shape, "limits": args.limits, "workers": args.workers,
        "api_workers": args.api_workers, "env": {k: v for k, v in variant.env.items()},
        "topology": variant.topology, "started_at": started,
        "started_at_iso": datetime.fromtimestamp(started).isoformat(timespec="seconds"),
        "machine": info, "slo_p95_ms": args.slo_p95_ms, "slo_error_ratio": args.slo_error,
    }
    (run_dir / "params.json").write_text(json.dumps(params, indent=2))

    stats = subprocess.Popen([sys.executable, str(BENCH / "collect_stats.py"), "--project", PROJECT,
                              "--out", str(run_dir / "docker_stats.csv")])
    env = locust_env(variant, run_dir, args.limits)
    procs = []
    try:
        cmds = locust_cmds(variant, run_dir, args.workers)
        for cmd in cmds[1:]:
            procs.append(subprocess.Popen(cmd, cwd=BENCH, env=env))
        print("+", " ".join(cmds[0]), flush=True)
        master = subprocess.run(cmds[0], cwd=BENCH, env=env, check=False)
        exit_code = master.returncode
    finally:
        for p in procs:
            try:
                p.wait(timeout=30)
            except subprocess.TimeoutExpired:
                p.kill()
        time.sleep(3)  # one more docker stats sample after the load stops
        stats.terminate()
        stats.wait(timeout=10)

    finished = time.time()
    seed(args, "snapshot", "--phase", "after", "--out", f"/benchmark/{rel}/server_after.json")
    logs = sh(compose_cmd("logs", "--no-color", "--since",
                          datetime.fromtimestamp(started).astimezone().isoformat(timespec="seconds"), "api"),
              env=stack_env(args.limits == "on", args.api_workers), check=False, capture=True)
    (run_dir / "api.log").write_text(logs.stdout or "", encoding="utf-8")
    error_lines = [ln for ln in (logs.stdout or "").splitlines() if " ERROR " in ln or "Traceback" in ln]
    params.update(finished_at=finished, wall_seconds=round(finished - started, 1),
                  locust_exit_code=exit_code, api_error_lines=len(error_lines))
    (run_dir / "params.json").write_text(json.dumps(params, indent=2))
    (run_dir / "api_errors.txt").write_text("\n".join(error_lines[-300:]), encoding="utf-8")
    return run_dir


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    if args.down:
        stack_down(args.volumes)
        return 0

    sessions = plan(args)
    total = sum(v.expected_seconds for _, vs in sessions for v in vs)
    print(f"plan ({total / 60:.0f} min of load, plus setup):")
    for sc, vs in sessions:
        for v in vs:
            print(f"  {sc:9s} {v.name:16s} users={v.users:<5d} ~{v.expected_seconds}s accounts={v.accounts_needed}")
    if args.dry_run:
        return 0

    info = preflight(sessions, args)
    stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
    name = "matrix" if args.matrix else args.scenario
    root = RESULTS / f"{stamp}-{name}{('-' + re.sub(r'[^A-Za-z0-9_-]+', '-', args.label)) if args.label else ''}"
    root.mkdir(parents=True, exist_ok=True)
    (root / "session.json").write_text(json.dumps({"argv": sys.argv[1:], "args": vars(args), "machine": info},
                                                   indent=2, default=str))
    try:
        if not args.no_up:
            stack_up(args, limits_enabled=False)  # seeding always runs with limits off
        accounts = max(v.accounts_needed for _, vs in sessions for v in vs)
        seed(args, "accounts", "--count", str(max(accounts, 2)))
        if any(sc == "history" for sc, _ in sessions):
            if args.reseed_history or not (STATE / "history.json").exists():
                seed(args, "history", "--messages", str(args.history_messages), "--chats", str(args.history_chats),
                     "--readers", str(args.history_readers), "--method", args.history_method)
        if args.limits == "on":
            set_limits(args, True)

        for sc, variants in sessions:
            session_dir = root if not args.matrix else root / sc
            for v in variants:
                print(f"=== {sc} / {v.name} ===", flush=True)
                run_variant(args, session_dir, v, info)
    finally:
        if not args.keep_up and not args.no_up:
            stack_down(args.volumes)

    if not args.no_report:
        subprocess.run([sys.executable, str(BENCH / "report" / "build.py"), str(root)], check=False)
        print(f"report: {root / 'report' / 'index.html'}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
