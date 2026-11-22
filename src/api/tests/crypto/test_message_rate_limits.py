"""Per-user message traffic limits (docs/rate-limits.md).

Plain fake requests with no bypass header, so the real tiers are exercised even though the
integration suite sends its own traffic with the test bypass on.
"""

import asyncio
import json
import time
import uuid

import httpx
import pytest
from redis.asyncio import Redis

from app.core.config import settings
from app.core.exceptions import AppException
from app.core.rate_limit import TEST_BYPASS_HEADER, enforce_user_tiers
from app.domains.messages.routes.messages_routes import send_tiers
from app.domains.messages.routes.ws_router import TokenBucket

from tests.crypto.test_epoch_api import _group_with
from tests.crypto.test_hardening import _ws
from tests.crypto.test_identity_api import BASE, _register_user


class _FakeRequest:
    def __init__(self, headers=None):
        self.headers = headers or {}


@pytest.fixture
async def redis():
    client = Redis.from_url(settings.REDIS_URL, decode_responses=True)
    try:
        yield client
    finally:
        await client.aclose()


@pytest.fixture(autouse=True)
def _limits_on():
    original = settings.RATE_LIMIT_ENABLED
    settings.RATE_LIMIT_ENABLED = True
    yield
    settings.RATE_LIMIT_ENABLED = original


async def _send(redis, user_id, request=None):
    await enforce_user_tiers(
        redis, request or _FakeRequest(), scope="message-send", user_id=user_id,
        tiers=send_tiers(), message="slow down",
    )


async def test_send_burst_trips_with_429_and_retry_after(redis):
    user = uuid.uuid4()
    for _ in range(settings.MSG_SEND_BURST_LIMIT):
        await _send(redis, user)

    with pytest.raises(AppException) as excinfo:
        await _send(redis, user)

    exc = excinfo.value
    assert exc.status_code == 429
    assert exc.error_code == "RATE_LIMITED"
    retry = exc.details["retry_after_seconds"]
    assert 1 <= retry <= settings.MSG_SEND_BURST_WINDOW
    assert exc.headers["Retry-After"] == str(retry)


async def test_send_limits_are_per_user(redis):
    noisy, quiet = uuid.uuid4(), uuid.uuid4()
    for _ in range(settings.MSG_SEND_BURST_LIMIT):
        await _send(redis, noisy)
    with pytest.raises(AppException):
        await _send(redis, noisy)

    await _send(redis, quiet)


async def test_send_recovers_after_the_window(redis):
    user = uuid.uuid4()
    for _ in range(settings.MSG_SEND_BURST_LIMIT):
        await _send(redis, user)
    with pytest.raises(AppException) as excinfo:
        await _send(redis, user)

    await asyncio.sleep(excinfo.value.details["retry_after_seconds"] + 0.2)
    await _send(redis, user)


async def test_sustained_tier_trips_when_the_burst_window_is_empty(redis):
    user = uuid.uuid4()
    window = settings.MSG_SEND_SUSTAINED_WINDOW
    key = f"ratelimit:message-send:sustained:{user}:{int(time.time()) // window}"
    await redis.set(key, settings.MSG_SEND_SUSTAINED_LIMIT, ex=window)
    try:
        with pytest.raises(AppException) as excinfo:
            await _send(redis, user)
        assert excinfo.value.status_code == 429
        assert excinfo.value.details["retry_after_seconds"] <= window
    finally:
        await redis.delete(key)


async def test_bypass_header_skips_tiers_only_when_token_matches(redis, monkeypatch):
    user = uuid.uuid4()
    monkeypatch.setattr(settings, "RATE_LIMIT_TEST_BYPASS_TOKEN", "secret")
    ok = _FakeRequest({TEST_BYPASS_HEADER: "secret"})
    for _ in range(settings.MSG_SEND_BURST_LIMIT + 5):
        await _send(redis, user, ok)

    wrong = _FakeRequest({TEST_BYPASS_HEADER: "guess"})
    with pytest.raises(AppException):
        for _ in range(settings.MSG_SEND_BURST_LIMIT + 1):
            await _send(redis, user, wrong)

    # With no token configured, a header that used to match does nothing.
    monkeypatch.setattr(settings, "RATE_LIMIT_TEST_BYPASS_TOKEN", None)
    with pytest.raises(AppException):
        await _send(redis, user, _FakeRequest({TEST_BYPASS_HEADER: "secret"}))


async def test_edit_and_reaction_tiers(redis):
    user = uuid.uuid4()
    cases = [
        ("message-edit", [("minute", settings.MSG_EDIT_LIMIT, settings.MSG_EDIT_WINDOW)]),
        (
            "message-reaction",
            [("burst", settings.MSG_REACTION_BURST_LIMIT, settings.MSG_REACTION_BURST_WINDOW)],
        ),
    ]
    for scope, tiers in cases:
        for _ in range(tiers[0][1]):
            await enforce_user_tiers(
                redis, _FakeRequest(), scope=scope, user_id=user, tiers=tiers, message="x"
            )
        with pytest.raises(AppException) as excinfo:
            await enforce_user_tiers(
                redis, _FakeRequest(), scope=scope, user_id=user, tiers=tiers, message="x"
            )
        assert excinfo.value.status_code == 429
        assert excinfo.value.headers["Retry-After"]


async def test_delete_endpoint_returns_429_with_retry_after_over_http():
    client, _ = await _register_user()
    # Same session, but without the bypass header, so the real limit applies.
    plain = httpx.AsyncClient(base_url=BASE, timeout=30.0, cookies=client.cookies)
    try:
        assert TEST_BYPASS_HEADER not in plain.headers
        last = None
        for _ in range(settings.MSG_DELETE_LIMIT + 1):
            last = await plain.delete("/messages/" + "0" * 24)
        assert last.status_code == 429, last.text
        body = last.json()
        assert body["error_code"] == "RATE_LIMITED"
        assert body["details"]["retry_after_seconds"] >= 1
        assert last.headers["Retry-After"] == str(body["details"]["retry_after_seconds"])
    finally:
        await plain.aclose()
        await client.aclose()


def test_token_bucket_allows_only_the_typing_burst_at_once():
    bucket = TokenBucket(settings.WS_TYPING_BURST, settings.WS_TYPING_PER_SECOND)
    assert sum(bucket.allow() for _ in range(50)) == settings.WS_TYPING_BURST


async def test_ws_typing_flood_is_throttled_and_socket_stays_open():
    alice, _ = await _register_user()
    bob, bob_id = await _register_user()
    try:
        chat_id = await _group_with(alice, bob_id)
        async with _ws(alice) as a_socket, _ws(bob) as b_socket:
            await asyncio.sleep(0.5)
            frame = json.dumps(
                {"event_type": "typing_start", "chat_id": str(chat_id), "payload": {}}
            )
            for _ in range(20):
                await a_socket.send(frame)

            relayed = 0
            try:
                while True:
                    f = json.loads(await asyncio.wait_for(b_socket.recv(), 1.5))
                    relayed += f["event_type"] == "typing_start"
            except asyncio.TimeoutError:
                pass
            assert 1 <= relayed <= settings.WS_TYPING_BURST + 2

            # Dropped, not disconnected: the socket still works once the bucket refills.
            await asyncio.sleep(1.2)
            await a_socket.send(frame)
            f = json.loads(await asyncio.wait_for(b_socket.recv(), 3))
            assert f["event_type"] == "typing_start"
    finally:
        await alice.aclose()
        await bob.aclose()
