"""Pure computations over loaded runs. No plotting, no I/O: unit-tested on fixtures."""

from __future__ import annotations

import math
from dataclasses import dataclass
from typing import Any

import numpy as np

from loader import RunData, Samples

WS_TYPES = {"WS", "WSCONN"}


def pct(values: np.ndarray | list[float], q: float) -> float:
    arr = np.asarray(values, dtype=float)
    arr = arr[~np.isnan(arr)]
    if arr.size == 0:
        return float("nan")
    return float(np.percentile(arr, q))


def latency_summary(values: np.ndarray | list[float]) -> dict[str, float]:
    arr = np.asarray(values, dtype=float)
    arr = arr[~np.isnan(arr)]
    if arr.size == 0:
        return {"count": 0, "p50": math.nan, "p95": math.nan, "p99": math.nan, "mean": math.nan, "max": math.nan}
    return {
        "count": int(arr.size),
        "p50": float(np.percentile(arr, 50)),
        "p95": float(np.percentile(arr, 95)),
        "p99": float(np.percentile(arr, 99)),
        "mean": float(arr.mean()),
        "max": float(arr.max()),
    }


def _f(v: Any) -> float:
    try:
        return float(v)
    except (TypeError, ValueError):
        return math.nan


# --- Locust stats -------------------------------------------------------------------------------

def endpoint_rows(run: RunData) -> list[dict[str, Any]]:
    rows = []
    for r in run.stats:
        if r.get("Name") == "Aggregated":
            continue
        n = _f(r.get("Request Count"))
        fails = _f(r.get("Failure Count"))
        rows.append({
            "type": r.get("Type", ""),
            "name": r.get("Name", ""),
            "count": int(n) if not math.isnan(n) else 0,
            "failures": int(fails) if not math.isnan(fails) else 0,
            "fail_pct": (fails / n * 100.0) if n else 0.0,
            "p50": _f(r.get("50%")),
            "p95": _f(r.get("95%")),
            "p99": _f(r.get("99%")),
            "avg": _f(r.get("Average Response Time")),
            "max": _f(r.get("Max Response Time")),
            "rps": _f(r.get("Requests/s")),
        })
    rows.sort(key=lambda r: (r["type"] in WS_TYPES, r["name"]))
    return rows


def error_ratios(run: RunData) -> dict[str, float]:
    """Overall (everything Locust saw, incl. delivery timeouts) and HTTP-only failure ratios."""
    total = fails = http_total = http_fails = 0.0
    for r in run.stats:
        if r.get("Name") == "Aggregated":
            continue
        n, f = _f(r.get("Request Count")) or 0.0, _f(r.get("Failure Count")) or 0.0
        n = 0.0 if math.isnan(n) else n
        f = 0.0 if math.isnan(f) else f
        total += n
        fails += f
        if r.get("Type") not in WS_TYPES:
            http_total += n
            http_fails += f
    return {
        "overall": fails / total if total else 0.0,
        "http": http_fails / http_total if http_total else 0.0,
        "requests": total,
        "failures": fails,
    }


def run_seconds(run: RunData) -> float:
    ts = [_f(r.get("Timestamp")) for r in run.history if r.get("Name") == "Aggregated"]
    ts = [t for t in ts if not math.isnan(t)]
    if len(ts) >= 2:
        return max(1.0, ts[-1] - ts[0])
    return float(run.params.get("duration_s") or run.params.get("wall_seconds") or 1.0)


def t0(run: RunData) -> float:
    ts = [_f(r.get("Timestamp")) for r in run.history if r.get("Name") == "Aggregated"]
    ts = [t for t in ts if not math.isnan(t)]
    candidates = [t for t in (ts[0] if ts else math.nan, run.started) if t and not math.isnan(t)]
    if len(run.samples):
        candidates.append(float(run.samples.ts.min()))
    return min(candidates) if candidates else 0.0


def history_series(run: RunData, name: str = "Aggregated") -> dict[str, np.ndarray]:
    rows = [r for r in run.history if r.get("Name") == name]
    base = t0(run)
    return {
        "t": np.array([_f(r.get("Timestamp")) - base for r in rows]),
        "users": np.array([_f(r.get("User Count")) for r in rows]),
        "rps": np.array([_f(r.get("Requests/s")) for r in rows]),
        "fps": np.array([_f(r.get("Failures/s")) for r in rows]),
        "p50": np.array([_f(r.get("50%")) for r in rows]),
        "p95": np.array([_f(r.get("95%")) for r in rows]),
        "p99": np.array([_f(r.get("99%")) for r in rows]),
    }


def users_at(run: RunData, abs_ts: np.ndarray) -> np.ndarray:
    """Locust user count at absolute timestamps (step interpolation over stats history)."""
    rows = [r for r in run.history if r.get("Name") == "Aggregated"]
    if not rows:
        return np.full(len(abs_ts), float(run.users))
    hts = np.array([_f(r.get("Timestamp")) for r in rows])
    hus = np.array([_f(r.get("User Count")) for r in rows])
    idx = np.clip(np.searchsorted(hts, abs_ts, side="right") - 1, 0, len(hts) - 1)
    return hus[idx]


# --- custom samples -----------------------------------------------------------------------------

def deliver_samples(run: RunData) -> Samples:
    return run.samples.select("deliver", ok=True)


def deliver_summary(run: RunData) -> dict[str, float]:
    s = latency_summary(deliver_samples(run).value_ms)
    s["timeouts"] = int(len(run.samples.select("deliver", ok=False)))
    sent = run.samples.select("send", ok=True)
    s["sent"] = int(len(sent))
    s["msg_per_s"] = len(sent) / run_seconds(run) if len(sent) else math.nan
    s["deliveries_per_s"] = s["count"] / run_seconds(run) if s["count"] else math.nan
    expected = float(np.sum(np.maximum(sent.group_size - 1, 0))) if len(sent) else 0.0
    s["delivery_ratio"] = (s["count"] + len(run.samples.select("deliver_first", ok=True))) / expected if expected else math.nan
    return s


def time_buckets(samples: Samples, base: float, bucket_s: float = 5.0) -> dict[str, np.ndarray]:
    if len(samples) == 0:
        e = np.array([])
        return {"t": e, "p50": e, "p95": e, "p99": e, "count": e}
    rel = samples.ts - base
    edges = np.arange(0.0, rel.max() + bucket_s, bucket_s)
    idx = np.digitize(rel, edges) - 1
    t, p50, p95, p99, cnt = [], [], [], [], []
    for i in range(len(edges)):
        vals = samples.value_ms[idx == i]
        if vals.size == 0:
            continue
        t.append(edges[i] + bucket_s / 2)
        p50.append(np.percentile(vals, 50))
        p95.append(np.percentile(vals, 95))
        p99.append(np.percentile(vals, 99))
        cnt.append(vals.size)
    return {k: np.array(v) for k, v in (("t", t), ("p50", p50), ("p95", p95), ("p99", p99), ("count", cnt))}


def rate_buckets(samples: Samples, base: float, bucket_s: float = 5.0) -> tuple[np.ndarray, np.ndarray]:
    if len(samples) == 0:
        return np.array([]), np.array([])
    rel = samples.ts - base
    edges = np.arange(0.0, rel.max() + bucket_s, bucket_s)
    counts, _ = np.histogram(rel, bins=np.append(edges, edges[-1] + bucket_s))
    t, rate = edges + bucket_s / 2, counts / bucket_s
    if t.size > 1:
        # The last bucket is cut off by the end of the run and would read as a fake drop.
        t, rate = t[:-1], rate[:-1]
    return t, rate


def by_field(samples: Samples, field: str) -> dict[float, dict[str, float]]:
    vals = getattr(samples, field)
    return {float(k): latency_summary(samples.value_ms[vals == k]) for k in sorted(set(vals.tolist()))}


def by_name(samples: Samples) -> dict[str, dict[str, float]]:
    return {str(k): latency_summary(samples.value_ms[samples.name == k]) for k in sorted(set(samples.name.tolist()))}


# --- steps / SLO --------------------------------------------------------------------------------

@dataclass
class Step:
    users: int
    seconds: float
    msg_per_s: float
    deliver_p50: float
    deliver_p95: float
    deliver_p99: float
    error_ratio: float
    breach: bool


def steps(run: RunData, slo_p95: float, slo_err: float) -> list[Step]:
    """Per user-count plateau: throughput, delivery percentiles, error ratio.

    Derived from raw data (stats history + samples), so it works for any run with changing user
    counts, not only ones driven by the step shape.
    """
    rows = [r for r in run.history if r.get("Name") == "Aggregated"]
    if not rows:
        return []
    hus = np.array([_f(r.get("User Count")) for r in rows])
    rps = np.nan_to_num(np.array([_f(r.get("Requests/s")) for r in rows]))
    fps = np.nan_to_num(np.array([_f(r.get("Failures/s")) for r in rows]))
    deliver = deliver_samples(run)
    sent = run.samples.select("send", ok=True)
    du = users_at(run, deliver.ts) if len(deliver) else np.array([])
    su = users_at(run, sent.ts) if len(sent) else np.array([])
    out = []
    for u in sorted(set(int(x) for x in hus if not math.isnan(x) and x > 0)):
        mask = hus == u
        seconds = float(mask.sum())  # history rows are written once per second
        if seconds < 3:
            continue  # a transient count while spawning, not a plateau
        req, fail = rps[mask].sum(), fps[mask].sum()
        vals = deliver.value_ms[du == u] if len(du) else np.array([])
        err = float(fail / req) if req else 0.0
        p95 = pct(vals, 95)
        out.append(Step(
            users=u, seconds=seconds,
            msg_per_s=float((su == u).sum() / seconds) if len(su) else math.nan,
            deliver_p50=pct(vals, 50), deliver_p95=p95, deliver_p99=pct(vals, 99),
            error_ratio=err,
            breach=(not math.isnan(p95) and p95 >= slo_p95) or err >= slo_err,
        ))
    return out


def breaking_point(step_list: list[Step]) -> Step | None:
    return next((s for s in step_list if s.breach), None)


def slo(run: RunData) -> tuple[float, float]:
    return float(run.params.get("slo_p95_ms", 200.0)), float(run.params.get("slo_error_ratio", 0.01))


# --- docker stats -------------------------------------------------------------------------------

def docker_series(run: RunData) -> dict[str, dict[str, np.ndarray]]:
    base = t0(run)
    out: dict[str, dict[str, list[float]]] = {}
    for r in run.docker:
        svc = r.get("service") or r.get("container", "?")
        d = out.setdefault(svc, {"t": [], "cpu": [], "mem_mb": []})
        d["t"].append(_f(r.get("ts")) - base)
        d["cpu"].append(_f(r.get("cpu_pct")))
        d["mem_mb"].append(_f(r.get("mem_bytes")) / 1e6)
    return {k: {kk: np.array(vv) for kk, vv in v.items()} for k, v in sorted(out.items())}


def docker_summary(run: RunData) -> list[dict[str, Any]]:
    rows = []
    for svc, d in docker_series(run).items():
        if d["t"].size == 0:
            continue
        rows.append({
            "service": svc,
            "cpu_avg": float(np.nanmean(d["cpu"])), "cpu_max": float(np.nanmax(d["cpu"])),
            "mem_avg_mb": float(np.nanmean(d["mem_mb"])), "mem_max_mb": float(np.nanmax(d["mem_mb"])),
            "mem_growth_mb": float(d["mem_mb"][-1] - d["mem_mb"][0]),
        })
    return rows


def ws_memory(run: RunData, service: str = "api") -> dict[str, Any]:
    """API memory against open sockets (= users in the idle scenario), with a linear fit."""
    d = docker_series(run).get(service)
    if d is None or d["t"].size < 2:
        return {"users": np.array([]), "mem_mb": np.array([]), "kb_per_conn": math.nan, "base_mb": math.nan}
    users = users_at(run, d["t"] + t0(run))
    mask = ~np.isnan(d["mem_mb"]) & ~np.isnan(users)
    x, y = users[mask], d["mem_mb"][mask]
    slope = base = math.nan
    if len(set(x.tolist())) >= 2:
        slope, base = np.polyfit(x, y, 1)
    return {"users": x, "mem_mb": y, "kb_per_conn": slope * 1000.0 if not math.isnan(slope) else math.nan,
            "base_mb": base}


# --- summary ------------------------------------------------------------------------------------

def summary_row(run: RunData) -> dict[str, Any]:
    d = deliver_summary(run)
    e = error_ratios(run)
    slo_p95, slo_err = slo(run)
    api = next((r for r in docker_summary(run) if r["service"] == "api"), {})
    if d["count"]:
        passed = d["p95"] < slo_p95 and e["overall"] < slo_err
    else:
        passed = e["overall"] < slo_err
    return {
        "run": run.run_id,
        "scenario": run.scenario,
        "variant": run.params.get("variant", run.path.name),
        "label": run.params.get("label", ""),
        "limits": run.params.get("limits", "?"),
        "users": run.users,
        "seconds": round(run_seconds(run)),
        "msg_per_s": d["msg_per_s"],
        "deliveries": d["count"],
        "deliver_p50": d["p50"],
        "deliver_p95": d["p95"],
        "deliver_p99": d["p99"],
        "timeouts": d["timeouts"],
        "error_pct": e["overall"] * 100.0,
        "http_error_pct": e["http"] * 100.0,
        "api_cpu_avg": api.get("cpu_avg", math.nan),
        "api_mem_max_mb": api.get("mem_max_mb", math.nan),
        "api_error_lines": run.params.get("api_error_lines", ""),
        "slo_pass": passed,
    }


def server_deltas(run: RunData) -> dict[str, Any]:
    b, a = run.server_before or {}, run.server_after or {}
    out: dict[str, Any] = {}
    for k in ("insert", "query", "update", "delete", "getmore", "command"):
        if k in a.get("mongo_opcounters", {}) and k in b.get("mongo_opcounters", {}):
            out[f"mongo {k}"] = a["mongo_opcounters"][k] - b["mongo_opcounters"][k]
    for k in ("xact_commit", "blks_read", "blks_hit", "tup_returned", "tup_fetched", "tup_inserted"):
        if k in a.get("pg_database", {}) and k in b.get("pg_database", {}):
            out[f"pg {k}"] = a["pg_database"][k] - b["pg_database"][k]
    for name in ("redis", "redis_events"):
        if name in a and name in b:
            out[f"{name} commands"] = (a[name].get("total_commands_processed") or 0) - (b[name].get("total_commands_processed") or 0)
            out[f"{name} used_memory MB (after)"] = round((a[name].get("used_memory") or 0) / 1e6, 1)
    if "mongo_slow_ops_count" in a:
        out["mongo slow ops (>= slowms)"] = a["mongo_slow_ops_count"]
    return out
