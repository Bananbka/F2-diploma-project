"""Build a self-contained HTML report (charts embedded as base64 PNG), PNG files and a Markdown
summary from one or more benchmark run directories.

    python benchmark/report/build.py benchmark/results/20261205-120000-delivery
    python benchmark/report/build.py <run-or-session-dir> [<dir> ...] [--out DIR] [--title TEXT]

A directory may be a single run (contains params.json), a session (one sub-directory per
variant) or a matrix (one session per scenario); all runs underneath are collected. With one input
directory the report goes to <dir>/report/, otherwise to benchmark/results/compare-<timestamp>/.
Giving several sessions (e.g. a limits-on and a limits-off run) adds the comparison charts.
"""

from __future__ import annotations

import argparse
import base64
import json
import math
import sys
from datetime import datetime
from pathlib import Path
from typing import Any

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

import jinja2  # noqa: E402

import analysis as A  # noqa: E402
import charts as C  # noqa: E402
from loader import RunData, find_runs, load_run  # noqa: E402

RESULTS = HERE.parent / "results"


def fmt(v: Any, digits: int = 0) -> str:
    if v is None or v == "":
        return "-"
    if isinstance(v, bool):
        return "PASS" if v else "FAIL"
    if isinstance(v, float):
        if math.isnan(v):
            return "-"
        return f"{v:,.{digits}f}".replace(",", " ")
    return str(v)


class ChartSet:
    def __init__(self, out_dir: Path) -> None:
        self.dir = out_dir / "charts"
        self.dir.mkdir(parents=True, exist_ok=True)
        for stale in self.dir.glob("*.png"):  # a rebuild must not keep charts of dropped runs
            stale.unlink()
        self.files: list[str] = []

    def add(self, slug: str, png: bytes | None, title: str, caption: str) -> dict[str, str] | None:
        if png is None:
            return None
        safe = "".join(ch if ch.isalnum() or ch in "-_" else "_" for ch in slug)
        path = self.dir / f"{safe}.png"
        path.write_bytes(png)
        self.files.append(path.name)
        return {"title": title, "caption": caption, "b64": base64.b64encode(png).decode("ascii"),
                "file": f"charts/{path.name}"}


def run_context(run: RunData, cs: ChartSet) -> dict[str, Any]:
    slug = run.run_id.replace("/", "__")
    slo_p95, slo_err = A.slo(run)
    charts = [
        cs.add(f"{slug}__latency", C.latency_over_time(run), "Затримка в часі",
               "p50/p95/p99 доставки (від POST відправника до події на WebSocket отримувача) у 5-секундних "
               "вікнах і p95 HTTP-відправки; червона лінія - SLO."),
        cs.add(f"{slug}__load", C.load_over_time(run), "Навантаження, пропускна здатність, помилки",
               "Кількість віртуальних користувачів, запити/с, відправлені повідомлення/с, доставки/с; нижче - "
               "частка помилок за секунду проти порогу SLO."),
        cs.add(f"{slug}__distribution", C.deliver_distribution(run), "Розподіл затримки доставки",
               "Гістограма і CDF усіх стабільних доставок (без першого повідомлення кожного ланцюжка, де "
               "отримувач спершу тягне ключі)."),
        cs.add(f"{slug}__steps", C.ramp_steps(run), "Ступінчасте навантаження і межа SLO",
               "Для кожного плато кількості користувачів: перцентилі доставки, помилки і пропускна "
               "здатність. Вертикальна лінія - перший крок, де SLO порушено."),
        cs.add(f"{slug}__wsmem", C.ws_memory(run) if run.scenario == "idle" else None,
               "Пам'ять API проти відкритих WebSocket",
               "Кожна точка - вимір docker stats; нахил лінії - оцінка пам'яті на одне з'єднання."),
        cs.add(f"{slug}__history", C.endpoint_bars(run, r"^(history|chats):", "History / chat list endpoints"),
               "Історія і список чатів", "p50/p95/p99 сторінок історії, `around` і списку чатів."),
        cs.add(f"{slug}__custom", C.named_samples(run, ("rekey", "rotation_all_ready", "attachment_e2e", "ws_connect"),
                                                  "Custom timings (box = p25..p75, whiskers = 1.5 IQR)"),
               "Спеціальні заміри", "Ротація епохи (re-key одного учасника і поки всі не зможуть "
               "надсилати), наскрізний час вкладення, час WebSocket-handshake і перепідключення."),
        cs.add(f"{slug}__docker", C.docker_usage(run), "CPU і пам'ять контейнерів",
               "docker stats для контейнерів bench-проєкту (100 % CPU = одне ядро)."),
    ]
    st = A.steps(run, slo_p95, slo_err)
    a = run.server_after or {}
    return {
        "id": run.run_id,
        "anchor": slug,
        "label": run.label,
        "params": run.params,
        "summary": A.summary_row(run),
        "endpoints": A.endpoint_rows(run),
        "failures": sorted(run.failures, key=lambda f: -int(f.get("Occurrences", 0) or 0))[:15],
        "docker": A.docker_summary(run),
        "server": A.server_deltas(run),
        "slow_ops": (a.get("mongo_slow_ops") or [])[:10],
        "steps": st if len(st) > 1 else [],
        "breaking": A.breaking_point(st) if len(st) > 1 else None,
        "charts": [c for c in charts if c],
        "custom": A.by_name(run.samples.select(None, ok=True)),
    }


def markdown(runs: list[RunData], rows: list[dict[str, Any]], title: str) -> str:
    out = [f"# {title}", "", f"Generated {datetime.now():%Y-%m-%d %H:%M}.", "",
           "| run | scenario | users | limits | msg/s | deliver p50 | p95 | p99 | timeouts | errors % | api CPU avg % | api mem max MB | SLO |",
           "|---|---|---:|---|---:|---:|---:|---:|---:|---:|---:|---:|---|"]
    for r in rows:
        out.append(
            f"| {r['run']} | {r['scenario']} | {r['users']} | {r['limits']} | {fmt(r['msg_per_s'], 1)} | "
            f"{fmt(r['deliver_p50'])} | {fmt(r['deliver_p95'])} | {fmt(r['deliver_p99'])} | {r['timeouts']} | "
            f"{fmt(r['error_pct'], 2)} | {fmt(r['api_cpu_avg'])} | {fmt(r['api_mem_max_mb'])} | {fmt(r['slo_pass'])} |"
        )
    for run in runs:
        slo_p95, slo_err = A.slo(run)
        st = A.steps(run, slo_p95, slo_err)
        if len(st) > 1:
            brk = A.breaking_point(st)
            out += ["", f"## Steps: {run.run_id}", "",
                    "| users | msg/s | deliver p50 | p95 | p99 | errors % | SLO |", "|---:|---:|---:|---:|---:|---:|---|"]
            out += [f"| {s.users} | {fmt(s.msg_per_s, 1)} | {fmt(s.deliver_p50)} | {fmt(s.deliver_p95)} | "
                    f"{fmt(s.deliver_p99)} | {fmt(s.error_ratio * 100, 2)} | {'FAIL' if s.breach else 'PASS'} |" for s in st]
            out.append("")
            out.append(f"SLO broken first at **{brk.users} users**." if brk else "SLO held at every step.")
        custom = A.by_name(run.samples.select(None, ok=True))
        interesting = {k: v for k, v in custom.items() if k.startswith(("rekey", "rotation", "attachment", "ws "))}
        if interesting:
            out += ["", f"## Custom timings: {run.run_id}", "", "| metric | n | p50 ms | p95 ms | p99 ms |", "|---|---:|---:|---:|---:|"]
            out += [f"| {k} | {v['count']} | {fmt(v['p50'])} | {fmt(v['p95'])} | {fmt(v['p99'])} |" for k, v in interesting.items()]
    return "\n".join(out) + "\n"


def build(paths: list[Path], out: Path | None = None, title: str | None = None) -> Path:
    run_dirs = find_runs(paths)
    if not run_dirs:
        raise SystemExit(f"no runs (params.json) found under: {', '.join(map(str, paths))}")
    runs = [load_run(d) for d in run_dirs]
    runs.sort(key=lambda r: (r.scenario, r.params.get("limits", ""), r.params.get("label", ""), r.users, r.run_id))
    if out is None:
        out = (paths[0] / "report") if len(paths) == 1 else RESULTS / f"compare-{datetime.now():%Y%m%d-%H%M%S}" / "report"
    out.mkdir(parents=True, exist_ok=True)
    title = title or f"Mess&Gags benchmark: {', '.join(sorted({r.scenario for r in runs}))}"
    cs = ChartSet(out)

    rows = [A.summary_row(r) for r in runs]
    comparison = [c for c in (
        cs.add("compare__vs_users", C.vs_users(runs), "Масштабування: метрики проти кількості користувачів",
               "Один ряд на сценарій/профіль лімітів/мітку. Ліворуч - перцентилі доставки (або найгірший HTTP p95, "
               "якщо доставок немає), посередині - пропускна здатність, праворуч - помилки; червоні лінії - SLO."),
        cs.add("compare__idle", C.idle_vs_users(runs), "Одночасні WebSocket-з'єднання",
               "Пам'ять контейнера api і час WebSocket-handshake (та перепідключення під час шторму) "
               "залежно від кількості відкритих сокетів."),
        cs.add("compare__fanout", C.vs_group_size(runs), "Fan-out і ротація епохи проти розміру групи",
               "Затримка доставки зі зростанням групи (сервер публікує подію N разів) і час, поки після зміни "
               "складу всі учасники перевипустять sender-key для нової епохи."),
        cs.add("compare__payload", C.vs_payload(runs), "Розмір повідомлення і вкладень",
               "Ліворуч - текстові конверти різного розміру; праворуч - зашифровані вкладення: від початку "
               "завантаження до розшифрованого файлу в отримувача, окремо p95 upload/download."),
        cs.add("compare__cdf", C.compare_cdf(runs), "CDF доставки: порівняння прогонів",
               "Зсув кривої вправо означає повільнішу доставку; перетин з лінією SLO показує частку доставок у межах SLO."),
        cs.add("compare__api", C.compare_api_resources(runs), "Ресурси API по прогонах", "Середній/піковий CPU і пікова пам'ять контейнера api."),
    ) if c]

    env = jinja2.Environment(loader=jinja2.FileSystemLoader(str(HERE)), autoescape=True)
    env.filters["fmt"] = fmt
    html = env.get_template("template.html.j2").render(
        title=title, generated=datetime.now().strftime("%Y-%m-%d %H:%M"),
        rows=rows, runs=[run_context(r, cs) for r in runs], comparison=comparison,
    )
    (out / "index.html").write_text(html, encoding="utf-8")
    (out / "summary.md").write_text(markdown(runs, rows, title), encoding="utf-8")
    clean = [{k: (None if isinstance(v, float) and math.isnan(v) else v) for k, v in r.items()} for r in rows]
    (out / "summary.json").write_text(json.dumps(clean, indent=2, default=str), encoding="utf-8")
    print(f"report: {out / 'index.html'} ({len(runs)} runs, {len(cs.files)} charts)")
    return out


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("dirs", nargs="+", type=Path)
    p.add_argument("--out", type=Path)
    p.add_argument("--title")
    args = p.parse_args(argv)
    build(args.dirs, args.out, args.title)
    return 0


if __name__ == "__main__":
    sys.exit(main())
