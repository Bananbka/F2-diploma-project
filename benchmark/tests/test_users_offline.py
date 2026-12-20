"""ChatUser's send/receive loop against an in-memory fake of the API (no server, no sockets).

Two virtual users share a private chat. The sender publishes a chain and posts a sealed message;
the fake server checks the envelope exactly as `_validate_envelope` does (current epoch, known
sender key owned by the caller, signature) and the recipient gets the `new_message` event, fetches
its grant, decrypts, and reports a `deliver [...]` sample.
"""

import time
import uuid

import gevent
import pytest
from locust.env import Environment

from bench import e2e
from bench import refcrypto as ref
from bench.client import ApiError
from bench.users import ChatUser


class FakeServer:
    def __init__(self, members: list[e2e.DeviceKeys], chat_id: str) -> None:
        self.members = {str(m.user_id): m for m in members}
        self.chat_id = chat_id
        self.epoch = 1
        self.distributions: list[dict] = []
        self.messages: list[dict] = []

    def roster(self) -> dict:
        entries = [{
            "user_id": str(m.user_id), "device_id": str(m.device_id), "identity_key_id": str(uuid.uuid4()),
            "identity_public_key": ref.b64u_encode(m.bundle.identity_public),
            "signing_public_key": ref.b64u_encode(m.bundle.signing_public),
            "identity_key_signature": ref.b64u_encode(m.bundle.identity_key_signature),
            "signed_prekey_public": None, "signed_prekey_signature": None,
        } for m in self.members.values()]
        return {"chat_id": self.chat_id, "current_epoch": self.epoch,
                "member_set_hash": ref.compute_member_set_hash(entries), "members": entries}


class FakeApi:
    def __init__(self, server: FakeServer, me: e2e.DeviceKeys) -> None:
        self.server, self.me = server, me

    def call(self, method, path, *, name=None, json=None, **_kw):
        s = self.server
        if path.endswith("/roster"):
            return 200, s.roster()
        if "/sender-keys" in path:
            epoch = int(path.split("/epochs/")[1].split("/")[0])
            s.distributions.append({**json, "epoch": epoch, "sender_user_id": str(self.me.user_id)})
            return 201, {}
        if path.endswith("/keys"):
            dists = []
            for d in s.distributions:
                grant = next((g for g in d["grants"] if g["recipient_device_id"] == str(self.me.device_id)), None)
                dists.append({**{k: d[k] for k in ("epoch", "sender_user_id", "sender_device_id", "sender_key_id",
                                                   "algorithm", "signing_public_key", "chain_start_index", "signature")},
                              "grant": grant})
            return 200, {"current_epoch": s.epoch, "distributions": dists}
        if path == "/messages/":
            env = json["envelope"]
            if env["epoch"] != s.epoch:
                raise ApiError(409, "EPOCH_STALE", "")
            dist = next((d for d in s.distributions if d["sender_key_id"] == env["skid"] and d["epoch"] == s.epoch), None)
            if dist is None:
                raise ApiError(409, "SENDER_KEY_MISSING", "")
            assert dist["sender_user_id"] == str(self.me.user_id)
            assert ref.verify_envelope_signature(envelope=env, signing_public=ref.b64u_decode(dist["signing_public_key"]),
                                                 chat_id=uuid.UUID(s.chat_id), sender_id=self.me.user_id)
            msg = {"_id": uuid.uuid4().hex[:24], "chat_id": s.chat_id, "sender_id": str(self.me.user_id), "envelope": env}
            s.messages.append(msg)
            return 201, msg
        raise AssertionError(f"unexpected call {method} {path}")


def make_user(env: Environment, server: FakeServer, keys: e2e.DeviceKeys, chat: dict) -> ChatUser:
    u = ChatUser(env)
    u.api = FakeApi(server, keys)
    u.user_id, u.keys = str(keys.user_id), keys
    u.chats, u.chat_by_id, u._next_chat = [chat], {chat["chat_id"]: chat}, 0
    u.outbound, u.inbound, u.signing_publics, u._chain_locks = {}, e2e.InboundKeys(keys), {}, {}
    return u


@pytest.fixture
def pair():
    alice, bob = (e2e.DeviceKeys.generate(uuid.uuid4()) for _ in range(2))
    chat_id = str(uuid.uuid4())
    chat = {"chat_id": chat_id, "kind": "private", "owner": str(alice.user_id),
            "members": [str(alice.user_id), str(bob.user_id)]}
    server = FakeServer([alice, bob], chat_id)
    env = Environment(user_classes=[ChatUser], host="http://fake")
    events = []
    env.events.request.add_listener(lambda **kw: events.append(kw))
    return server, make_user(env, server, alice, chat), make_user(env, server, bob, chat), events


def test_send_receive_decrypt_and_report(pair):
    server, alice, bob, events = pair
    for _ in range(3):
        alice.send()
    assert len(server.messages) == 3 and len(server.distributions) == 1
    for m in server.messages:
        bob.on_ws_event({"event_type": "new_message", "chat_id": server.chat_id, "payload": m}, time.time())
        gevent.sleep(0.01)  # the first message triggers a key fetch in a greenlet
    names = [e["name"] for e in events if e["request_type"] == "WS"]
    assert names[0] == "deliver [private] (first, key fetch)"
    assert names[1:] == ["deliver [private]", "deliver [private]"]
    assert all(e["exception"] is None and 0 <= e["response_time"] < 5000 for e in events)
    # The sender ignores its own echo.
    alice.on_ws_event({"event_type": "new_message", "chat_id": server.chat_id, "payload": server.messages[0]}, time.time())
    assert len([e for e in events if e["request_type"] == "WS"]) == 3


def test_epoch_rotation_rekeys_and_retries(pair):
    server, alice, bob, events = pair
    alice.send()
    server.epoch = 2  # membership changed: the server now refuses epoch-1 envelopes
    alice.send()      # EPOCH_STALE -> drop chain -> republish for epoch 2 -> retry
    assert [m["envelope"]["epoch"] for m in server.messages] == [1, 2]
    assert [d["epoch"] for d in server.distributions] == [1, 2]
    alice._on_epoch(server.chat_id, 3, time.time())
    assert server.chat_id not in alice.outbound
