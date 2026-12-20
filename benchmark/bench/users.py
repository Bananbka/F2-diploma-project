"""Locust virtual users. Every one of them is a complete E2E client.

* `ChatUser`    scenarios delivery / ramp / soak / spike / fanout / payload
* `IdleWsUser`  scenario idle (held sockets, heartbeat, optional reconnect storm)
* `HistoryUser` scenario history (paging, around, chat list on a seeded database)

Accounts come from the seeder's pool (`.state/accounts.json`, created inside the bench API
container). Each user logs in over HTTP, keeps its cookies, and holds the device's private keys.
"""

from __future__ import annotations

import json
import random
import threading
import time
import uuid
from itertools import count
from typing import Any

import gevent
from gevent.lock import Semaphore
from locust import HttpUser, between, constant, constant_pacing, task

from bench import e2e
from bench.client import ApiClient, ApiError, WsConnection
from bench.config import BenchConfig, size_label
from bench.metrics import DeliveryTracker, RotationTracker, SampleWriter, fire

CFG = BenchConfig()
TRACKER = DeliveryTracker(timeout=CFG.delivery_timeout)
ROTATION = RotationTracker()
SAMPLES = SampleWriter.get(CFG.run_dir)


class AccountPool:
    """Hands out distinct accounts to users, also across worker processes.

    Process `w` of `W` takes indices w, w+W, w+2W, ... of the ordered list, so no two workers ever
    log in as the same account without having to talk to each other.
    """

    _lock = threading.Lock()
    _accounts: dict[str, dict[str, Any]] | None = None
    _counters: dict[str, count] = {}

    @classmethod
    def accounts(cls) -> dict[str, dict[str, Any]]:
        if cls._accounts is None:
            data = json.loads((CFG.state_dir / "accounts.json").read_text())
            cls._accounts = {a["user_id"]: a for a in data["accounts"]}
        return cls._accounts

    @classmethod
    def claim(cls, ordered_ids: list[str], key: str, worker_index: int) -> dict[str, Any]:
        with cls._lock:
            local = next(cls._counters.setdefault(key, count()))
        idx = max(0, worker_index) + max(1, CFG.workers) * local
        if idx >= len(ordered_ids):
            raise RuntimeError(
                f"more users than seeded accounts for '{key}' ({len(ordered_ids)}); seed more"
            )
        return cls.accounts()[ordered_ids[idx]]


def _load_topology() -> dict[str, Any]:
    return json.loads(CFG.topology.read_text())


class BenchUser(HttpUser):
    abstract = True
    host = CFG.host

    def on_start(self) -> None:
        self.ws: WsConnection | None = None
        self._greenlets: list[gevent.Greenlet] = []
        self.api = ApiClient(self.client, CFG)
        self.account = self.claim_account()
        self.user_id = self.account["user_id"]
        self.keys = e2e.DeviceKeys.from_json(self.account)
        self.login()
        self._greenlets.append(gevent.spawn(self._refresh_loop))

    def claim_account(self) -> dict[str, Any]:
        raise NotImplementedError

    @property
    def worker_index(self) -> int:
        return int(getattr(self.environment.runner, "worker_index", 0) or 0)

    def login(self) -> None:
        self.api.call(
            "POST", "/auth/login", name="/auth/login",
            json={"username": self.account["username"], "password": self.account["password"]},
        )

    def _refresh_loop(self) -> None:
        # Access tokens live 30 minutes; soak runs outlast that. The server closes a socket whose
        # token expired (4401) and the reconnect then picks up the refreshed cookie.
        while True:
            gevent.sleep(CFG.token_refresh)
            try:
                self.api.call("POST", "/auth/refresh", name="/auth/refresh")
            except ApiError:
                try:
                    self.login()
                except ApiError:
                    pass

    def open_ws(self) -> None:
        self.ws = WsConnection(CFG, self.api.access_cookie, self.on_ws_event, self._on_ws_connect)
        if self.ws.connect():
            TRACKER.online.add(self.user_id)

    def _on_ws_connect(self, ms: float, reconnect: bool, exc: BaseException | None) -> None:
        name = "ws reconnect" if reconnect else "ws connect"
        fire(self.environment, name, ms, request_type="WSCONN", exception=exc)
        SAMPLES.add("ws_connect", name, ms, ok=exc is None)
        if exc is None:
            TRACKER.online.add(self.user_id)

    def on_ws_event(self, event: dict[str, Any], received: float) -> None:
        pass

    def on_stop(self) -> None:
        TRACKER.online.discard(getattr(self, "user_id", ""))
        if getattr(self, "ws", None) is not None:
            self.ws.close()
        for g in getattr(self, "_greenlets", []):
            g.kill(block=False)
        SAMPLES.flush()


class ChatUser(BenchUser):
    """Sends sealed messages into its chats at a fixed pace and measures delivery to the others."""

    wait_time = constant_pacing(CFG.send_interval)

    def claim_account(self) -> dict[str, Any]:
        topo = _load_topology()
        account = AccountPool.claim(topo["users"], "topology", self.worker_index)
        me = account["user_id"]
        self.chats = [c for c in topo["chats"] if me in c["members"]]
        self.chat_by_id = {c["chat_id"]: c for c in self.chats}
        self._next_chat = 0
        return account

    def on_start(self) -> None:
        super().on_start()
        self.outbound: dict[str, e2e.OutboundChain] = {}
        self.inbound = e2e.InboundKeys(self.keys)
        self.signing_publics: dict[str, dict[uuid.UUID, bytes]] = {}
        self._chain_locks: dict[str, Semaphore] = {}
        self.open_ws()
        TRACKER.start(self.environment, SAMPLES)
        if CFG.rotate_every > 0:
            for chat in self.chats:
                if chat["kind"] == "group" and chat["owner"] == self.user_id and chat.get("spares"):
                    self._greenlets.append(gevent.spawn(self._rotation_loop, chat))

    # --- labels -----------------------------------------------------------------------------

    def chat_label(self, chat: dict[str, Any]) -> str:
        if chat["kind"] == "private":
            return "private"
        return f"group{len(chat['members'])}"

    def payload_label(self) -> str:
        if CFG.attach_size:
            return f"attach {size_label(CFG.attach_size)}"
        return size_label(CFG.text_size)

    def metric_name(self, prefix: str, chat: dict[str, Any]) -> str:
        if CFG.scenario == "payload":
            return f"{prefix} [{self.payload_label()}]"
        return f"{prefix} [{self.chat_label(chat)}]"

    # --- sending ----------------------------------------------------------------------------

    def ensure_outbound(self, chat_id: str) -> e2e.OutboundChain:
        # One publish per (chat, epoch): the send task and a rekey greenlet can race here, and the
        # server allows a single distribution per device per epoch.
        lock = self._chain_locks.setdefault(chat_id, Semaphore())
        with lock:
            ob = self.outbound.get(chat_id)
            if ob is not None:
                return ob
            return self._publish_chain(chat_id)

    def _publish_chain(self, chat_id: str) -> e2e.OutboundChain:
        _, roster = self.api.call("GET", f"/crypto/chats/{chat_id}/roster", name="GET /crypto/chats/[id]/roster")
        self.signing_publics[chat_id] = e2e.roster_signing_publics(roster)
        t0 = time.perf_counter()
        ob, payload = e2e.build_sender_key_upload(self.keys, uuid.UUID(chat_id), roster, verify=CFG.verify_roster)
        SAMPLES.add("client_wrap", f"wrap x{len(roster['members'])}", (time.perf_counter() - t0) * 1000.0,
                    group_size=len(roster["members"]))
        self.api.call(
            "POST", f"/crypto/chats/{chat_id}/epochs/{ob.epoch}/sender-keys",
            name="POST /crypto/chats/[id]/epochs/[e]/sender-keys", json=payload,
        )
        self.outbound[chat_id] = ob
        return ob

    @task
    def send(self) -> None:
        if not self.chats:
            return
        chat = self.chats[self._next_chat % len(self.chats)]
        self._next_chat += 1
        chat_id = chat["chat_id"]
        for attempt in range(2):
            try:
                self._send_once(chat)
                return
            except ApiError as exc:
                # Rotated under us (or the chain was not published yet): re-key and retry once,
                # exactly as MessageService does on EPOCH_STALE.
                if exc.code in ("EPOCH_STALE", "SENDER_KEY_MISSING") and attempt == 0:
                    self.outbound.pop(chat_id, None)
                    continue
                return

    def _send_once(self, chat: dict[str, Any]) -> None:
        chat_id = chat["chat_id"]
        ob = self.ensure_outbound(chat_id)
        attachments = None
        keys = None
        upload_started = None
        if CFG.attach_size:
            upload_started = time.time()
            # "50MB" means the server's 50 MiB cap, which must hold the encrypted blob.
            size = min(CFG.attach_size, e2e.MAX_UPLOAD_BYTES - e2e.ATTACHMENT_OVERHEAD)
            data = random.randbytes(size)
            blob, key = e2e.encrypt_attachment(data)
            _, up = self.api.call(
                "POST", "/files/upload", name=f"POST /files/upload [{size_label(CFG.attach_size)}]",
                files={"file": ("bench.bin", blob, "application/octet-stream")},
                data={"category": "message"},
            )
            attachments = [{**up, "kind": "file"}]
            keys = [{"url": up["url"], "key": key}]
        sent_at = time.time()
        plaintext = e2e.make_plaintext(CFG.text_size, sent_at=sent_at, attachment_keys=keys)
        if upload_started is not None:
            doc = json.loads(plaintext)
            doc["bench"]["tu"] = upload_started
            plaintext = json.dumps(doc, separators=(",", ":")).encode()
        envelope = e2e.seal(ob, uuid.UUID(self.user_id), plaintext)
        name = self.metric_name("deliver", chat)
        recipients = set(chat["members"]) - {self.user_id}
        key = (chat_id, envelope["skid"], envelope["idx"])
        TRACKER.register(key, name, recipients, sent_at)
        body: dict[str, Any] = {"chat_id": chat_id, "envelope": envelope, "client_message_id": str(uuid.uuid4())}
        if attachments:
            body["attachments"] = attachments
        try:
            self.api.call("POST", "/messages/", name=self.metric_name("POST /messages", chat), json=body,
                          allow_codes=("EPOCH_STALE", "SENDER_KEY_MISSING"))
        except ApiError as exc:
            TRACKER.pending.pop(key, None)
            if exc.code in ("EPOCH_STALE", "SENDER_KEY_MISSING"):
                SAMPLES.add("send_retry", exc.code, 0.0, kind=chat["kind"], group_size=len(chat["members"]))
            raise
        SAMPLES.add("send", name, (time.time() - sent_at) * 1000.0, kind=chat["kind"],
                    group_size=len(chat["members"]), payload_bytes=len(plaintext))

    # --- receiving --------------------------------------------------------------------------

    def on_ws_event(self, event: dict[str, Any], received: float) -> None:
        etype = event.get("event_type")
        if etype == "new_message":
            self._on_message(event.get("payload") or {}, received)
        elif etype == "key_epoch_started":
            self._on_epoch(str(event.get("chat_id")), int((event.get("payload") or {}).get("epoch", 0)), received)

    def _on_message(self, msg: dict[str, Any], received: float) -> None:
        sender = str(msg.get("sender_id"))
        chat_id = str(msg.get("chat_id"))
        envelope = msg.get("envelope")
        chat = self.chat_by_id.get(chat_id)
        if sender == self.user_id or envelope is None or chat is None:
            return
        if not self.inbound.has(uuid.UUID(chat_id), uuid.UUID(str(envelope["skid"]))):
            gevent.spawn(self._fetch_and_open, chat, msg, received)
            return
        self._open_and_report(chat, msg, received, False)

    def _fetch_and_open(self, chat: dict[str, Any], msg: dict[str, Any], received: float) -> None:
        chat_id = chat["chat_id"]
        try:
            if chat_id not in self.signing_publics:
                _, roster = self.api.call("GET", f"/crypto/chats/{chat_id}/roster", name="GET /crypto/chats/[id]/roster")
                self.signing_publics[chat_id] = e2e.roster_signing_publics(roster)
            _, keys = self.api.call("GET", f"/crypto/chats/{chat_id}/keys", name="GET /crypto/chats/[id]/keys")
            added = self.inbound.ingest(uuid.UUID(chat_id), keys, self.signing_publics[chat_id])
            if not added and not self.inbound.has(uuid.UUID(chat_id), uuid.UUID(str(msg["envelope"]["skid"]))):
                # A sender that joined the roster after our last fetch: refresh signing keys once.
                _, roster = self.api.call("GET", f"/crypto/chats/{chat_id}/roster", name="GET /crypto/chats/[id]/roster")
                self.signing_publics[chat_id] = e2e.roster_signing_publics(roster)
                self.inbound.ingest(uuid.UUID(chat_id), keys, self.signing_publics[chat_id])
        except ApiError:
            return
        self._open_and_report(chat, msg, received, True)

    def _open_and_report(self, chat: dict[str, Any], msg: dict[str, Any], received: float, fetched: bool) -> None:
        envelope = msg["envelope"]
        chat_id = chat["chat_id"]
        name = self.metric_name("deliver", chat)
        key = (chat_id, str(envelope["skid"]), int(envelope["idx"]))
        t0 = time.perf_counter()
        try:
            plain = e2e.parse_plaintext(
                self.inbound.open(uuid.UUID(chat_id), uuid.UUID(str(msg["sender_id"])), envelope)
            )
        except Exception as exc:  # KeyUnavailable, InvalidSignature, InvalidTag
            fire(self.environment, f"{name} (undecryptable)", 0.0, exception=exc)
            SAMPLES.add("deliver", name, 0.0, ok=False, extra=type(exc).__name__)
            return
        decrypt_ms = (time.perf_counter() - t0) * 1000.0
        TRACKER.ack(key, self.user_id)
        sent_at = float(plain.get("bench", {}).get("t", 0.0))
        latency = max(0.0, (received - sent_at) * 1000.0)
        group_size = len(chat["members"])
        if fetched:
            # The first message of each sender chain needs a key fetch; it is reported separately so
            # the steady-state delivery percentiles are not skewed by one-off setup.
            fire(self.environment, f"{name} (first, key fetch)", latency)
            SAMPLES.add("deliver_first", name, latency, kind=chat["kind"], group_size=group_size)
        else:
            fire(self.environment, name, latency, length=len(envelope.get("ct", "")))
            SAMPLES.add("deliver", name, latency, kind=chat["kind"], group_size=group_size,
                        payload_bytes=CFG.attach_size or CFG.text_size)
        SAMPLES.add("decrypt", name, decrypt_ms, group_size=group_size)
        if msg.get("attachments") and plain.get("attachmentKeys"):
            gevent.spawn(self._download_attachment, chat, msg, plain)

    def _download_attachment(self, chat: dict[str, Any], msg: dict[str, Any], plain: dict[str, Any]) -> None:
        att = msg["attachments"][0]
        key = next((k["key"] for k in plain["attachmentKeys"] if k["url"] == att["url"]), None)
        object_key = att["url"].rsplit("/", 1)[-1]
        label = size_label(CFG.attach_size)
        try:
            blob = self.api.raw_get(
                f"/files/attachments/{chat['chat_id']}/{object_key}", name=f"GET /files/attachments [{label}]"
            )
            data = e2e.decrypt_attachment(blob, key or "")
        except Exception as exc:
            fire(self.environment, f"attachment e2e [{label}]", 0.0, exception=exc)
            return
        started = float(plain.get("bench", {}).get("tu", plain.get("bench", {}).get("t", 0.0)))
        ms = (time.time() - started) * 1000.0
        fire(self.environment, f"attachment e2e [{label}]", ms, length=len(data))
        SAMPLES.add("attachment_e2e", f"attachment e2e [{label}]", ms, payload_bytes=len(data))

    # --- rotation (fan-out scenario) --------------------------------------------------------

    def _on_epoch(self, chat_id: str, epoch: int, received: float) -> None:
        chat = self.chat_by_id.get(chat_id)
        if chat is None:
            return
        self.outbound.pop(chat_id, None)
        ROTATION.epoch_seen(chat_id, epoch)
        if CFG.rotate_every > 0:
            gevent.spawn(self._rekey, chat, epoch, received)

    def _rekey(self, chat: dict[str, Any], epoch: int, received: float) -> None:
        """Publish a chain for the new epoch right away, i.e. become able to send again."""
        name = f"rekey [{self.chat_label(chat)}]"
        try:
            self.ensure_outbound(chat["chat_id"])
        except ApiError as exc:
            fire(self.environment, name, (time.time() - received) * 1000.0, exception=exc)
            return
        ms = (time.time() - received) * 1000.0
        fire(self.environment, name, ms)
        SAMPLES.add("rekey", name, ms, group_size=len(chat["members"]))
        done = ROTATION.member_ready(chat["chat_id"], epoch, self.user_id)
        if done is not None:
            all_name, all_ms = done
            fire(self.environment, all_name, all_ms)
            SAMPLES.add("rotation_all_ready", all_name, all_ms, group_size=len(chat["members"]))

    def _rotation_loop(self, chat: dict[str, Any]) -> None:
        """Owner: alternately add and remove a spare account; each change opens a new epoch."""
        spare = chat["spares"][0]
        added = False
        while True:
            gevent.sleep(CFG.rotate_every)
            members_online = (set(chat["members"]) & TRACKER.online)
            ROTATION.begin(chat["chat_id"], members_online, f"rotation all-ready [{self.chat_label(chat)}]")
            endpoint = "delete-participants" if added else "add-participants"
            try:
                self.api.call(
                    "POST", f"/chats/{chat['chat_id']}/{endpoint}",
                    name=f"POST /chats/[id]/{endpoint} [{self.chat_label(chat)}]",
                    json={"user_ids": [spare]},
                )
                added = not added
            except ApiError:
                ROTATION.started.pop(chat["chat_id"], None)


class IdleWsUser(BenchUser):
    """Holds one socket open with a ping heartbeat. Optionally drops it in synchronised storms."""

    wait_time = constant(3600)

    def claim_account(self) -> dict[str, Any]:
        data = json.loads((CFG.state_dir / "accounts.json").read_text())
        ids = [a["user_id"] for a in data["accounts"]]
        return AccountPool.claim(ids, "accounts", self.worker_index)

    def on_start(self) -> None:
        super().on_start()
        self.open_ws()
        if CFG.storm_every > 0:
            self._greenlets.append(gevent.spawn(self._storm_loop))

    def _storm_loop(self) -> None:
        # Wall-clock aligned, so every user in every worker process drops at the same instant.
        while True:
            now = time.time()
            gevent.sleep(CFG.storm_every - (now % CFG.storm_every))
            if self.ws is not None:
                self.ws.drop()

    @task
    def idle(self) -> None:
        pass


class HistoryUser(BenchUser):
    """Reads a seeded history: newest page, deep paging, `around`, and a 500-chat list."""

    wait_time = between(CFG.history_wait_min, CFG.history_wait_max)

    def claim_account(self) -> dict[str, Any]:
        self.history = json.loads((CFG.state_dir / "history.json").read_text())
        readers = self.history["readers"]
        with AccountPool._lock:
            n = next(AccountPool._counters.setdefault("history", count()))
        # Readers are shared round-robin: many virtual users per reader account is fine here.
        idx = (self.worker_index + max(1, CFG.workers) * n) % len(readers)
        by_id = {a["user_id"]: a for a in self.history["accounts"]}
        return by_id[readers[idx]]

    @property
    def chat(self) -> str:
        return self.history["big_chat"]

    @task(4)
    def newest_page(self) -> None:
        self.api.call("GET", f"/chats/{self.chat}/messages", name="history: newest page (50)", params={"limit": 50})

    @task(2)
    def deep_paging(self) -> None:
        ids = self.history["sample_message_ids"]
        if not ids:
            return
        before = random.choice(ids)
        for _ in range(CFG.history_deep_pages):
            _, page = self.api.call(
                "GET", f"/chats/{self.chat}/messages", name="history: page before_id (100)",
                params={"limit": 100, "before_id": before},
            )
            if not page:
                return
            last = page[-1]
            before = last.get("_id") or last.get("id")

    @task(2)
    def around(self) -> None:
        ids = self.history["sample_message_ids"]
        if ids:
            self.api.call(
                "GET", f"/chats/{self.chat}/messages/around/{random.choice(ids)}",
                name="history: around (50)", params={"limit": 50},
            )

    @task(3)
    def chat_list(self) -> None:
        self.api.call("GET", "/chats/", name="chats: list first page (20)", params={"limit": 20, "offset": 0})

    @task(1)
    def chat_list_deep(self) -> None:
        offset = random.randrange(0, max(1, int(self.history.get("side_chats", 500))))
        self.api.call("GET", "/chats/", name="chats: list random offset (100)", params={"limit": 100, "offset": offset})
