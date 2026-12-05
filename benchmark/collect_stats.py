"""Sample `docker stats` for the bench compose project into a CSV while a run is in progress.

    python benchmark/collect_stats.py --out results/<run>/docker_stats.csv [--interval 2] [--duration 300]

Only containers labelled `com.docker.compose.project=<project>` are sampled, so the dev stack is
never included. Each row is written and flushed immediately: run.py stops this process by
terminating it, and nothing collected up to that point is lost.

Columns: ts, container, service, cpu_pct, mem_bytes, mem_limit_bytes, mem_pct, net_rx_bytes,
net_tx_bytes, block_read_bytes, block_write_bytes, pids. `cpu_pct` is Docker's figure, where 100 %
is one full core (so it can exceed 100 on a multi-core machine).
"""

from __future__ import annotations

import argparse
import csv
import json
import re
import subprocess
import sys
import time
from pathlib import Path

FIELDS = (
    "ts", "container", "service", "cpu_pct", "mem_bytes", "mem_limit_bytes", "mem_pct",
    "net_rx_bytes", "net_tx_bytes", "block_read_bytes", "block_write_bytes", "pids",
)

_UNITS = {
    "b": 1, "kb": 1000, "mb": 1000**2, "gb": 1000**3, "tb": 1000**4,
    "kib": 1024, "mib": 1024**2, "gib": 1024**3, "tib": 1024**4,
}


def parse_bytes(text: str) -> float:
    """'50.1MiB' -> 52533657.6, '1.2kB' -> 1200, '0B' -> 0, '--' -> 0."""
    m = re.fullmatch(r"\s*([0-9.]+)\s*([A-Za-z]*)\s*", text or "")
    if not m:
        return 0.0
    return float(m.group(1)) * _UNITS.get(m.group(2).lower() or "b", 1)


def parse_pair(text: str) -> tuple[float, float]:
    """'50MiB / 7.6GiB' -> (bytes, bytes)."""
    left, _, right = (text or "").partition("/")
    return parse_bytes(left), parse_bytes(right)


def parse_percent(text: str) -> float:
    try:
        return float((text or "0").strip().rstrip("%") or 0)
    except ValueError:
        return 0.0


def parse_stats_line(line: str, services: dict[str, str], ts: float) -> dict[str, object] | None:
    """One `docker stats --format '{{json .}}'` line -> CSV row dict."""
    try:
        d = json.loads(line)
    except ValueError:
        return None
    name = d.get("Name", "")
    mem, mem_limit = parse_pair(d.get("MemUsage", ""))
    rx, tx = parse_pair(d.get("NetIO", ""))
    br, bw = parse_pair(d.get("BlockIO", ""))
    return {
        "ts": f"{ts:.3f}",
        "container": name,
        "service": services.get(name, name),
        "cpu_pct": parse_percent(d.get("CPUPerc", "")),
        "mem_bytes": int(mem),
        "mem_limit_bytes": int(mem_limit),
        "mem_pct": parse_percent(d.get("MemPerc", "")),
        "net_rx_bytes": int(rx),
        "net_tx_bytes": int(tx),
        "block_read_bytes": int(br),
        "block_write_bytes": int(bw),
        "pids": int(d.get("PIDs") or 0) if str(d.get("PIDs", "")).isdigit() else 0,
    }


def project_containers(project: str) -> dict[str, str]:
    """container name -> compose service name, for running containers of `project` only."""
    out = subprocess.run(
        ["docker", "ps", "--filter", f"label=com.docker.compose.project={project}",
         "--format", '{{.Names}}\t{{.Label "com.docker.compose.service"}}'],
        capture_output=True, text=True, check=False,
    ).stdout
    result = {}
    for line in out.splitlines():
        name, _, service = line.partition("\t")
        if name:
            result[name] = service or name
    return result


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--project", default="messgags-bench")
    p.add_argument("--out", required=True)
    p.add_argument("--interval", type=float, default=2.0, help="seconds between samples (docker stats itself takes ~1-2 s)")
    p.add_argument("--duration", type=float, default=0.0, help="stop after N seconds (0 = until terminated)")
    args = p.parse_args(argv)

    if args.project in ("", "mess_and_gags"):
        print("refusing to sample the dev project", file=sys.stderr)
        return 2

    out = Path(args.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    started = time.time()
    services: dict[str, str] = {}
    refreshed = 0.0
    with out.open("w", newline="") as f:
        writer = csv.DictWriter(f, fieldnames=FIELDS)
        writer.writeheader()
        f.flush()
        while not args.duration or time.time() - started < args.duration:
            t0 = time.time()
            if t0 - refreshed > 30 or not services:
                services = project_containers(args.project)
                refreshed = t0
            if services:
                res = subprocess.run(
                    ["docker", "stats", "--no-stream", "--format", "{{json .}}", *services],
                    capture_output=True, text=True, check=False,
                )
                ts = time.time()
                for line in res.stdout.splitlines():
                    row = parse_stats_line(line, services, ts)
                    if row:
                        writer.writerow(row)
                f.flush()
                if res.returncode != 0:
                    services = {}  # a container was recreated; re-resolve next round
            time.sleep(max(0.0, args.interval - (time.time() - t0)))
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except KeyboardInterrupt:
        sys.exit(0)
