"""Custom metrics: Locust events for things that are not HTTP requests, plus raw samples.

Locust only knows request/response pairs. A messenger's headline number is different: the time
from a sender's POST to the moment each recipient's socket has the event. That is reported as a
synthetic request (`request_type="WS"`, name `deliver ...`) so it shows up in Locust's own stats,
CSVs and HTML report next to the HTTP endpoints, and every individual sample is also appended to
`samples/samples-<pid>.csv` in the run directory so the report can draw exact histograms/CDFs and
group the numbers by group size or payload size (Locust's CSV only keeps percentiles).
"""

from __future__ import annotations

import csv
import os
import threading
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import gevent

SAMPLE_FIELDS = ("ts", "metric", "name", "value_ms", "ok", "kind", "group_size", "payload_bytes", "extra")


def fire(
    environment: Any,
    name: str,
    response_time_ms: float,
    *,
    request_type: str = "WS",
    exception: BaseException | None = None,
    length: int = 0,
) -> None:
    environment.events.request.fire(
        request_type=request_type,
        name=name,
        response_time=response_time_ms,
        response_length=length,
        exception=exception,
        context={},
    )


class SampleWriter:
    """Append-only CSV of raw samples, one file per process, flushed in the background."""

    _instance: SampleWriter | None = None

    def __init__(self, run_dir: Path | None) -> None:
        self._rows: list[tuple[Any, ...]] = []
        self._lock = threading.Lock()
        self._path: Path | None = None
        if run_dir is not None:
            d = run_dir / "samples"
            d.mkdir(parents=True, exist_ok=True)
            self._path = d / f"samples-{os.getpid()}.csv"
            with self._path.open("w", newline="") as f:
                csv.writer(f).writerow(SAMPLE_FIELDS)
            gevent.spawn(self._flusher)

    @classmethod
    def get(cls, run_dir: Path | None) -> SampleWriter:
        if cls._instance is None:
            cls._instance = cls(run_dir)
        return cls._instance

    def add(
        self,
        metric: str,
        name: str,
        value_ms: float,
        *,
        ok: bool = True,
        kind: str = "",
        group_size: int = 0,
        payload_bytes: int = 0,
        extra: str = "",
    ) -> None:
        if self._path is None:
            return
        with self._lock:
            self._rows.append(
                (f"{time.time():.3f}", metric, name, f"{value_ms:.3f}", int(ok), kind, group_size, payload_bytes, extra)
            )

    def flush(self) -> None:
        if self._path is None:
            return
        with self._lock:
            rows, self._rows = self._rows, []
        if rows:
            with self._path.open("a", newline="") as f:
                csv.writer(f).writerows(rows)

    def _flusher(self) -> None:
        while True:
            gevent.sleep(2.0)
            self.flush()


@dataclass
class _Pending:
    sent_at: float
    name: str
    waiting: set[str]


@dataclass
class DeliveryTracker:
    """Process-local bookkeeping that turns a missing WS event into a reported failure.

    Fan-out is fire-and-forget Redis pub/sub (no ack, no queue), so a lost event is otherwise
    invisible. A sender registers each message with the recipients that are connected *in this
    process*; recipients check in on receipt; anything still waiting after `timeout` seconds is
    fired as a failed `deliver` sample. Recipients in other worker processes are not tracked (their
    successful deliveries are still measured), which is why loss detection is exact only with one
    Locust process.
    """

    timeout: float
    pending: dict[tuple[str, str, int], _Pending] = field(default_factory=dict)
    online: set[str] = field(default_factory=set)
    _janitor: Any = None

    def register(self, key: tuple[str, str, int], name: str, recipients: set[str], sent_at: float) -> None:
        local = recipients & self.online
        if local:
            self.pending[key] = _Pending(sent_at=sent_at, name=name, waiting=local)

    def ack(self, key: tuple[str, str, int], user_id: str) -> None:
        p = self.pending.get(key)
        if p is not None:
            p.waiting.discard(user_id)
            if not p.waiting:
                del self.pending[key]

    def start(self, environment: Any, samples: SampleWriter) -> None:
        if self._janitor is None:
            self._janitor = gevent.spawn(self._sweep, environment, samples)

    def _sweep(self, environment: Any, samples: SampleWriter) -> None:
        while True:
            gevent.sleep(1.0)
            now = time.time()
            for key, p in list(self.pending.items()):
                if now - p.sent_at > self.timeout:
                    for _ in p.waiting:
                        fire(environment, p.name, self.timeout * 1000.0,
                             exception=TimeoutError(f"no WS delivery within {self.timeout:.0f}s"))
                        samples.add("deliver", p.name, self.timeout * 1000.0, ok=False, extra="timeout")
                    self.pending.pop(key, None)


@dataclass
class RotationTracker:
    """Measures 'time until every member can send again' after a membership change.

    The owner records when it issued add/remove-participants; each member reports when it has
    re-published its sender chain for the new epoch. When the last *local* member is ready, one
    `rotation all-ready` sample is fired. Exact only when the whole group lives in one process.
    """

    started: dict[str, tuple[float, int, set[str], str]] = field(default_factory=dict)

    def begin(self, chat_id: str, members: set[str], name: str) -> None:
        self.started[chat_id] = (time.time(), -1, set(members), name)

    def epoch_seen(self, chat_id: str, epoch: int) -> None:
        entry = self.started.get(chat_id)
        if entry and entry[1] == -1:
            self.started[chat_id] = (entry[0], epoch, entry[2], entry[3])

    def member_ready(self, chat_id: str, epoch: int, user_id: str) -> tuple[str, float] | None:
        entry = self.started.get(chat_id)
        if entry is None or entry[1] not in (-1, epoch):
            return None
        t0, _, waiting, name = entry
        waiting.discard(user_id)
        if waiting:
            return None
        del self.started[chat_id]
        return name, (time.time() - t0) * 1000.0
