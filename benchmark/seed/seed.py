"""Benchmark seeder. Runs INSIDE the bench project's `api` container, never on the host.

    docker compose -p messgags-bench ... exec -T api python /benchmark/seed/seed.py <command> ...

Why inside the container: registration needs an e-mail OTP, and Redis holds only an HMAC of it.
The integration suite solves that with `tests/crypto/otp_helpers.plant_known_otp`, which needs the
app's Redis and SECRET_KEY; both exist only on the compose network. Running here reuses that helper
as-is, keeps every credential inside the container, and talks to the API at localhost:8000.

Commands
  accounts  register + verify + login + publish identity until the pool has --count accounts
  topology  create the chats one scenario needs (fresh chats per run) and enable encryption
  history   one group with --messages sealed messages + --chats small groups for every reader
  snapshot  best-effort server-side counters (Mongo profiler, Postgres, both Redis instances)

All state is written under /benchmark/.state (git-ignored). It contains private keys of throwaway
bench accounts and must never be reused against any other deployment.
"""

from __future__ import annotations

import argparse
import asyncio
import json
import os
import random
import sys
import time
import uuid
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

BENCH_ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(BENCH_ROOT))
sys.path.insert(0, "/app")

import httpx  # noqa: E402

from bench import e2e  # noqa: E402  (installs the `app` package stubs first)
from bench.topology import plan_topology  # noqa: E402

API = os.environ.get("BENCH_SEED_API", "http://localhost:8000")
STATE = BENCH_ROOT / ".state"
PASSWORD = "BenchPassw0rd!"
CONCURRENCY = int(os.environ.get("BENCH_SEED_CONCURRENCY", "16"))
# Each identity bundle costs one Argon2id derivation (64 MiB, t=3). Bounded separately so a large
# pool does not need CONCURRENCY x 64 MiB of RAM inside the API container.
ARGON2_PARALLEL = int(os.environ.get("BENCH_SEED_ARGON2_PARALLEL", "4"))
_argon2_sem: asyncio.Semaphore | None = None


def log(msg: str) -> None:
    print(f"[seed {datetime.now():%H:%M:%S}] {msg}", flush=True)


def bypass_headers() -> dict[str, str]:
    from app.core.config import settings
    from app.core.rate_limit import TEST_BYPASS_HEADER

    token = settings.RATE_LIMIT_TEST_BYPASS_TOKEN
    if not token:
        raise SystemExit(
            "RATE_LIMIT_TEST_BYPASS_TOKEN is not set in this container. The seeder only runs "
            "against the isolated bench project (see benchmark/docker-compose.bench.yml)."
        )
    return {TEST_BYPASS_HEADER: token}


def check(r: httpx.Response, *expected: int) -> dict[str, Any]:
    if r.status_code not in (expected or (200,)):
        raise RuntimeError(f"{r.request.method} {r.request.url.path} -> {r.status_code}: {r.text[:300]}")
    return r.json().get("data") if r.content else {}


def client() -> httpx.AsyncClient:
    return httpx.AsyncClient(base_url=API, timeout=120.0, headers=bypass_headers())


async def login(account: dict[str, Any]) -> httpx.AsyncClient:
    c = client()
    check(await c.post("/auth/login", json={"username": account["username"], "password": PASSWORD}))
    return c


# --- accounts -----------------------------------------------------------------------------------

async def _register_one(tag: str) -> dict[str, Any]:
    from tests.crypto.otp_helpers import plant_known_otp

    suffix = uuid.uuid4().hex[:12]
    username = f"b{tag}{suffix}"
    email = f"{username}@example.com"  # IANA-reserved; and SMTP is disabled in the bench stack
    c = client()
    try:
        for _ in range(8):
            r = await c.post(
                "/auth/register",
                json={
                    "full_name": "Bench User",
                    "username": username,
                    "password": PASSWORD,
                    "email": email,
                    "phone_number": f"+38050{random.randrange(10_000_000):07d}",
                    "public_key": "legacy",
                    "encrypted_private_key": "legacy",
                },
            )
            if r.status_code == 409 and r.json().get("error_code") == "INVALID_PHONE":
                continue
            break
        user_id = uuid.UUID(check(r)["id"])
        otp = await plant_known_otp(f"email-verification:{email}")
        check(await c.post("/auth/verify-email", json={"email": email, "otp": otp}))
        check(await c.post("/auth/login", json={"username": username, "password": PASSWORD}))

        keys = e2e.DeviceKeys.generate(user_id)
        global _argon2_sem
        if _argon2_sem is None:
            _argon2_sem = asyncio.Semaphore(ARGON2_PARALLEL)
        async with _argon2_sem:
            payload = await asyncio.to_thread(e2e.identity_publish_payload, keys, PASSWORD)
        check(await c.post("/crypto/identity", json=payload))
        return {"username": username, "password": PASSWORD, **keys.to_json()}
    finally:
        await c.aclose()


async def _pool_is_live(accounts: list[dict[str, Any]]) -> bool:
    if not accounts:
        return False
    c = client()
    try:
        r = await c.post(
            "/auth/login", json={"username": accounts[0]["username"], "password": PASSWORD}
        )
        return r.status_code == 200
    finally:
        await c.aclose()


async def cmd_accounts(args: argparse.Namespace) -> None:
    path = STATE / "accounts.json"
    accounts: list[dict[str, Any]] = []
    if path.exists():
        accounts = json.loads(path.read_text())["accounts"]
        if not await _pool_is_live(accounts):
            log("existing account pool is not in this database (volumes were reset); discarding")
            accounts = []
            (STATE / "history.json").unlink(missing_ok=True)
    missing = args.count - len(accounts)
    log(f"pool has {len(accounts)} accounts, creating {max(0, missing)}")
    sem = asyncio.Semaphore(CONCURRENCY)
    started = time.perf_counter()

    async def one(i: int) -> dict[str, Any]:
        async with sem:
            acc = await _register_one("u")
            if (i + 1) % 50 == 0:
                log(f"  {i + 1}/{missing} accounts ({time.perf_counter() - started:.0f}s)")
            return acc

    if missing > 0:
        accounts += await asyncio.gather(*(one(i) for i in range(missing)))
    STATE.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps({"created_at": time.time(), "accounts": accounts}))
    log(f"pool ready: {len(accounts)} accounts in {time.perf_counter() - started:.1f}s")


# --- topology -----------------------------------------------------------------------------------

def _load_accounts(n: int) -> list[dict[str, Any]]:
    accounts = json.loads((STATE / "accounts.json").read_text())["accounts"]
    if len(accounts) < n:
        raise SystemExit(f"need {n} accounts, pool has {len(accounts)}; run `accounts` first")
    return accounts[:n]


async def _create_chat(c: httpx.AsyncClient, member_ids: list[str], kind: str) -> str:
    """Create a chat as the logged-in owner `c` and enable encryption on it."""
    if kind == "private":
        data = check(await c.post("/chats/private", json={"target_user_id": member_ids[0]}))
    else:
        data = check(
            await c.post(
                "/chats/group",
                json={"title": f"bench {kind}", "description": "benchmark", "participant_ids": member_ids},
            )
        )
    chat_id = data["id"]
    r = await c.post(f"/crypto/chats/{chat_id}/enable")
    if r.status_code != 409:
        check(r)
    return chat_id


async def cmd_topology(args: argparse.Namespace) -> None:
    plan = plan_topology(args.users, args.kind, args.group_size)
    n_groups = sum(1 for e in plan if e["kind"] == "group")
    accounts = _load_accounts(args.users + args.spares * n_groups)
    users = accounts[: args.users]
    spare_pool = accounts[args.users:]
    log(f"creating {len(plan)} chats ({args.kind}, group size {args.group_size}) for {len(users)} users")
    sem = asyncio.Semaphore(CONCURRENCY)
    started = time.perf_counter()

    async def one(entry: dict[str, Any]) -> dict[str, Any]:
        async with sem:
            members = [users[i] for i in entry["members"]]
            c = await login(members[0])
            try:
                chat_id = await _create_chat(c, [m["user_id"] for m in members[1:]], entry["kind"])
            finally:
                await c.aclose()
            return {
                "chat_id": chat_id,
                "kind": entry["kind"],
                "owner": members[0]["user_id"],
                "members": [m["user_id"] for m in members],
            }

    chats = await asyncio.gather(*(one(e) for e in plan))
    group_chats = [c for c in chats if c["kind"] == "group"]
    for i, chat in enumerate(group_chats):
        chat["spares"] = [s["user_id"] for s in spare_pool[i * args.spares:(i + 1) * args.spares]]
    out = {
        "created_at": time.time(),
        "kind": args.kind,
        "group_size": args.group_size,
        "users": [u["user_id"] for u in users],
        "chats": chats,
    }
    path = Path(args.out)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(out))
    log(f"topology ready in {time.perf_counter() - started:.1f}s -> {path}")


# --- history ------------------------------------------------------------------------------------

async def _publish_chain(c: httpx.AsyncClient, keys: e2e.DeviceKeys, chat_id: str) -> e2e.OutboundChain:
    roster = check(await c.get(f"/crypto/chats/{chat_id}/roster"))
    outbound, payload = e2e.build_sender_key_upload(keys, uuid.UUID(chat_id), roster)
    check(await c.post(f"/crypto/chats/{chat_id}/epochs/{outbound.epoch}/sender-keys", json=payload), 201)
    return outbound


async def _mongo_bulk_insert(chat_id: str, sender_id: uuid.UUID, envelopes: list[dict[str, Any]]) -> None:
    """Direct insert of fully valid documents, built with the app's own MessageDocument.

    Only for history *volume*: the envelopes are real (sealed from a published chain, so every one
    of them opens), but they skip the HTTP send path, which this seed is not measuring.
    """
    from motor.motor_asyncio import AsyncIOMotorClient

    from app.core.config import settings
    from app.domains.messages.schemas.messages_schemas import ContentFormat, MessageDocument

    mongo = AsyncIOMotorClient(settings.MONGO_URL, uuidRepresentation="standard")
    coll = mongo[settings.MONGO_DB_NAME]["messages"]
    base = datetime.now(timezone.utc) - timedelta(seconds=len(envelopes))
    batch: list[dict[str, Any]] = []
    try:
        for i, env in enumerate(envelopes):
            doc = MessageDocument(
                chat_id=uuid.UUID(chat_id),
                sender_id=sender_id,
                envelope=env,
                content_format=ContentFormat.SENDER_KEYS_V1,
                created_at=base + timedelta(seconds=i),
            )
            d = doc.model_dump(mode="json")
            d["chat_id"] = doc.chat_id
            d["sender_id"] = doc.sender_id
            d["created_at"] = doc.created_at
            d.pop("client_message_id", None)
            batch.append(d)
            if len(batch) >= 5000:
                await coll.insert_many(batch, ordered=True)
                batch = []
        if batch:
            await coll.insert_many(batch, ordered=True)
    finally:
        mongo.close()


async def cmd_history(args: argparse.Namespace) -> None:
    # Dedicated accounts, not taken from the shared pool: otherwise every scenario user that
    # happened to be a history reader would also carry 500 extra chats.
    log(f"registering {args.readers + 1} dedicated history accounts")
    sem = asyncio.Semaphore(CONCURRENCY)

    async def reg() -> dict[str, Any]:
        async with sem:
            return await _register_one("h")

    accounts = await asyncio.gather(*(reg() for _ in range(args.readers + 1)))
    owner, readers = accounts[0], accounts[1:]
    keys = e2e.DeviceKeys.from_json(owner)
    started = time.perf_counter()

    reader_ids = [r["user_id"] for r in readers]
    c = await login(owner)
    try:
        big_chat = await _create_chat(c, reader_ids, "group")
        outbound = await _publish_chain(c, keys, big_chat)
        log(f"sealing {args.messages} messages for chat {big_chat} ({args.method})")
        if args.method == "mongo":
            envelopes = [
                e2e.seal(outbound, keys.user_id, e2e.make_plaintext(args.size, sent_at=0.0))
                for _ in range(args.messages)
            ]
            await _mongo_bulk_insert(big_chat, keys.user_id, envelopes)
        else:
            sem = asyncio.Semaphore(CONCURRENCY)

            async def send() -> None:
                env = e2e.seal(outbound, keys.user_id, e2e.make_plaintext(args.size, sent_at=0.0))
                async with sem:
                    check(await c.post("/messages/", json={"chat_id": big_chat, "envelope": env}), 201)

            for start in range(0, args.messages, 1000):
                await asyncio.gather(*(send() for _ in range(min(1000, args.messages - start))))
                log(f"  {min(start + 1000, args.messages)}/{args.messages}")
        log(f"history chat seeded in {time.perf_counter() - started:.1f}s; creating {args.chats} side chats")

        sem = asyncio.Semaphore(CONCURRENCY)

        async def side_chat(i: int) -> None:
            async with sem:
                cid = await _create_chat(c, reader_ids, "group")
                ob = await _publish_chain(c, keys, cid)
                env = e2e.seal(ob, keys.user_id, e2e.make_plaintext(100, sent_at=0.0))
                check(await c.post("/messages/", json={"chat_id": cid, "envelope": env}), 201)
                if (i + 1) % 50 == 0:
                    log(f"  {i + 1}/{args.chats} side chats")

        await asyncio.gather(*(side_chat(i) for i in range(args.chats)))

        # Sample of real ids for `messages/around` and deep-paging cursors.
        reader = await login(readers[0])
        try:
            ids: list[str] = []
            before = None
            pages = 0
            while pages < args.sample_pages:
                q = {"limit": 100}
                if before:
                    q["before_id"] = before
                page = check(await reader.get(f"/chats/{big_chat}/messages", params=q))
                if not page:
                    break
                ids.extend(m["_id"] if "_id" in m else m["id"] for m in page[::10])
                before = page[-1]["_id"] if "_id" in page[-1] else page[-1]["id"]
                pages += 1
        finally:
            await reader.aclose()
    finally:
        await c.aclose()

    out = {
        "created_at": time.time(),
        "big_chat": big_chat,
        "messages": args.messages,
        "side_chats": args.chats,
        "owner": owner["user_id"],
        "readers": [r["user_id"] for r in readers],
        "accounts": accounts,
        "sample_message_ids": ids,
    }
    path = STATE / "history.json"
    path.write_text(json.dumps(out))
    log(f"history seed complete in {time.perf_counter() - started:.1f}s -> {path}")


# --- server-side snapshot -----------------------------------------------------------------------

async def cmd_snapshot(args: argparse.Namespace) -> None:
    from motor.motor_asyncio import AsyncIOMotorClient
    from redis.asyncio import Redis
    from sqlalchemy import text
    from sqlalchemy.ext.asyncio import create_async_engine

    from app.core.config import settings

    out: dict[str, Any] = {"phase": args.phase, "ts": time.time()}
    mongo = AsyncIOMotorClient(settings.MONGO_URL, uuidRepresentation="standard")
    db = mongo[settings.MONGO_DB_NAME]
    try:
        status = await db.command("serverStatus")
        out["mongo_opcounters"] = status.get("opcounters", {})
        out["mongo_connections"] = status.get("connections", {})
        out["mongo_messages_count"] = await db["messages"].estimated_document_count()
        if args.phase == "before":
            await db.command({"profile": 0})
            await db["system.profile"].drop()
            await db.command({"profile": 1, "slowms": args.slowms})
        else:
            cursor = db["system.profile"].find({}, {"op": 1, "ns": 1, "millis": 1, "planSummary": 1,
                                                    "command": 1, "docsExamined": 1, "nreturned": 1})
            ops = await cursor.sort("millis", -1).to_list(length=args.top)
            out["mongo_slow_ops_count"] = await db["system.profile"].count_documents({})
            out["mongo_slow_ops"] = [
                {
                    "op": o.get("op"),
                    "ns": o.get("ns"),
                    "millis": o.get("millis"),
                    "plan": o.get("planSummary"),
                    "docs_examined": o.get("docsExamined"),
                    "nreturned": o.get("nreturned"),
                    "command": json.dumps(o.get("command", {}), default=str)[:300],
                }
                for o in ops
            ]
            await db.command({"profile": 0})
    except Exception as exc:  # best effort: a snapshot must never fail a run
        out["mongo_error"] = repr(exc)
    finally:
        mongo.close()

    engine = create_async_engine(settings.DATABASE_URL)
    try:
        async with engine.connect() as conn:
            row = (await conn.execute(text(
                "select xact_commit, xact_rollback, blks_read, blks_hit, tup_returned, tup_fetched,"
                " tup_inserted, tup_updated, tup_deleted, deadlocks, temp_bytes"
                " from pg_stat_database where datname = current_database()"
            ))).mappings().first()
            out["pg_database"] = dict(row) if row else {}
            rows = (await conn.execute(text(
                "select relname, seq_scan, seq_tup_read, idx_scan, n_live_tup"
                " from pg_stat_user_tables order by seq_tup_read desc limit 15"
            ))).mappings().all()
            out["pg_tables"] = [dict(r) for r in rows]
            out["pg_connections"] = (await conn.execute(text(
                "select count(*) from pg_stat_activity where datname = current_database()"
            ))).scalar()
    except Exception as exc:
        out["pg_error"] = repr(exc)
    finally:
        await engine.dispose()

    for name, url in (("redis", settings.REDIS_URL), ("redis_events", settings.EVENTS_REDIS_URL)):
        r = Redis.from_url(url, decode_responses=True)
        try:
            info = await r.info()
            keep = ("used_memory", "connected_clients", "total_commands_processed",
                    "instantaneous_ops_per_sec", "pubsub_channels", "evicted_keys", "rejected_connections")
            out[name] = {k: info.get(k) for k in keep}
        except Exception as exc:
            out[f"{name}_error"] = repr(exc)
        finally:
            await r.aclose()

    Path(args.out).parent.mkdir(parents=True, exist_ok=True)
    Path(args.out).write_text(json.dumps(out, indent=2, default=str))
    log(f"snapshot ({args.phase}) -> {args.out}")


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = p.add_subparsers(dest="command", required=True)

    a = sub.add_parser("accounts")
    a.add_argument("--count", type=int, required=True)

    t = sub.add_parser("topology")
    t.add_argument("--users", type=int, required=True)
    t.add_argument("--kind", choices=["private", "group", "mixed"], default="private")
    t.add_argument("--group-size", type=int, default=10)
    t.add_argument("--spares", type=int, default=0, help="extra accounts per group, for rotation")
    t.add_argument("--out", required=True)

    h = sub.add_parser("history")
    h.add_argument("--messages", type=int, default=100_000)
    h.add_argument("--chats", type=int, default=500)
    h.add_argument("--readers", type=int, default=20)
    h.add_argument("--size", type=int, default=200, help="plaintext bytes per seeded message")
    h.add_argument("--method", choices=["mongo", "api"], default="mongo")
    h.add_argument("--sample-pages", type=int, default=50)

    s = sub.add_parser("snapshot")
    s.add_argument("--phase", choices=["before", "after"], required=True)
    s.add_argument("--out", required=True)
    s.add_argument("--slowms", type=int, default=50)
    s.add_argument("--top", type=int, default=30)
    return p


def main() -> None:
    args = build_parser().parse_args()
    handler = {
        "accounts": cmd_accounts,
        "topology": cmd_topology,
        "history": cmd_history,
        "snapshot": cmd_snapshot,
    }[args.command]
    asyncio.run(handler(args))


if __name__ == "__main__":
    main()
