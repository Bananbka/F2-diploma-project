"""Synthetic Locust users for building report fixtures. NO network, NO server.

Used only by tests/make_fixtures.py: it lets real Locust write its real CSV/HTML formats (so the
report generator is tested against the exact files a benchmark run produces) while the "requests"
are fabricated with known latency distributions that grow with the user count.
"""

from __future__ import annotations

import os
import random
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from locust import LoadTestShape, User, constant, events, task  # noqa: E402

from bench.metrics import SampleWriter  # noqa: E402

KIND = os.environ.get("FIXTURE_KIND", "delivery")
LABEL = os.environ.get("FIXTURE_LABEL", "private")
GROUP = int(os.environ.get("FIXTURE_GROUP", "2"))
PAYLOAD = int(os.environ.get("FIXTURE_PAYLOAD", "100"))
ATTACH = int(os.environ.get("FIXTURE_ATTACH", "0"))
SLOWDOWN = float(os.environ.get("FIXTURE_SLOWDOWN", "1.0"))
RUN_DIR = Path(os.environ["BENCH_RUN_DIR"])
SAMPLES = SampleWriter.get(RUN_DIR)
random.seed(int(os.environ.get("FIXTURE_SEED", "7")))


def fire(env, rtype, name, ms, exc=None, length=0):
    env.events.request.fire(request_type=rtype, name=name, response_time=ms, response_length=length,
                            exception=exc, context={})


class FixtureUser(User):
    wait_time = constant(0.25)

    def load(self) -> float:
        users = max(1, self.environment.runner.user_count)
        return SLOWDOWN * (1.0 + (users / 10.0) ** 2)

    def on_start(self) -> None:
        if KIND == "idle":
            ms = random.lognormvariate(3.0, 0.4)
            fire(self.environment, "WSCONN", "ws connect", ms)
            SAMPLES.add("ws_connect", "ws connect", ms)

    @task
    def act(self) -> None:
        env, f = self.environment, self.load()
        if KIND == "idle":
            if random.random() < 0.02:
                ms = random.lognormvariate(3.5, 0.5)
                fire(env, "WSCONN", "ws reconnect", ms)
                SAMPLES.add("ws_connect", "ws reconnect", ms)
            return
        if KIND == "history":
            for name, base in (("history: newest page (50)", 12), ("history: page before_id (100)", 25),
                               ("history: around (50)", 18), ("chats: list first page (20)", 40)):
                fire(env, "GET", name, random.lognormvariate(0, 0.3) * base * f, length=20000)
            return
        if ATTACH:
            up = ATTACH / 40e6 * 1000 * random.lognormvariate(0, 0.2) + 20
            fire(env, "POST", f"POST /files/upload [{LABEL.split()[-1]}]", up)
        send = random.lognormvariate(0, 0.3) * 12 * f
        failed = random.random() < 0.002 * f
        fire(env, "POST", f"POST /messages [{LABEL}]", send, RuntimeError("429 RATE_LIMITED") if failed else None)
        if failed:
            return
        SAMPLES.add("send", f"deliver [{LABEL}]", send, kind="group" if GROUP > 2 else "private",
                    group_size=GROUP, payload_bytes=ATTACH or PAYLOAD)
        for _ in range(GROUP - 1):
            if random.random() < 0.001 * f:
                fire(env, "WS", f"deliver [{LABEL}]", 10000.0, TimeoutError("no WS delivery within 10s"))
                SAMPLES.add("deliver", f"deliver [{LABEL}]", 10000.0, ok=False, extra="timeout")
                continue
            ms = random.lognormvariate(0, 0.45) * (18 + GROUP * 0.6 + PAYLOAD / 4000) * f
            fire(env, "WS", f"deliver [{LABEL}]", ms)
            SAMPLES.add("deliver", f"deliver [{LABEL}]", ms, kind="group" if GROUP > 2 else "private",
                        group_size=GROUP, payload_bytes=ATTACH or PAYLOAD)
            if ATTACH:
                e2e = up + ms + ATTACH / 60e6 * 1000 * random.lognormvariate(0, 0.2)
                fire(env, "GET", f"GET /files/attachments [{LABEL.split()[-1]}]", ATTACH / 60e6 * 1000)
                fire(env, "WS", f"attachment e2e [{LABEL.split()[-1]}]", e2e)
                SAMPLES.add("attachment_e2e", f"attachment e2e [{LABEL.split()[-1]}]", e2e, payload_bytes=ATTACH)
        if KIND == "fanout" and random.random() < 0.05:
            rk = random.lognormvariate(0, 0.3) * (30 + GROUP * 1.5)
            fire(env, "WS", f"rekey [{LABEL}]", rk)
            SAMPLES.add("rekey", f"rekey [{LABEL}]", rk, group_size=GROUP)
            if random.random() < 0.3:
                allr = rk * (1.5 + GROUP / 40)
                fire(env, "WS", f"rotation all-ready [{LABEL}]", allr)
                SAMPLES.add("rotation_all_ready", f"rotation all-ready [{LABEL}]", allr, group_size=GROUP)


if os.environ.get("FIXTURE_SHAPE") == "step":
    class FixtureSteps(LoadTestShape):
        plan = [(5, 5), (10, 10), (15, 15), (20, 20)]

        def tick(self):
            t = self.get_run_time()
            for end, users in self.plan:
                if t < end:
                    return users, 50
            return None


@events.quitting.add_listener
def _flush(environment, **_kw):
    SAMPLES.flush()
