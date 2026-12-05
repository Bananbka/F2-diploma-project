import json

import collect_stats as cs


def test_parse_units():
    assert cs.parse_bytes("0B") == 0
    assert cs.parse_bytes("1.5kB") == 1500
    assert cs.parse_bytes("2MiB") == 2 * 1024 * 1024
    assert cs.parse_bytes("--") == 0
    assert cs.parse_pair("50MiB / 7.6GiB") == (50 * 1024**2, 7.6 * 1024**3)


def test_parse_stats_line():
    line = json.dumps({"Name": "messgags-bench-api-1", "CPUPerc": "123.45%", "MemUsage": "210.5MiB / 7.6GiB",
                       "MemPerc": "2.70%", "NetIO": "1.2MB / 3.4MB", "BlockIO": "0B / 8.19kB", "PIDs": "23"})
    row = cs.parse_stats_line(line, {"messgags-bench-api-1": "api"}, 1000.0)
    assert row["service"] == "api" and row["cpu_pct"] == 123.45 and row["pids"] == 23
    assert row["mem_bytes"] == int(210.5 * 1024**2) and row["net_tx_bytes"] == 3_400_000
    assert cs.parse_stats_line("not json", {}, 0) is None


def test_refuses_dev_project(tmp_path):
    assert cs.main(["--project", "mess_and_gags", "--out", str(tmp_path / "x.csv")]) == 2
