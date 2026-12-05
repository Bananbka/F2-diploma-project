"""Matplotlib charts. Every function returns PNG bytes, or None when there is nothing to plot."""

from __future__ import annotations

import io
import math
import re
from collections import defaultdict

import matplotlib

matplotlib.use("Agg")
import matplotlib.pyplot as plt  # noqa: E402
import numpy as np  # noqa: E402

import analysis as A  # noqa: E402
from loader import RunData  # noqa: E402

SLO_COLOR = "#d62728"
COLORS = ["#1f77b4", "#ff7f0e", "#2ca02c", "#9467bd", "#8c564b", "#e377c2", "#7f7f7f", "#bcbd22", "#17becf"]

plt.rcParams.update({
    "figure.dpi": 100, "savefig.dpi": 110, "axes.grid": True, "grid.alpha": 0.3,
    "axes.spines.top": False, "axes.spines.right": False, "font.size": 9,
})


def _png(fig) -> bytes:
    buf = io.BytesIO()
    fig.tight_layout()
    fig.savefig(buf, format="png")
    plt.close(fig)
    return buf.getvalue()


def _slo_line(ax, y: float, label: str = "SLO") -> None:
    ax.axhline(y, color=SLO_COLOR, linestyle="--", linewidth=1.2, label=f"{label} {y:g}")


# --- per run ------------------------------------------------------------------------------------

def latency_over_time(run: RunData) -> bytes | None:
    base = A.t0(run)
    b = A.time_buckets(A.deliver_samples(run), base)
    send_names = sorted({r["Name"] for r in run.history if r.get("Name", "").startswith("POST /messages")})
    if b["t"].size == 0 and not send_names:
        return None
    fig, ax = plt.subplots(figsize=(9, 3.6))
    if b["t"].size:
        ax.plot(b["t"], b["p50"], label="deliver p50", color=COLORS[0])
        ax.plot(b["t"], b["p95"], label="deliver p95", color=COLORS[1])
        ax.plot(b["t"], b["p99"], label="deliver p99", color=COLORS[3], alpha=0.7)
    for i, name in enumerate(send_names[:3]):
        h = A.history_series(run, name)
        ax.plot(h["t"], h["p95"], label=f"{name} p95 (HTTP)", color=COLORS[2 + i * 2], linestyle=":")
    _slo_line(ax, A.slo(run)[0], "SLO p95")
    ax.set_xlabel("seconds since start")
    ax.set_ylabel("ms")
    ax.set_title("Latency over time (5 s buckets for delivery)")
    ax.legend(loc="upper left", fontsize=8)
    return _png(fig)


def load_over_time(run: RunData) -> bytes | None:
    h = A.history_series(run)
    if h["t"].size == 0:
        return None
    base = A.t0(run)
    fig, (ax, ax3) = plt.subplots(2, 1, figsize=(9, 5), sharex=True, gridspec_kw={"height_ratios": [2, 1]})
    ax.plot(h["t"], h["users"], color="black", label="users")
    ax.set_ylabel("users")
    ax2 = ax.twinx()
    ax2.plot(h["t"], h["rps"], color=COLORS[0], alpha=0.6, label="all requests/s")
    t, rate = A.rate_buckets(run.samples.select("send"), base)
    if t.size:
        ax2.plot(t, rate, color=COLORS[1], label="messages sent/s")
    t, rate = A.rate_buckets(A.deliver_samples(run), base)
    if t.size:
        ax2.plot(t, rate, color=COLORS[2], label="deliveries/s")
    ax2.set_ylabel("per second")
    lines = ax.get_legend_handles_labels()[0] + ax2.get_legend_handles_labels()[0]
    ax.legend(lines, [ln.get_label() for ln in lines], loc="upper left", fontsize=8)
    ax.set_title("Load and throughput")
    with np.errstate(invalid="ignore", divide="ignore"):
        err = np.where(h["rps"] > 0, h["fps"] / h["rps"] * 100.0, 0.0)
    ax3.plot(h["t"], err, color=SLO_COLOR)
    _slo_line(ax3, A.slo(run)[1] * 100.0, "SLO errors %")
    ax3.set_ylabel("errors %")
    ax3.set_xlabel("seconds since start")
    ax3.legend(loc="upper left", fontsize=8)
    return _png(fig)


def deliver_distribution(run: RunData) -> bytes | None:
    vals = A.deliver_samples(run).value_ms
    if vals.size == 0:
        return None
    fig, ax = plt.subplots(figsize=(9, 3.4))
    hi = max(np.percentile(vals, 99.5), A.slo(run)[0] * 1.2)
    ax.hist(np.clip(vals, 0, hi), bins=60, color=COLORS[0], alpha=0.75)
    ax.set_xlabel("delivery latency, ms (clipped at p99.5)")
    ax.set_ylabel("deliveries")
    ax2 = ax.twinx()
    s = np.sort(vals)
    ax2.plot(s, np.arange(1, s.size + 1) / s.size * 100.0, color="black", linewidth=1.2, label="CDF")
    ax2.set_ylabel("% of deliveries <= x")
    ax2.set_xlim(0, hi)
    ax2.set_ylim(0, 100)
    for q, c in ((50, COLORS[2]), (95, COLORS[1]), (99, COLORS[3])):
        v = np.percentile(vals, q)
        ax.axvline(v, color=c, linewidth=1, label=f"p{q} = {v:.0f} ms")
    ax.axvline(A.slo(run)[0], color=SLO_COLOR, linestyle="--", label=f"SLO {A.slo(run)[0]:g} ms")
    ax.legend(loc="center right", fontsize=8)
    ax.set_title(f"Delivery latency distribution ({vals.size} deliveries)")
    return _png(fig)


def docker_usage(run: RunData) -> bytes | None:
    series = A.docker_series(run)
    if not series:
        return None
    fig, (ax1, ax2) = plt.subplots(2, 1, figsize=(9, 5.4), sharex=True)
    for i, (svc, d) in enumerate(series.items()):
        c = COLORS[i % len(COLORS)]
        ax1.plot(d["t"], d["cpu"], label=svc, color=c)
        ax2.plot(d["t"], d["mem_mb"], label=svc, color=c)
    ax1.set_ylabel("CPU % (100 = 1 core)")
    ax1.set_title("Containers (docker stats)")
    ax2.set_ylabel("memory, MB")
    ax2.set_xlabel("seconds since start")
    ax1.legend(fontsize=7, ncol=5, loc="upper left")
    return _png(fig)


def ws_memory(run: RunData) -> bytes | None:
    d = A.ws_memory(run)
    if d["users"].size < 2:
        return None
    fig, ax = plt.subplots(figsize=(7, 3.6))
    ax.scatter(d["users"], d["mem_mb"], s=10, alpha=0.6, color=COLORS[0], label="samples")
    if not math.isnan(d["kb_per_conn"]):
        xs = np.linspace(0, max(d["users"].max(), 1), 50)
        ax.plot(xs, d["base_mb"] + d["kb_per_conn"] / 1000.0 * xs, color=COLORS[1],
                label=f"fit: {d['kb_per_conn']:.1f} KB per socket, base {d['base_mb']:.0f} MB")
    ax.set_xlabel("open WebSockets (Locust users)")
    ax.set_ylabel("api memory, MB")
    ax.set_title("API memory vs idle WebSocket connections")
    ax.legend(fontsize=8)
    return _png(fig)


def ramp_steps(run: RunData) -> bytes | None:
    slo_p95, slo_err = A.slo(run)
    st = A.steps(run, slo_p95, slo_err)
    if len(st) < 2:
        return None
    users = [s.users for s in st]
    fig, (ax1, ax2) = plt.subplots(1, 2, figsize=(11, 3.8))
    ax1.plot(users, [s.deliver_p50 for s in st], "o-", label="deliver p50", color=COLORS[0])
    ax1.plot(users, [s.deliver_p95 for s in st], "o-", label="deliver p95", color=COLORS[1])
    ax1.plot(users, [s.deliver_p99 for s in st], "o-", label="deliver p99", color=COLORS[3], alpha=0.7)
    _slo_line(ax1, slo_p95, "SLO p95")
    ax1b = ax1.twinx()
    ax1b.bar(users, [s.error_ratio * 100 for s in st], width=max(1, (users[-1] - users[0]) / len(users) * 0.3),
             alpha=0.25, color=SLO_COLOR, label="errors %")
    ax1b.set_ylabel("errors %")
    brk = A.breaking_point(st)
    if brk is not None:
        ax1.axvline(brk.users, color=SLO_COLOR, linewidth=2, alpha=0.5)
        ax1.annotate(f"SLO broken at {brk.users} users", (brk.users, slo_p95), xytext=(5, 10),
                     textcoords="offset points", color=SLO_COLOR)
    ax1.set_xlabel("concurrent users")
    ax1.set_ylabel("delivery latency, ms")
    ax1.set_title("Latency per load step")
    ax1.legend(loc="upper left", fontsize=8)
    ax2.plot(users, [s.msg_per_s for s in st], "o-", color=COLORS[2])
    if brk is not None:
        ax2.axvline(brk.users, color=SLO_COLOR, linewidth=2, alpha=0.5, label="SLO broken")
        ax2.legend(fontsize=8)
    ax2.set_xlabel("concurrent users")
    ax2.set_ylabel("messages sent / s")
    ax2.set_title("Throughput per load step")
    return _png(fig)


def endpoint_bars(run: RunData, pattern: str, title: str) -> bytes | None:
    rows = [r for r in A.endpoint_rows(run) if re.search(pattern, r["name"]) and r["count"]]
    if not rows:
        return None
    fig, ax = plt.subplots(figsize=(9, 0.5 + 0.45 * len(rows)))
    y = np.arange(len(rows))
    h = 0.27
    for i, (q, c) in enumerate((("p50", COLORS[0]), ("p95", COLORS[1]), ("p99", COLORS[3]))):
        ax.barh(y + (i - 1) * h, [r[q] for r in rows], height=h, color=c, label=q)
    ax.set_yticks(y, [r["name"] for r in rows], fontsize=8)
    ax.invert_yaxis()
    ax.set_xlabel("ms")
    ax.set_title(title)
    ax.legend(fontsize=8)
    return _png(fig)


def named_samples(run: RunData, metrics: tuple[str, ...], title: str) -> bytes | None:
    s = run.samples
    mask = np.isin(s.metric, metrics) & s.ok
    if not mask.any():
        return None
    names = sorted(set(s.name[mask].tolist()))
    data = [s.value_ms[mask & (s.name == n)] for n in names]
    fig, ax = plt.subplots(figsize=(9, 0.6 + 0.5 * len(names)))
    ax.boxplot(data, orientation="horizontal", showfliers=False)
    ax.set_yticks(range(1, len(names) + 1), [f"{n} (n={len(d)})" for n, d in zip(names, data, strict=True)], fontsize=8)
    ax.set_xlabel("ms")
    ax.set_title(title)
    return _png(fig)


# --- across runs --------------------------------------------------------------------------------

def _series_key(run: RunData) -> str:
    bits = [run.scenario, f"limits {run.params.get('limits', '?')}"]
    if run.params.get("label"):
        bits.append(str(run.params["label"]))
    return " / ".join(bits)


def vs_users(runs: list[RunData]) -> bytes | None:
    groups: dict[str, list[RunData]] = defaultdict(list)
    for r in runs:
        if r.scenario in ("delivery", "soak", "history") and r.users:
            groups[_series_key(r)].append(r)
    groups = {k: sorted(v, key=lambda r: r.users) for k, v in groups.items() if len({r.users for r in v}) >= 2}
    if not groups:
        return None
    fig, axes = plt.subplots(1, 3, figsize=(13, 3.8))
    slo_p95, slo_err = A.slo(next(iter(groups.values()))[0])
    for i, (key, rs) in enumerate(groups.items()):
        c = COLORS[i % len(COLORS)]
        users = [r.users for r in rs]
        rows = [A.summary_row(r) for r in rs]
        if any(not math.isnan(x["deliver_p95"]) for x in rows):
            axes[0].plot(users, [x["deliver_p50"] for x in rows], "o--", color=c, alpha=0.6, label=f"{key} p50")
            axes[0].plot(users, [x["deliver_p95"] for x in rows], "o-", color=c, label=f"{key} p95")
            axes[0].plot(users, [x["deliver_p99"] for x in rows], "o:", color=c, alpha=0.6, label=f"{key} p99")
            axes[1].plot(users, [x["msg_per_s"] for x in rows], "o-", color=c, label=key)
        else:
            http = [max((e["p95"] for e in A.endpoint_rows(r) if e["type"] not in A.WS_TYPES), default=math.nan) for r in rs]
            axes[0].plot(users, http, "s-", color=c, label=f"{key} worst HTTP p95")
            axes[1].plot(users, [sum(e["rps"] for e in A.endpoint_rows(r) if e["type"] not in A.WS_TYPES) for r in rs],
                         "s-", color=c, label=f"{key} HTTP req/s")
        axes[2].plot(users, [x["error_pct"] for x in rows], "o-", color=c, label=key)
    _slo_line(axes[0], slo_p95, "SLO p95")
    _slo_line(axes[2], slo_err * 100, "SLO errors %")
    axes[0].set_title("Latency vs users")
    axes[0].set_ylabel("ms")
    axes[1].set_title("Throughput vs users")
    axes[1].set_ylabel("per second")
    axes[2].set_title("Errors vs users")
    axes[2].set_ylabel("%")
    for ax in axes:
        ax.set_xlabel("concurrent users")
        ax.legend(fontsize=7)
    return _png(fig)


def idle_vs_users(runs: list[RunData]) -> bytes | None:
    """Idle-socket runs at different user counts: API memory and handshake latency."""
    rs = sorted((r for r in runs if r.scenario == "idle" and r.users), key=lambda r: r.users)
    if len(rs) < 2:
        return None
    users = [r.users for r in rs]
    api = [next((d for d in A.docker_summary(r) if d["service"] == "api"), {}) for r in rs]
    conn = [A.latency_summary(r.samples.select("ws_connect", name="ws connect").value_ms) for r in rs]
    recon = [A.latency_summary(r.samples.select("ws_connect", name="ws reconnect").value_ms) for r in rs]
    fig, (ax1, ax2) = plt.subplots(1, 2, figsize=(11, 3.6))
    ax1.plot(users, [a.get("mem_max_mb", math.nan) for a in api], "o-", color=COLORS[0], label="api peak memory")
    ax1.plot(users, [a.get("mem_avg_mb", math.nan) for a in api], "o--", color=COLORS[0], alpha=0.6, label="api avg memory")
    ax1.set_xlabel("open WebSockets")
    ax1.set_ylabel("MB")
    ax1.set_title("Idle sockets: API memory")
    ax1.legend(fontsize=8)
    ax2.plot(users, [c["p50"] for c in conn], "o-", color=COLORS[1], label="connect p50")
    ax2.plot(users, [c["p95"] for c in conn], "o-", color=COLORS[3], label="connect p95")
    if any(c["count"] for c in recon):
        ax2.plot(users, [c["p95"] for c in recon], "s--", color=COLORS[2], label="reconnect (storm) p95")
    ax2.set_xlabel("open WebSockets")
    ax2.set_ylabel("ms")
    ax2.set_title("WebSocket handshake latency")
    ax2.legend(fontsize=8)
    return _png(fig)


def vs_group_size(runs: list[RunData]) -> bytes | None:
    rs = [r for r in runs if r.scenario == "fanout" and r.params.get("topology")]
    if not rs:
        return None
    sizes, p50, p95, rot50, rot95, rk95 = [], [], [], [], [], []
    for r in sorted(rs, key=lambda r: int(r.params["topology"]["group_size"])):
        g = int(r.params["topology"]["group_size"])
        d = A.latency_summary(A.deliver_samples(r).value_ms)
        rot = A.latency_summary(r.samples.select("rotation_all_ready").value_ms)
        rk = A.latency_summary(r.samples.select("rekey").value_ms)
        sizes.append(g)
        p50.append(d["p50"])
        p95.append(d["p95"])
        rot50.append(rot["p50"])
        rot95.append(rot["p95"])
        rk95.append(rk["p95"])
    fig, (ax1, ax2) = plt.subplots(1, 2, figsize=(11, 3.8))
    ax1.plot(sizes, p50, "o-", label="deliver p50", color=COLORS[0])
    ax1.plot(sizes, p95, "o-", label="deliver p95", color=COLORS[1])
    _slo_line(ax1, A.slo(rs[0])[0], "SLO p95")
    ax1.set_xscale("log")
    ax1.minorticks_off()
    ax1.set_xticks(sizes, [str(s) for s in sizes])
    ax1.set_xlabel("group size (members)")
    ax1.set_ylabel("ms")
    ax1.set_title("Fan-out: delivery latency vs group size")
    ax1.legend(fontsize=8)
    ax2.plot(sizes, rot50, "o-", label="all members re-keyed, p50", color=COLORS[2])
    ax2.plot(sizes, rot95, "o-", label="all members re-keyed, p95", color=COLORS[3])
    ax2.plot(sizes, rk95, "s--", label="one member re-key, p95", color=COLORS[4])
    ax2.set_xscale("log")
    ax2.minorticks_off()
    ax2.set_xticks(sizes, [str(s) for s in sizes])
    ax2.set_xlabel("group size (members)")
    ax2.set_ylabel("ms")
    ax2.set_title("Epoch rotation: time until everyone can send again")
    ax2.legend(fontsize=8)
    return _png(fig)


def vs_payload(runs: list[RunData]) -> bytes | None:
    rs = [r for r in runs if r.scenario == "payload"]
    if not rs:
        return None
    text, attach = [], []
    for r in rs:
        env = r.params.get("env", {})
        a = int(env.get("BENCH_ATTACH_SIZE", 0) or 0)
        if a:
            e2e = A.latency_summary(r.samples.select("attachment_e2e").value_ms)
            up = next((x for x in A.endpoint_rows(r) if x["name"].startswith("POST /files/upload")), None)
            down = next((x for x in A.endpoint_rows(r) if x["name"].startswith("GET /files/attachments")), None)
            attach.append((a, e2e["p50"], e2e["p95"], up["p95"] if up else math.nan, down["p95"] if down else math.nan))
        else:
            t = int(env.get("BENCH_TEXT_SIZE", 100))
            d = A.latency_summary(A.deliver_samples(r).value_ms)
            send = next((x for x in A.endpoint_rows(r) if x["name"].startswith("POST /messages")), None)
            text.append((t, d["p50"], d["p95"], send["p95"] if send else math.nan))
    fig, axes = plt.subplots(1, 2, figsize=(11, 3.8))
    if text:
        text.sort()
        xs = [t[0] for t in text]
        axes[0].plot(xs, [t[1] for t in text], "o-", label="deliver p50", color=COLORS[0])
        axes[0].plot(xs, [t[2] for t in text], "o-", label="deliver p95", color=COLORS[1])
        axes[0].plot(xs, [t[3] for t in text], "s--", label="POST /messages p95", color=COLORS[2])
        _slo_line(axes[0], A.slo(rs[0])[0], "SLO p95")
        axes[0].set_xscale("log")
        axes[0].minorticks_off()
        axes[0].set_xticks(xs, [_size(x) for x in xs])
        axes[0].legend(fontsize=8)
    axes[0].set_title("Text envelope size vs latency")
    axes[0].set_xlabel("plaintext size")
    axes[0].set_ylabel("ms")
    if attach:
        attach.sort()
        xs = [a[0] for a in attach]
        axes[1].plot(xs, [a[1] / 1000 for a in attach], "o-", label="upload -> recipient decrypted, p50", color=COLORS[0])
        axes[1].plot(xs, [a[2] / 1000 for a in attach], "o-", label="... p95", color=COLORS[1])
        axes[1].plot(xs, [a[3] / 1000 for a in attach], "s--", label="upload p95", color=COLORS[2])
        axes[1].plot(xs, [a[4] / 1000 for a in attach], "s--", label="download p95", color=COLORS[3])
        axes[1].set_xscale("log")
        axes[1].minorticks_off()
        axes[1].set_yscale("log")
        axes[1].set_xticks(xs, [_size(x) for x in xs])
        axes[1].legend(fontsize=8)
    axes[1].set_title("Attachment size vs time (encrypted, via API/RustFS)")
    axes[1].set_xlabel("attachment size")
    axes[1].set_ylabel("seconds")
    return _png(fig)


def compare_cdf(runs: list[RunData]) -> bytes | None:
    rs = [r for r in runs if len(A.deliver_samples(r))]
    if len(rs) < 2:
        return None
    fig, ax = plt.subplots(figsize=(9, 3.8))
    hi = 0.0
    for i, r in enumerate(rs[:9]):
        v = np.sort(A.deliver_samples(r).value_ms)
        hi = max(hi, float(np.percentile(v, 99)))
        ax.plot(v, np.arange(1, v.size + 1) / v.size * 100, color=COLORS[i % len(COLORS)],
                label=f"{r.run_id} ({r.label})")
    ax.axvline(A.slo(rs[0])[0], color=SLO_COLOR, linestyle="--", label="SLO p95")
    ax.axhline(95, color="grey", linewidth=0.8)
    ax.set_xlim(0, max(hi, A.slo(rs[0])[0]) * 1.1)
    ax.set_xlabel("delivery latency, ms")
    ax.set_ylabel("% of deliveries <= x")
    ax.set_title("Delivery latency CDF, run vs run")
    ax.legend(fontsize=7)
    return _png(fig)


def compare_api_resources(runs: list[RunData]) -> bytes | None:
    rows = [(r, next((d for d in A.docker_summary(r) if d["service"] == "api"), None)) for r in runs]
    rows = [(r, d) for r, d in rows if d]
    if len(rows) < 2:
        return None
    fig, (ax1, ax2) = plt.subplots(1, 2, figsize=(11, 0.8 + 0.45 * len(rows)))
    y = np.arange(len(rows))
    labels = [r.run_id for r, _ in rows]
    ax1.barh(y, [d["cpu_avg"] for _, d in rows], color=COLORS[0], label="avg")
    ax1.barh(y, [d["cpu_max"] for _, d in rows], color=COLORS[0], alpha=0.3, label="max")
    ax1.set_yticks(y, labels, fontsize=7)
    ax1.invert_yaxis()
    ax1.set_xlabel("api CPU %")
    ax1.legend(fontsize=8)
    ax2.barh(y, [d["mem_max_mb"] for _, d in rows], color=COLORS[1])
    ax2.set_yticks(y, [])
    ax2.invert_yaxis()
    ax2.set_xlabel("api peak memory, MB")
    fig.suptitle("API container resources per run")
    return _png(fig)


def _size(n: int) -> str:
    if n >= 1024 * 1024:
        return f"{n / 1024 / 1024:g}MB"
    if n >= 1024:
        return f"{n / 1024:g}KB"
    return f"{n}B"
