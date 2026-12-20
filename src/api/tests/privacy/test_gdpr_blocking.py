"""Blocking: the endpoints, and exactly the two effects it has."""

import uuid

from tests.crypto.test_epoch_api import _group_with
from tests.privacy.gdpr_support import mongo, register_account, scalar


async def test_block_list_and_unblock_are_idempotent():
    alice, alice_id, _ = await register_account()
    bob, bob_id, bob_body = await register_account()
    try:
        assert (await alice.get("/users/blocked")).json()["data"] == []

        for _ in range(2):
            r = await alice.post("/users/block", json={"user_id": str(bob_id)})
            assert r.status_code == 200, r.text
        assert await scalar(
            "SELECT count(*) FROM user_blocks WHERE blocker_id = :a", a=alice_id
        ) == 1

        listed = (await alice.get("/users/blocked")).json()["data"]
        assert listed == [{
            "id": str(bob_id), "full_name": "Gdpr Test", "username": bob_body["username"],
            "avatar_url": None,
        }]
        # It is the blocker's list: Bob does not see Alice in his.
        assert (await bob.get("/users/blocked")).json()["data"] == []

        for _ in range(2):
            r = await alice.delete(f"/users/block/{bob_id}")
            assert r.status_code == 200, r.text
        assert (await alice.get("/users/blocked")).json()["data"] == []

        # Unblocking a stranger is not an error either.
        assert (await alice.delete(f"/users/block/{uuid.uuid4()}")).status_code == 200

        async with mongo() as db:
            kinds = [d["event"] async for d in db["security_audit"].find(
                {"user_id": alice_id, "event": {"$in": ["user_blocked", "user_unblocked"]}}
            )]
        assert sorted(kinds) == ["user_blocked", "user_unblocked"]
    finally:
        await alice.aclose()
        await bob.aclose()


async def test_blocking_yourself_or_nobody_is_refused():
    alice, alice_id, _ = await register_account()
    try:
        r = await alice.post("/users/block", json={"user_id": str(alice_id)})
        assert r.status_code == 400 and r.json()["error_code"] == "INVALID_TARGET"
        r = await alice.post("/users/block", json={"user_id": str(uuid.uuid4())})
        assert r.status_code == 404 and r.json()["error_code"] == "USER_NOT_FOUND"
        assert (await alice.post("/users/block", json={"user_id": str(alice_id), "x": 1})).status_code == 422
    finally:
        await alice.aclose()


async def test_a_blocked_user_cannot_open_a_private_chat_and_neither_can_the_blocker():
    alice, alice_id, _ = await register_account()
    bob, bob_id, _ = await register_account()
    try:
        assert (await alice.post("/users/block", json={"user_id": str(bob_id)})).status_code == 200

        from_blocked = await bob.post("/chats/private", json={"target_user_id": str(alice_id)})
        from_blocker = await alice.post("/chats/private", json={"target_user_id": str(bob_id)})
        for r in (from_blocked, from_blocker):
            assert r.status_code == 403, r.text
            assert r.json()["error_code"] == "CHAT_NOT_ALLOWED"
        # Identical answers: they do not reveal who blocked whom.
        assert from_blocked.json()["message"] == from_blocker.json()["message"]

        assert (await alice.delete(f"/users/block/{bob_id}")).status_code == 200
        r = await bob.post("/chats/private", json={"target_user_id": str(alice_id)})
        assert r.status_code == 200, r.text
    finally:
        await alice.aclose()
        await bob.aclose()


async def test_blocking_leaves_existing_chats_and_messages_alone():
    alice, alice_id, _ = await register_account()
    bob, bob_id, _ = await register_account()
    try:
        r = await alice.post("/chats/private", json={"target_user_id": str(bob_id)})
        assert r.status_code == 200
        chat_id = r.json()["data"]["id"]
        group_id = await _group_with(alice, bob_id)

        assert (await alice.post("/users/block", json={"user_id": str(bob_id)})).status_code == 200

        # The existing private chat is returned, not refused, and still readable by both.
        r = await bob.post("/chats/private", json={"target_user_id": str(alice_id)})
        assert r.status_code == 200 and r.json()["data"]["id"] == chat_id
        assert (await bob.get(f"/chats/{chat_id}")).status_code == 200
        assert (await bob.get(f"/chats/{group_id}")).status_code == 200
        assert await scalar(
            "SELECT count(*) FROM chat_participants WHERE chat_id IN (:c, :g)",
            c=uuid.UUID(chat_id), g=group_id,
        ) == 4
    finally:
        await alice.aclose()
        await bob.aclose()


async def test_deleting_an_account_removes_its_blocks_in_both_directions():
    alice, alice_id, _ = await register_account()
    bob, bob_id, _ = await register_account()
    carol, carol_id, _ = await register_account()
    try:
        assert (await alice.post("/users/block", json={"user_id": str(bob_id)})).status_code == 200
        assert (await carol.post("/users/block", json={"user_id": str(alice_id)})).status_code == 200
        assert await scalar(
            "SELECT count(*) FROM user_blocks WHERE blocker_id = :a OR blocked_id = :a", a=alice_id
        ) == 2

        r = await alice.request("DELETE", "/profile", json={"password": "TestPassw0rd!"})
        assert r.status_code == 200, r.text

        assert await scalar(
            "SELECT count(*) FROM user_blocks WHERE blocker_id = :a OR blocked_id = :a", a=alice_id
        ) == 0
        assert (await carol.get("/users/blocked")).json()["data"] == []
    finally:
        for client in (alice, bob, carol):
            await client.aclose()
