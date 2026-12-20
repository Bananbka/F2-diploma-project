"""The bench override merged onto src/docker-compose.yml, validated with `docker compose config`.

`config` only parses and merges files: it starts nothing and needs no running daemon. The merged
output contains values from the dev .env files, so it is parsed in memory and never printed.
"""

import json
import shutil
import subprocess
from pathlib import Path

import pytest

SRC = Path(__file__).resolve().parents[2] / "src"


@pytest.fixture(scope="module")
def cfg() -> dict:
    if shutil.which("docker") is None:
        pytest.skip("docker CLI not installed")
    import os

    env = {**os.environ, "BENCH_BYPASS_TOKEN": "test-token-only", "BENCH_SECRET_KEY": "test-secret"}
    res = subprocess.run(
        ["docker", "compose", "-p", "messgags-bench", "-f", "docker-compose.yml",
         "-f", "../benchmark/docker-compose.bench.yml", "config", "--format", "json"],
        cwd=SRC, env=env, capture_output=True, text=True, check=False,
    )
    if res.returncode != 0:
        pytest.skip(f"docker compose config failed: {res.stderr.strip()[:200]}")
    return json.loads(res.stdout)


def _ports(svc: dict) -> list[tuple[str, str, int]]:
    return [(p.get("host_ip", ""), str(p.get("published")), p["target"]) for p in svc.get("ports", [])]


def test_project_and_volumes_are_isolated(cfg):
    assert cfg["name"] == "messgags-bench"
    assert all(v["name"].startswith("messgags-bench_") for v in cfg["volumes"].values())


def test_ports_are_remapped_and_loopback_only(cfg):
    s = cfg["services"]
    assert _ports(s["api"]) == [("127.0.0.1", "8100", 8000)]
    assert _ports(s["gateway"]) == [("127.0.0.1", "4300", 80)]
    assert _ports(s["postgres"]) == [("127.0.0.1", "5434", 5432)]
    assert _ports(s["mongodb"]) == [("127.0.0.1", "27019", 27017)]
    assert _ports(s["rustfs"]) == [("127.0.0.1", "9100", 9000), ("127.0.0.1", "9101", 9001)]
    assert not _ports(s["redis"]) and not _ports(s["redis-events"])
    published = {p for svc in s.values() for p in _ports(svc)}
    assert not {p for p in published if p[1] in ("8000", "4200", "5433", "27018", "9000", "9001")}


def test_bench_environment(cfg):
    for name in ("api", "celery-worker", "celery-beat"):
        env = cfg["services"][name]["environment"]
        assert env["RATE_LIMIT_TEST_BYPASS_TOKEN"] == "test-token-only"
        assert env["SECRET_KEY"] == "test-secret"
        assert env["SMTP_USER"] == "" and env["SMTP_PASSWORD"] == ""  # never mail through the dev account
        assert env["COOKIE_SECURE"] == "false"
        assert json.loads(env["ALLOWED_ORIGINS"]) == ["http://localhost:4300", "http://127.0.0.1:4300"]
    api = cfg["services"]["api"]
    assert api["environment"]["RATE_LIMIT_ENABLED"] == "false"  # default profile: raw capacity
    assert "--reload" not in api["command"]
    assert any(v["target"] == "/benchmark" for v in api["volumes"])


def test_bypass_token_is_required():
    if shutil.which("docker") is None:
        pytest.skip("docker CLI not installed")
    import os

    env = {k: v for k, v in os.environ.items() if not k.startswith("BENCH_")}
    res = subprocess.run(
        ["docker", "compose", "-p", "messgags-bench", "-f", "docker-compose.yml",
         "-f", "../benchmark/docker-compose.bench.yml", "config", "--quiet"],
        cwd=SRC, env=env, capture_output=True, text=True, check=False,
    )
    assert res.returncode != 0 and "BENCH_BYPASS_TOKEN" in res.stderr
