"""Retention tasks: expired invite links and long-revoked devices."""

import uuid
from datetime import datetime, timedelta, timezone

from app.domains.chats import tasks as chat_tasks
from app.domains.crypto import tasks as crypto_tasks
from tests.crypto.sealing import _client_state, send_sealed
from tests.crypto.test_epoch_api import _group_with
from tests.privacy.gdpr_support import execute, register_account, scalar

NOW = lambda: datetime.now(timezone.utc)  # noqa: E731


async def _link(chat_id, user_id, *, expires_at) -> uuid.UUID:
    link_id = uuid.uuid4()
    await execute(
        "INSERT INTO chat_invite_links (id, chat_id, created_by, token, expires_at, use_count) "
        "VALUES (:i, :c, :u, :t, :e, 0)",
        i=link_id, c=chat_id, u=user_id, t=f"retention-{uuid.uuid4().hex}", e=expires_at,
    )
    return link_id


async def _exists(table: str, row_id: uuid.UUID) -> bool:
    return bool(await scalar(f"SELECT count(*) FROM {table} WHERE id = :i", i=row_id))


async def test_invite_links_are_removed_thirty_days_after_they_expired():
    alice, alice_id, _ = await register_account()
    bob, bob_id, _ = await register_account()
    try:
        chat_id = await _group_with(alice, bob_id)
        long_gone = await _link(chat_id, alice_id, expires_at=NOW() - timedelta(days=45))
        recent = await _link(chat_id, alice_id, expires_at=NOW() - timedelta(days=10))
        live = await _link(chat_id, alice_id, expires_at=NOW() + timedelta(days=1))
        endless = await _link(chat_id, alice_id, expires_at=None)

        await chat_tasks._purge_expired_invite_links()

        assert not await _exists("chat_invite_links", long_gone)
        for kept in (recent, live, endless):
            assert await _exists("chat_invite_links", kept)
    finally:
        await alice.aclose()
        await bob.aclose()


async def _plain_device(user_id, *, revoked_days_ago: int | None) -> uuid.UUID:
    device_id = uuid.uuid4()
    revoked = None if revoked_days_ago is None else NOW() - timedelta(days=revoked_days_ago)
    await execute(
        "INSERT INTO user_devices (id, user_id, display_name, is_active, revoked_at) "
        "VALUES (:d, :u, 'x', :a, :r)",
        d=device_id, u=user_id, a=revoked is None, r=revoked,
    )
    return device_id


async def test_devices_revoked_ninety_days_ago_go_unless_they_published_a_sender_key():
    alice, alice_id, _ = await register_account()
    bob, bob_id, _ = await register_account()
    try:
        chat_id = await _group_with(alice, bob_id)
        assert (await send_sealed(alice, chat_id, "signed by this device")).status_code == 201
        signing_device = (await _client_state(alice)).device_id
        assert await scalar(
            "SELECT count(*) FROM sender_key_distributions WHERE sender_device_id = :d",
            d=signing_device,
        ) >= 1

        old_plain = await _plain_device(alice_id, revoked_days_ago=120)
        recent = await _plain_device(alice_id, revoked_days_ago=30)
        active = await _plain_device(alice_id, revoked_days_ago=None)
        await execute(
            "UPDATE user_devices SET is_active = false, revoked_at = :r WHERE id = :d",
            r=NOW() - timedelta(days=200), d=signing_device,
        )

        await crypto_tasks._purge_revoked_devices()

        assert not await _exists("user_devices", old_plain)
        assert await _exists("user_devices", recent)
        assert await _exists("user_devices", active)
        # Its distribution holds the signing key that verifies what it wrote, so the row stays.
        assert await _exists("user_devices", signing_device)
        assert await scalar(
            "SELECT count(*) FROM sender_key_distributions WHERE sender_device_id = :d",
            d=signing_device,
        ) >= 1
    finally:
        await alice.aclose()
        await bob.aclose()
