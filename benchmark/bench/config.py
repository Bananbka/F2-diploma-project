"""Benchmark parameters, read from BENCH_* environment variables.

`run.py` sets these for every Locust process it starts, and writes the same values into the run's
params.json, so a report always knows exactly what produced it. Running `locust -f
benchmark/locustfile.py` by hand works too; the defaults target the isolated bench stack.
"""

from __future__ import annotations

import os
from dataclasses import asdict, dataclass, field
from pathlib import Path

BENCH_ROOT = Path(__file__).resolve().parents[1]


def _env(name: str, default: str) -> str:
    return os.environ.get(name, default)


def _int(name: str, default: int) -> int:
    return int(_env(name, str(default)))


def _float(name: str, default: float) -> float:
    return float(_env(name, str(default)))


def _bool(name: str, default: bool) -> bool:
    return _env(name, "1" if default else "0").strip().lower() in ("1", "true", "yes", "on")


SCENARIOS = ("delivery", "ramp", "idle", "fanout", "payload", "history", "soak", "spike")


@dataclass(frozen=True)
class BenchConfig:
    scenario: str = field(default_factory=lambda: _env("BENCH_SCENARIO", "delivery"))
    host: str = field(default_factory=lambda: _env("BENCH_HOST", "http://localhost:8100"))
    ws_url: str = field(default_factory=lambda: _env("BENCH_WS_URL", "ws://localhost:8100/ws"))
    # Must be in the bench api's ALLOWED_ORIGINS: the socket refuses a missing or foreign Origin.
    origin: str = field(default_factory=lambda: _env("BENCH_ORIGIN", "http://localhost:4300"))
    bypass_token: str = field(default_factory=lambda: _env("BENCH_BYPASS_TOKEN", ""))
    # "on": the server enforces its limits; the bypass header goes on /auth/* only (IP-keyed
    # limits would otherwise refuse hundreds of logins from one address), so per-user message
    # limits stay in force and show up as 429s. "off": the server runs RATE_LIMIT_ENABLED=false.
    limits: str = field(default_factory=lambda: _env("BENCH_LIMITS", "off"))
    state_dir: Path = field(default_factory=lambda: Path(_env("BENCH_STATE_DIR", str(BENCH_ROOT / ".state"))))
    topology: Path = field(default_factory=lambda: Path(_env("BENCH_TOPOLOGY", str(BENCH_ROOT / ".state" / "topology.json"))))
    run_dir: Path | None = field(default_factory=lambda: Path(p) if (p := os.environ.get("BENCH_RUN_DIR")) else None)
    workers: int = field(default_factory=lambda: _int("BENCH_WORKERS", 1))

    # Traffic
    send_interval: float = field(default_factory=lambda: _float("BENCH_SEND_INTERVAL", 5.0))
    text_size: int = field(default_factory=lambda: _int("BENCH_TEXT_SIZE", 100))
    attach_size: int = field(default_factory=lambda: _int("BENCH_ATTACH_SIZE", 0))
    delivery_timeout: float = field(default_factory=lambda: _float("BENCH_DELIVERY_TIMEOUT", 10.0))
    verify_roster: bool = field(default_factory=lambda: _bool("BENCH_VERIFY_ROSTER", True))
    ws_ping: float = field(default_factory=lambda: _float("BENCH_WS_PING", 25.0))
    token_refresh: float = field(default_factory=lambda: _float("BENCH_TOKEN_REFRESH", 20 * 60.0))

    # Scenario-specific
    storm_every: float = field(default_factory=lambda: _float("BENCH_STORM_EVERY", 0.0))
    rotate_every: float = field(default_factory=lambda: _float("BENCH_ROTATE_EVERY", 0.0))
    history_deep_pages: int = field(default_factory=lambda: _int("BENCH_HISTORY_DEEP_PAGES", 5))
    history_wait_min: float = field(default_factory=lambda: _float("BENCH_HISTORY_WAIT_MIN", 0.5))
    history_wait_max: float = field(default_factory=lambda: _float("BENCH_HISTORY_WAIT_MAX", 2.0))

    # Load shapes
    shape: str = field(default_factory=lambda: _env("BENCH_SHAPE", "none"))
    step_users: int = field(default_factory=lambda: _int("BENCH_STEP_USERS", 50))
    step_time: float = field(default_factory=lambda: _float("BENCH_STEP_TIME", 60.0))
    step_max_users: int = field(default_factory=lambda: _int("BENCH_STEP_MAX_USERS", 1000))
    spawn_rate: float = field(default_factory=lambda: _float("BENCH_SPAWN_RATE", 20.0))
    stop_on_breach: bool = field(default_factory=lambda: _bool("BENCH_STOP_ON_BREACH", True))
    spike_base: int = field(default_factory=lambda: _int("BENCH_SPIKE_BASE", 50))
    spike_factor: float = field(default_factory=lambda: _float("BENCH_SPIKE_FACTOR", 10.0))
    spike_at: float = field(default_factory=lambda: _float("BENCH_SPIKE_AT", 60.0))
    spike_hold: float = field(default_factory=lambda: _float("BENCH_SPIKE_HOLD", 60.0))
    spike_after: float = field(default_factory=lambda: _float("BENCH_SPIKE_AFTER", 60.0))

    # SLO (backlog section 48: p95 delivery < 200 ms, errors < 1 %)
    slo_p95_ms: float = field(default_factory=lambda: _float("BENCH_SLO_P95_MS", 200.0))
    slo_error_ratio: float = field(default_factory=lambda: _float("BENCH_SLO_ERROR", 0.01))

    def as_dict(self) -> dict[str, object]:
        d = asdict(self)
        d["bypass_token"] = "<set>" if self.bypass_token else ""
        return {k: (str(v) if isinstance(v, Path) else v) for k, v in d.items()}


def size_label(n: int) -> str:
    """100 -> '100B', 4096 -> '4KB', 5242880 -> '5MB'."""
    if n >= 1024 * 1024 and n % (1024 * 1024) == 0:
        return f"{n // (1024 * 1024)}MB"
    if n >= 1024 and n % 1024 == 0:
        return f"{n // 1024}KB"
    return f"{n}B"


def parse_size(text: str) -> int:
    """'100', '100B', '4KB', '64k', '5MB', '50m' -> bytes."""
    t = text.strip().upper().rstrip("B")
    mult = 1
    if t.endswith("K"):
        mult, t = 1024, t[:-1]
    elif t.endswith("M"):
        mult, t = 1024 * 1024, t[:-1]
    return int(float(t) * mult)
