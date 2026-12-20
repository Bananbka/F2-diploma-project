"""Per-user chat archive (`POST/DELETE /chats/{id}/archive`) and pin order (`PUT /chats/pinned-order`).

Both are one member's private arrangement of their own list, so the isolation tests matter most:
whatever alice does, bob's view must not move. Talks to the running API over HTTP and, for the
event tests, over a real WebSocket.
"""

import asyncio
import uuid

import pytest

from tests.crypto.test_channel_api import _channel_with
from tests.crypto.test_chat_menu_actions import _list, _pin, _row
from tests.crypto.test_epoch_api import _group_with
from tests.crypto.test_event_stream import _connect, _recv_type
from tests.crypto.test_identity_api import _register_user
from tests.crypto.test_read_state import _private_chat, _send


async def _archive(client, chat_id):
    return await client.post(f"/chats/{chat_id}/archive")


async def _unarchive(client, chat_id):
    return await client.delete(f"/chats/{chat_id}/archive")


async def _reorder(client, chat_ids):
    return await client.put("/chats/pinned-order", json={"chat_ids": [str(c) for c in chat_ids]})


async def _pinned_ids(client) -> list[str]:
    return [r["id"] for r in await _list(client) if r["is_pinned"]]


@pytest.fixture
async def duo():
    alice, alice_id = await _register_user()
    bob, bob_id = await _register_user()
    try:
        yield alice, alice_id, bob, bob_id
    finally:
        await alice.aclose()
        await bob.aclose()


@pytest.fixture
async def pinned_trio(duo):
    """alice with three private chats pinned in the order c1, c2, c3."""
    alice, _, _, bob_id = duo
    peers, chats = [], [await _private_chat(alice, bob_id)]
    try:
        for _i in range(2):
            peer, peer_id = await _register_user()
            peers.append(peer)
            chats.append(await _private_chat(alice, peer_id))
        for c in chats:
            assert (await _pin(alice, c)).status_code == 200
        yield alice, chats
    finally:
        for p in peers:
            await p.aclose()


# --- archive ---


async def test_archive_and_unarchive_are_idempotent(duo):
    alice, _, _, bob_id = duo
    chat_id = await _private_chat(alice, bob_id)
    assert (await _row(alice, chat_id))["is_archived"] is False

    for _i in range(2):
        r = await _archive(alice, chat_id)
        assert r.status_code == 200, r.text
        assert r.json()["data"] == {"chat_id": str(chat_id), "is_archived": True}
    assert (await _row(alice, chat_id))["is_archived"] is True
    assert (await alice.get(f"/chats/{chat_id}")).json()["data"]["is_archived"] is True

    for _i in range(2):
        r = await _unarchive(alice, chat_id)
        assert r.status_code == 200, r.text
        assert r.json()["data"] == {"chat_id": str(chat_id), "is_archived": False}
    assert (await _row(alice, chat_id))["is_archived"] is False


async def test_archive_is_per_user(duo):
    alice, _, bob, bob_id = duo
    chat_id = await _private_chat(alice, bob_id)
    await _archive(alice, chat_id)

    assert (await _row(alice, chat_id))["is_archived"] is True
    assert (await _row(bob, chat_id))["is_archived"] is False

    await _archive(bob, chat_id)
    await _unarchive(alice, chat_id)
    assert (await _row(alice, chat_id))["is_archived"] is False
    assert (await _row(bob, chat_id))["is_archived"] is True


async def test_non_member_cannot_archive_or_unarchive(duo):
    alice, _, bob, bob_id = duo
    chat_id = await _private_chat(alice, bob_id)
    outsider, _ = await _register_user()
    try:
        for call in (_archive, _unarchive):
            r = await call(outsider, chat_id)
            assert r.status_code == 403, r.text
            assert r.json()["error_code"] == "ACCESS_DENIED"
        r = await _archive(outsider, uuid.uuid4())
        assert r.status_code == 403
        assert (await _row(alice, chat_id))["is_archived"] is False
        assert (await _row(bob, chat_id))["is_archived"] is False
    finally:
        await outsider.aclose()


async def test_is_archived_in_list_for_private_group_and_channel(duo):
    alice, _, bob, bob_id = duo
    private = await _private_chat(alice, bob_id)
    group = await _group_with(alice, bob_id)
    channel = await _channel_with(alice, [bob_id])

    for c in (private, group, channel):
        assert (await _row(alice, c))["is_archived"] is False
        assert (await _archive(alice, c)).status_code == 200

    rows = {r["id"]: r for r in await _list(alice)}
    for c in (private, group, channel):
        assert rows[str(c)]["is_archived"] is True, "archived chats stay in the list"
        assert (await _row(bob, c))["is_archived"] is False


async def test_new_message_keeps_chat_archived_and_unread_still_counts(duo):
    alice, _, bob, bob_id = duo
    chat_id = await _private_chat(alice, bob_id)
    await _archive(alice, chat_id)

    await _send(bob, chat_id, "ping")
    await _send(bob, chat_id, "ping again")

    row = await _row(alice, chat_id)
    assert row["is_archived"] is True, "a new message must not unarchive"
    assert row["unread_count"] == 2
    assert row["last_message"] is not None


async def test_unarchive_keeps_pin_position(pinned_trio):
    alice, (c1, c2, c3) = pinned_trio
    await _archive(alice, c2)
    assert (await _row(alice, c2))["pin_position"] == 1
    await _unarchive(alice, c2)
    assert await _pinned_ids(alice) == [str(c1), str(c2), str(c3)]


async def test_archive_events_reach_only_the_acting_users_sockets(duo):
    alice, _, bob, bob_id = duo
    chat_id = await _private_chat(alice, bob_id)

    async with _connect(alice) as alice_device_2, _connect(bob) as bob_ws:
        await _archive(alice, chat_id)
        ev = await _recv_type(alice_device_2, "chat_archive_changed")
        assert ev["chat_id"] == str(chat_id)
        assert ev["payload"] == {"chat_id": str(chat_id), "is_archived": True}
        assert ev["stream_id"], "durable"

        await _unarchive(alice, chat_id)
        ev = await _recv_type(alice_device_2, "chat_archive_changed")
        assert ev["payload"]["is_archived"] is False

        # An unchanged repeat publishes nothing.
        await _unarchive(alice, chat_id)
        with pytest.raises(asyncio.TimeoutError):
            await _recv_type(alice_device_2, "chat_archive_changed", timeout=1.0)
        with pytest.raises(asyncio.TimeoutError):
            await _recv_type(bob_ws, "chat_archive_changed", timeout=1.0)


# --- pin order ---


async def test_new_pin_goes_to_the_end_and_positions_are_exposed(pinned_trio):
    alice, (c1, c2, c3) = pinned_trio
    rows = {r["id"]: r for r in await _list(alice)}
    assert [rows[str(c)]["pin_position"] for c in (c1, c2, c3)] == [0, 1, 2]
    assert await _pinned_ids(alice) == [str(c1), str(c2), str(c3)]
    # The detail endpoint reports it too.
    assert (await alice.get(f"/chats/{c2}")).json()["data"]["pin_position"] == 1


async def test_unpinned_chat_has_no_position(duo):
    alice, _, _, bob_id = duo
    chat_id = await _private_chat(alice, bob_id)
    assert (await _row(alice, chat_id))["pin_position"] is None


async def test_reorder_persists_and_is_returned_sorted(pinned_trio):
    alice, (c1, c2, c3) = pinned_trio
    r = await _reorder(alice, [c3, c1, c2])
    assert r.status_code == 200, r.text
    assert r.json()["data"]["chat_ids"] == [str(c3), str(c1), str(c2)]

    assert await _pinned_ids(alice) == [str(c3), str(c1), str(c2)]
    rows = {r["id"]: r for r in await _list(alice)}
    assert [rows[str(c)]["pin_position"] for c in (c3, c1, c2)] == [0, 1, 2]

    # Persisted: a fresh read after more activity keeps it.
    await _send(alice, c2, "bump")
    assert await _pinned_ids(alice) == [str(c3), str(c1), str(c2)]


async def test_pin_after_reorder_goes_last_and_unpin_closes_the_gap(pinned_trio):
    alice, (c1, c2, c3) = pinned_trio
    await _reorder(alice, [c2, c3, c1])

    extra_peer, extra_id = await _register_user()
    try:
        c4 = await _private_chat(alice, extra_id)
        assert (await _pin(alice, c4)).json()["data"]["pin_position"] == 3
        assert await _pinned_ids(alice) == [str(c2), str(c3), str(c1), str(c4)]

        # Unpin from the middle: the rest keep their relative order, positions stay contiguous.
        r = await _pin(alice, c3, False)
        assert r.json()["data"]["pin_position"] is None
        rows = {r["id"]: r for r in await _list(alice)}
        assert [rows[str(c)]["pin_position"] for c in (c2, c1, c4)] == [0, 1, 2]
        assert rows[str(c3)]["pin_position"] is None
        assert await _pinned_ids(alice) == [str(c2), str(c1), str(c4)]

        # Re-pinning the same chat is idempotent and keeps its place.
        again = (await _pin(alice, c1)).json()["data"]
        assert again["pin_position"] == 1

        # The unpinned chat is back among the unpinned.
        assert (await _list(alice))[3]["id"] == str(c3)
    finally:
        await extra_peer.aclose()


async def test_pin_order_is_per_user(duo):
    alice, _, bob, bob_id = duo
    carol, carol_id = await _register_user()
    try:
        ab = await _private_chat(alice, bob_id)
        ac = await _private_chat(alice, carol_id)
        bc = await _private_chat(bob, carol_id)
        for c in (ab, ac):
            await _pin(alice, c)
        for c in (ab, bc):
            await _pin(bob, c)

        await _reorder(alice, [ac, ab])
        assert await _pinned_ids(alice) == [str(ac), str(ab)]
        assert await _pinned_ids(bob) == [str(ab), str(bc)], "bob's order did not move"

        # A chat pinned only by bob is not alice's to order.
        r = await _reorder(alice, [ac, ab, bc])
        assert r.status_code == 409
        assert r.json()["error_code"] == "PINNED_ORDER_MISMATCH"
    finally:
        await carol.aclose()


async def test_invalid_orders_are_rejected_and_change_nothing(pinned_trio):
    alice, (c1, c2, c3) = pinned_trio
    before = await _pinned_ids(alice)

    cases = {
        "missing": ([c1, c2], 409, "PINNED_ORDER_MISMATCH"),
        "extra": ([c1, c2, c3, uuid.uuid4()], 409, "PINNED_ORDER_MISMATCH"),
        "unknown": ([c1, c2, uuid.uuid4()], 409, "PINNED_ORDER_MISMATCH"),
        "empty": ([], 409, "PINNED_ORDER_MISMATCH"),
        "duplicate": ([c1, c1, c2, c3], 400, "PINNED_ORDER_INVALID"),
    }
    for name, (ids, status, code) in cases.items():
        r = await _reorder(alice, ids)
        assert r.status_code == status, (name, r.text)
        assert r.json()["error_code"] == code, name

    r = await alice.put("/chats/pinned-order", json={"chat_ids": ["nope"]})
    assert r.status_code == 422
    r = await alice.put("/chats/pinned-order", json={})
    assert r.status_code == 422

    assert await _pinned_ids(alice) == before


async def test_reorder_with_no_pins_accepts_only_the_empty_list(duo):
    alice, _, _, bob_id = duo
    chat_id = await _private_chat(alice, bob_id)
    r = await _reorder(alice, [])
    assert r.status_code == 200 and r.json()["data"]["chat_ids"] == []
    r = await _reorder(alice, [chat_id])  # not pinned
    assert r.status_code == 409


async def test_pin_limit_still_applies_and_exposes_positions(duo):
    alice, _, _, _ = duo
    peers, chats = [], []
    try:
        for _i in range(6):
            peer, peer_id = await _register_user()
            peers.append(peer)
            chats.append(await _private_chat(alice, peer_id))
        for c in chats[:5]:
            assert (await _pin(alice, c)).status_code == 200
        r = await _pin(alice, chats[5])
        assert r.status_code == 409 and r.json()["error_code"] == "PINNED_CHAT_LIMIT"
        # Reorder is not a way around the cap: a sixth id is a mismatch.
        r = await _reorder(alice, chats)
        assert r.status_code == 409
        assert await _pinned_ids(alice) == [str(c) for c in chats[:5]]
    finally:
        for p in peers:
            await p.aclose()


async def test_concurrent_pins_and_reorders_keep_positions_consistent(duo):
    alice, _, _, _ = duo
    peers, chats = [], []
    try:
        for _i in range(4):
            peer, peer_id = await _register_user()
            peers.append(peer)
            chats.append(await _private_chat(alice, peer_id))
        pins = await asyncio.gather(*(_pin(alice, c) for c in chats))
        assert all(p.status_code == 200 for p in pins), [p.text for p in pins]

        rows = {r["id"]: r for r in await _list(alice)}
        assert sorted(rows[str(c)]["pin_position"] for c in chats) == [0, 1, 2, 3]

        wanted = list(reversed(await _pinned_ids(alice)))
        results = await asyncio.gather(
            _reorder(alice, wanted), _pin(alice, chats[0], False), return_exceptions=False
        )
        assert all(r.status_code in (200, 409) for r in results), [r.text for r in results]
        positions = sorted(r["pin_position"] for r in await _list(alice) if r["is_pinned"])
        assert positions == list(range(len(positions))), "no gaps or duplicates"
    finally:
        for p in peers:
            await p.aclose()


async def test_pin_order_events_reach_only_the_acting_users_sockets(pinned_trio):
    alice, (c1, c2, c3) = pinned_trio
    bob, _ = await _register_user()
    try:
        async with _connect(alice) as alice_device_2, _connect(bob) as bob_ws:
            r = await _reorder(alice, [c2, c3, c1])
            assert r.status_code == 200
            ev = await _recv_type(alice_device_2, "pinned_order_changed")
            assert ev["payload"] == {"chat_ids": [str(c2), str(c3), str(c1)]}
            assert ev["stream_id"], "durable"

            # A plain unpin also tells the other devices the new full order.
            await _pin(alice, c3, False)
            ev = await _recv_type(alice_device_2, "pinned_order_changed")
            assert ev["payload"] == {"chat_ids": [str(c2), str(c1)]}

            with pytest.raises(asyncio.TimeoutError):
                await _recv_type(bob_ws, "pinned_order_changed", timeout=1.0)
    finally:
        await bob.aclose()
