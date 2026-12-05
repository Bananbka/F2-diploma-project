"""Load shapes: a stepped ramp that stops at the SLO, and a x10 spike.

Locust uses a `LoadTestShape` automatically when one is defined in the locustfile, so
`locustfile.py` only exposes the shape the scenario asks for.
"""

from __future__ import annotations

import json
import time
from typing import Any

from locust import LoadTestShape

from bench.config import BenchConfig

CFG = BenchConfig()


def _deliver_p95(stats: Any) -> float | None:
    """Worst current (~10 s window) p95 among the steady-state `deliver [...]` entries."""
    worst = None
    for (name, method), entry in stats.entries.items():
        if method != "WS" or not name.startswith("deliver [") or "(" in name:
            continue
        try:
            p95 = entry.get_current_response_time_percentile(0.95)
        except ValueError:
            return None
        if p95 is not None:
            worst = p95 if worst is None else max(worst, p95)
    return worst


def step_plan(step_users: int, step_time: float, max_users: int) -> list[tuple[float, int]]:
    """[(end_time_s, users), ...] for a staircase step_users, 2*step_users, ... max_users."""
    plan = []
    users, t = step_users, 0.0
    while users <= max_users:
        t += step_time
        plan.append((t, users))
        users += step_users
    return plan


class StepLoadShape(LoadTestShape):
    """Adds `BENCH_STEP_USERS` every `BENCH_STEP_TIME` s and records each step's numbers.

    At the end of every step it reads the live stats (deliver p95 over the last ~10 s, and the
    error ratio of requests made during the step). If the SLO is broken (p95 >= BENCH_SLO_P95_MS
    or errors >= BENCH_SLO_ERROR) and BENCH_STOP_ON_BREACH is set, the test stops after that step.
    `steps.json` in the run directory is what the report uses to mark the breaking point.
    """

    def __init__(self) -> None:
        super().__init__()
        self.plan = step_plan(CFG.step_users, CFG.step_time, CFG.step_max_users)
        self.steps: list[dict[str, Any]] = []
        self._step = 0
        self._step_requests = 0
        self._step_failures = 0
        self._breached = False

    def _close_step(self, users: int) -> None:
        stats = self.runner.stats
        total = stats.total
        reqs = total.num_requests - self._step_requests
        fails = total.num_failures - self._step_failures
        self._step_requests, self._step_failures = total.num_requests, total.num_failures
        p95 = _deliver_p95(stats)
        error_ratio = (fails / reqs) if reqs else 0.0
        breach = (p95 is not None and p95 >= CFG.slo_p95_ms) or error_ratio >= CFG.slo_error_ratio
        self.steps.append({
            "ts": time.time(), "users": users, "requests": reqs, "failures": fails,
            "error_ratio": error_ratio, "deliver_p95_ms": p95, "breach": breach,
        })
        self._breached = self._breached or breach
        if CFG.run_dir is not None:
            CFG.run_dir.mkdir(parents=True, exist_ok=True)
            (CFG.run_dir / "steps.json").write_text(json.dumps({
                "slo_p95_ms": CFG.slo_p95_ms, "slo_error_ratio": CFG.slo_error_ratio, "steps": self.steps,
            }, indent=2))

    def tick(self) -> tuple[int, float] | None:
        run_time = self.get_run_time()
        while self._step < len(self.plan) and run_time >= self.plan[self._step][0]:
            self._close_step(self.plan[self._step][1])
            self._step += 1
            if self._breached and CFG.stop_on_breach:
                return None
        if self._step >= len(self.plan):
            return None
        return self.plan[self._step][1], CFG.spawn_rate


class SpikeShape(LoadTestShape):
    """base users -> base*factor (spawned as fast as allowed) -> back to base."""

    def tick(self) -> tuple[int, float] | None:
        t = self.get_run_time()
        base = CFG.spike_base
        peak = int(base * CFG.spike_factor)
        if t < CFG.spike_at:
            return base, CFG.spawn_rate
        if t < CFG.spike_at + CFG.spike_hold:
            return peak, max(CFG.spawn_rate, peak / 5.0)
        if t < CFG.spike_at + CFG.spike_hold + CFG.spike_after:
            return base, max(CFG.spawn_rate, peak / 5.0)
        return None
