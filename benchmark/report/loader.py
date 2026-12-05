"""Read a run directory written by run.py into plain Python/numpy structures."""

from __future__ import annotations

import csv
import json
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import numpy as np


def _read_csv(path: Path) -> list[dict[str, str]]:
    if not path.exists():
        return []
    with path.open(newline="", encoding="utf-8") as f:
        return list(csv.DictReader(f))


def _num(v: Any, default: float = float("nan")) -> float:
    try:
        if v in (None, "", "N/A"):
            return default
        return float(v)
    except (TypeError, ValueError):
        return default


@dataclass
class Samples:
    """Raw custom samples (benchmark/bench/metrics.py), column-oriented."""

    ts: np.ndarray
    metric: np.ndarray
    name: np.ndarray
    value_ms: np.ndarray
    ok: np.ndarray
    kind: np.ndarray
    group_size: np.ndarray
    payload_bytes: np.ndarray

    @classmethod
    def empty(cls) -> Samples:
        e = np.array([])
        return cls(e, e.astype(str), e.astype(str), e, e.astype(bool), e.astype(str), e, e)

    def select(self, metric: str | None = None, *, ok: bool | None = True, name: str | None = None) -> Samples:
        mask = np.ones(len(self.ts), dtype=bool)
        if metric is not None:
            mask &= self.metric == metric
        if ok is not None:
            mask &= self.ok == ok
        if name is not None:
            mask &= self.name == name
        return Samples(*(getattr(self, f)[mask] for f in
                         ("ts", "metric", "name", "value_ms", "ok", "kind", "group_size", "payload_bytes")))

    def __len__(self) -> int:
        return len(self.ts)


def load_samples(run_dir: Path) -> Samples:
    rows: list[dict[str, str]] = []
    for p in sorted((run_dir / "samples").glob("samples-*.csv")):
        rows.extend(_read_csv(p))
    if not rows:
        return Samples.empty()
    order = np.argsort([_num(r["ts"]) for r in rows], kind="stable")
    rows = [rows[i] for i in order]
    return Samples(
        ts=np.array([_num(r["ts"]) for r in rows]),
        metric=np.array([r["metric"] for r in rows]),
        name=np.array([r["name"] for r in rows]),
        value_ms=np.array([_num(r["value_ms"]) for r in rows]),
        ok=np.array([r.get("ok", "1") == "1" for r in rows]),
        kind=np.array([r.get("kind", "") for r in rows]),
        group_size=np.array([_num(r.get("group_size"), 0) for r in rows]),
        payload_bytes=np.array([_num(r.get("payload_bytes"), 0) for r in rows]),
    )


@dataclass
class RunData:
    path: Path
    params: dict[str, Any]
    stats: list[dict[str, str]] = field(default_factory=list)
    history: list[dict[str, str]] = field(default_factory=list)
    failures: list[dict[str, str]] = field(default_factory=list)
    exceptions: list[dict[str, str]] = field(default_factory=list)
    docker: list[dict[str, str]] = field(default_factory=list)
    steps: dict[str, Any] | None = None
    server_before: dict[str, Any] | None = None
    server_after: dict[str, Any] | None = None
    samples: Samples = field(default_factory=Samples.empty)

    @property
    def run_id(self) -> str:
        """Short unique label: <session>/<variant>."""
        return f"{self.path.parent.name}/{self.path.name}"

    @property
    def scenario(self) -> str:
        return str(self.params.get("scenario", "?"))

    @property
    def users(self) -> int:
        return int(self.params.get("users") or 0)

    @property
    def label(self) -> str:
        bits = [self.params.get("variant", self.path.name)]
        if self.params.get("label"):
            bits.append(str(self.params["label"]))
        bits.append(f"limits {self.params.get('limits', '?')}")
        return " / ".join(str(b) for b in bits)

    @property
    def started(self) -> float:
        return float(self.params.get("started_at") or 0.0)


def _json(path: Path) -> dict[str, Any] | None:
    if not path.exists():
        return None
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except ValueError:
        return None


def load_run(run_dir: Path) -> RunData:
    run_dir = Path(run_dir)
    return RunData(
        path=run_dir,
        params=_json(run_dir / "params.json") or {},
        stats=_read_csv(run_dir / "locust_stats.csv"),
        history=_read_csv(run_dir / "locust_stats_history.csv"),
        failures=_read_csv(run_dir / "locust_failures.csv"),
        exceptions=_read_csv(run_dir / "locust_exceptions.csv"),
        docker=_read_csv(run_dir / "docker_stats.csv"),
        steps=_json(run_dir / "steps.json"),
        server_before=_json(run_dir / "server_before.json"),
        server_after=_json(run_dir / "server_after.json"),
        samples=load_samples(run_dir),
    )


def find_runs(paths: list[Path]) -> list[Path]:
    """Expand session/matrix directories into run directories (those holding params.json)."""
    found: list[Path] = []
    for p in paths:
        p = Path(p)
        if (p / "params.json").exists():
            found.append(p)
            continue
        found.extend(sorted(
            q.parent for q in p.glob("**/params.json") if "report" not in q.relative_to(p).parts
        ))
    seen: set[Path] = set()
    unique = []
    for f in found:
        r = f.resolve()
        if r not in seen:
            seen.add(r)
            unique.append(f)
    return unique


__all__ = ["RunData", "Samples", "find_runs", "load_run", "load_samples"]
