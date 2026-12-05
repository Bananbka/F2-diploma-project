"""Mess&Gags load test entry point. Normally started by `benchmark/run.py`.

Only the user class (and load shape) the scenario needs are exposed at module level, because
Locust runs every `User` subclass and uses any `LoadTestShape` it finds in this namespace.

    BENCH_SCENARIO = delivery | ramp | soak | spike | fanout | payload  -> ChatUser
                     idle                                                -> IdleWsUser
                     history                                             -> HistoryUser
    BENCH_SHAPE    = step (ramp) | spike | none
"""

from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from locust import events  # noqa: E402

from bench.config import BenchConfig  # noqa: E402
from bench.metrics import SampleWriter  # noqa: E402

_cfg = BenchConfig()

if _cfg.scenario == "idle":
    from bench.users import IdleWsUser  # noqa: E402,F401
elif _cfg.scenario == "history":
    from bench.users import HistoryUser  # noqa: E402,F401
else:
    from bench.users import ChatUser  # noqa: E402,F401

if _cfg.shape == "step":
    from bench.shapes import StepLoadShape  # noqa: E402,F401
elif _cfg.shape == "spike":
    from bench.shapes import SpikeShape  # noqa: E402,F401


@events.quitting.add_listener
def _flush_samples(environment, **_kwargs) -> None:
    SampleWriter.get(_cfg.run_dir).flush()
