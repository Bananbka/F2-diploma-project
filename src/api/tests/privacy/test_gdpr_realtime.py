"""Reciprocal presence, typing and read receipts over a real WebSocket, and the presence key's TTL."""

import asyncio
import json

from tests.crypto.sealing import send_sealed
from tests.crypto.test_epoch_api import _group_with
from tests.crypto.test_event_stream import _connect, _recv
from tests.privacy.gdpr_support import redis_client, register_account


async def _trio():
    alice, alice_id, _ = await register_account()
    bob, bob_id, _ = await register_account()
    chat_id = await _group_with(alice, bob_id)
    return alice, alice_id, bob, bob_id, chat_id


async def _saw(ws, event_type: str, timeout: float = 1.0) -> bool:
    """Whether an event of this type arrives within the window."""
    loop = asyncio.get_running_loop()
    deadline = loop.time() + timeout
    while True:
        remaining = deadline - loop.time()
        if remaining <= 0:
            return False
        try:
            event = await _recv(ws, remaining)
        except TimeoutError:
            return False
        if event["event_type"] == event_type:
            return True


async def _type(ws, chat_id):
    await ws.send(json.dumps({"event_type": "typing_start", "chat_id": str(chat_id)}))


async def test_typing_is_shown_only_between_people_who_both_show_it():
    alice, alice_id, bob, bob_id, chat_id = await _trio()
    try:
        async with _connect(alice) as a_ws, _connect(bob) as b_ws:
            await _type(a_ws, chat_id)
            assert await _saw(b_ws, "typing_start", 3.0), "baseline: typing is delivered"

            # Bob hides his own typing: he stops receiving Alice's as well.
            assert (await bob.patch("/profile/privacy", json={"show_typing": False})).status_code == 200
            await _type(a_ws, chat_id)
            assert not await _saw(b_ws, "typing_start", 1.0)
            await _type(b_ws, chat_id)
            assert not await _saw(a_ws, "typing_start", 1.0)

            assert (await bob.patch("/profile/privacy", json={"show_typing": True})).status_code == 200
            await asyncio.sleep(1.1)  # the per-socket bucket refills one frame a second
            await _type(a_ws, chat_id)
            assert await _saw(b_ws, "typing_start", 3.0)
    finally:
        await alice.aclose()
        await bob.aclose()


async def test_a_block_silences_typing_in_both_directions():
    alice, alice_id, bob, bob_id, chat_id = await _trio()
    try:
        assert (await alice.post("/users/block", json={"user_id": str(bob_id)})).status_code == 200
        async with _connect(alice) as a_ws, _connect(bob) as b_ws:
            await _type(a_ws, chat_id)
            assert not await _saw(b_ws, "typing_start", 1.0)

            # A block silences both directions, matching the chat-creation rule.
            await _type(b_ws, chat_id)
            assert not await _saw(a_ws, "typing_start", 1.0)
    finally:
        await alice.aclose()
        await bob.aclose()


async def test_presence_is_hidden_from_and_by_people_who_turned_it_off():
    alice, alice_id, bob, bob_id, chat_id = await _trio()
    carol, carol_id, _ = await register_account()
    try:
        assert (await bob.patch("/profile/privacy", json={"show_online": False})).status_code == 200
        async with _connect(alice) as a_ws:
            async with _connect(bob):
                assert not await _saw(a_ws, "user_online", 1.0), "Bob hides his status"

            # Control: someone who shows theirs is announced to the same listener.
            chat_with_carol = await _group_with(alice, carol_id)
            assert chat_with_carol
            async with _connect(carol):
                assert await _saw(a_ws, "user_online", 3.0)

        # And the reverse: with Alice's status hidden, nobody is told when she connects.
        assert (await alice.patch("/profile/privacy", json={"show_online": False})).status_code == 200
        async with _connect(carol) as c_ws:
            async with _connect(alice):
                assert not await _saw(c_ws, "user_online", 1.0)
    finally:
        for client in (alice, bob, carol):
            await client.aclose()


async def test_hiding_the_status_while_connected_retracts_it():
    alice, alice_id, bob, bob_id, chat_id = await _trio()
    try:
        async with _connect(bob) as b_ws:
            async with _connect(alice):
                assert await _saw(b_ws, "user_online", 3.0)
                assert (await alice.patch("/profile/privacy", json={"show_online": False})).status_code == 200
                assert await _saw(b_ws, "user_offline", 3.0)
    finally:
        await alice.aclose()
        await bob.aclose()


async def test_read_receipts_are_reciprocal_but_the_read_mark_is_always_kept():
    alice, alice_id, bob, bob_id, chat_id = await _trio()
    try:
        r = await send_sealed(alice, chat_id, "hello")
        message_id = r.json()["data"]["_id"]

        assert (await bob.patch("/profile/privacy", json={"send_read_receipts": False})).status_code == 200
        async with _connect(alice) as a_ws, _connect(bob) as b_ws:
            await b_ws.send(json.dumps({
                "event_type": "message_read", "chat_id": str(chat_id),
                "payload": {"last_read_message_id": message_id},
            }))
            assert not await _saw(a_ws, "message_read", 1.0), "no receipt reaches Alice"

            for _ in range(30):
                state = (await bob.get(f"/chats/{chat_id}/read-state")).json()["data"]
                mine = next(p for p in state if p["user_id"] == str(bob_id))
                if mine["last_read_message_id"] == message_id:
                    break
                await asyncio.sleep(0.1)
            assert mine["last_read_message_id"] == message_id, "reading still counts for Bob"
    finally:
        await alice.aclose()
        await bob.aclose()


async def test_the_presence_key_always_has_a_ttl_and_is_removed_with_the_account():
    alice, alice_id, bob, bob_id, chat_id = await _trio()
    try:
        async with redis_client() as redis:
            async with _connect(alice):
                for _ in range(30):
                    if await redis.exists(f"status:{alice_id}"):
                        break
                    await asyncio.sleep(0.1)
                assert await redis.get(f"status:{alice_id}") == "1"
                assert 0 < await redis.ttl(f"status:{alice_id}") <= 86400

            for _ in range(30):
                if await redis.get(f"status:{alice_id}") == "0":
                    break
                await asyncio.sleep(0.1)
            assert await redis.get(f"status:{alice_id}") == "0"
            assert 0 < await redis.ttl(f"status:{alice_id}") <= 86400, "the offline marker expires too"

            r = await alice.request("DELETE", "/profile", json={"password": "TestPassw0rd!"})
            assert r.status_code == 200, r.text
            assert await redis.exists(f"status:{alice_id}") == 0
            assert await redis.exists(f"presence:{alice_id}") == 0
    finally:
        await alice.aclose()
        await bob.aclose()


async def test_the_read_state_endpoint_masks_marks_that_receipts_would_withhold():
    from tests.privacy.gdpr_support import execute

    alice, alice_id, bob, bob_id, chat_id = await _trio()
    try:
        mark = "a" * 24
        await execute(
            "UPDATE chat_participants SET last_read_message_id = :m WHERE chat_id = :c",
            m=mark, c=chat_id,
        )

        async def view(client):
            data = (await client.get(f"/chats/{chat_id}/read-state")).json()["data"]
            return {p["user_id"]: p["last_read_message_id"] for p in data}

        assert (await view(alice)) == {str(alice_id): mark, str(bob_id): mark}

        # Bob hides his receipts: Alice no longer sees his mark, and he no longer sees hers.
        assert (await bob.patch("/profile/privacy", json={"send_read_receipts": False})).status_code == 200
        assert (await view(alice)) == {str(alice_id): mark, str(bob_id): None}
        assert (await view(bob)) == {str(alice_id): None, str(bob_id): mark}
    finally:
        await alice.aclose()
        await bob.aclose()
