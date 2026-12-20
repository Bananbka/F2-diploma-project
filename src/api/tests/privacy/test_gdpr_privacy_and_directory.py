"""Privacy switches, phone discoverability, and the directory limits."""

import uuid

import pytest

from app.domains.users.services import privacy_service
from tests.privacy.gdpr_support import db_session, mongo, register_account

DEFAULTS = {
    "show_online": True,
    "show_typing": True,
    "send_read_receipts": True,
    "find_by_phone": False,
}


async def test_privacy_defaults_are_filled_in_for_an_account_that_never_chose():
    client, user_id, _ = await register_account()
    try:
        r = await client.get("/profile/privacy")
        assert r.status_code == 200, r.text
        assert r.json()["data"] == DEFAULTS
    finally:
        await client.aclose()


async def test_privacy_patch_is_partial_strict_and_audited():
    client, user_id, _ = await register_account()
    try:
        r = await client.patch("/profile/privacy", json={"show_typing": False})
        assert r.status_code == 200, r.text
        assert r.json()["data"] == {**DEFAULTS, "show_typing": False}

        r = await client.patch("/profile/privacy", json={"find_by_phone": True})
        assert r.json()["data"] == {**DEFAULTS, "show_typing": False, "find_by_phone": True}
        assert (await client.get("/profile/privacy")).json()["data"]["show_typing"] is False

        assert (await client.patch("/profile/privacy", json={"mystery": True})).status_code == 422
        assert (await client.patch("/profile/privacy", json={"show_online": "yes"})).status_code == 422
        r = await client.patch("/profile/privacy", json={"show_online": None})
        assert r.status_code == 400 and r.json()["error_code"] == "INVALID_SETTING"

        async with mongo() as db:
            events = [
                d async for d in db["security_audit"].find(
                    {"event": "privacy_settings_changed", "user_id": user_id}
                )
            ]
        assert len(events) == 2
        assert {tuple(e["details"]["changed"]) for e in events} == {("show_typing",), ("find_by_phone",)}
    finally:
        await client.aclose()


async def test_unauthenticated_privacy_access_is_refused():
    import httpx

    from tests.crypto.test_identity_api import BASE, rate_limit_bypass_headers

    async with httpx.AsyncClient(base_url=BASE, headers=rate_limit_bypass_headers()) as anon:
        assert (await anon.get("/profile/privacy")).status_code == 401
        assert (await anon.patch("/profile/privacy", json={})).status_code == 401


async def test_a_phone_lookup_finds_only_accounts_that_opted_in():
    alice, _, _ = await register_account()
    bob, bob_id, bob_body = await register_account()
    try:
        phone = bob_body["phone_number"]

        r = await alice.post("/users/lookup", json={"query": phone})
        assert r.status_code == 404 and r.json()["error_code"] == "USER_NOT_FOUND"
        unknown = await alice.post("/users/lookup", json={"query": "+380000000001"})
        assert unknown.status_code == 404
        assert unknown.json()["error_code"] == r.json()["error_code"]
        assert unknown.json()["message"] == r.json()["message"]

        # The username is not affected by the phone switch.
        r = await alice.post("/users/lookup", json={"query": bob_body["username"]})
        assert r.status_code == 200 and r.json()["data"]["id"] == str(bob_id)

        assert (await bob.patch("/profile/privacy", json={"find_by_phone": True})).status_code == 200
        r = await alice.post("/users/lookup", json={"query": phone})
        assert r.status_code == 200 and r.json()["data"]["id"] == str(bob_id)
        assert "phone_number" not in r.json()["data"] and "email" not in r.json()["data"]

        assert (await bob.patch("/profile/privacy", json={"find_by_phone": False})).status_code == 200
        assert (await alice.post("/users/lookup", json={"query": phone})).status_code == 404
    finally:
        await alice.aclose()
        await bob.aclose()


async def test_search_needs_three_characters_and_carries_no_bio():
    alice, _, _ = await register_account()
    bob, bob_id, bob_body = await register_account()
    try:
        assert (await bob.patch("/profile/me", json={"bio": "private-ish words"})).status_code == 200

        for short in ("a", "ab"):
            r = await alice.get("/users/search", params={"query": short})
            assert r.status_code == 422, r.text

        r = await alice.get("/users/search", params={"query": bob_body["username"]})
        assert r.status_code == 200, r.text
        hits = [u for u in r.json()["data"] if u["id"] == str(bob_id)]
        assert len(hits) == 1
        assert "bio" not in hits[0]
        assert set(hits[0]) == {"id", "full_name", "username", "avatar_url", "is_deleted"}
        assert "private-ish" not in r.text
    finally:
        await alice.aclose()
        await bob.aclose()


async def test_batch_is_capped_at_one_hundred_ids():
    alice, alice_id, _ = await register_account()
    try:
        ids = [str(uuid.uuid4()) for _ in range(100)]
        r = await alice.post("/users/batch", json={"user_ids": ids})
        assert r.status_code == 200, r.text

        r = await alice.post("/users/batch", json={"user_ids": ids + [str(uuid.uuid4())]})
        assert r.status_code == 422, r.text
    finally:
        await alice.aclose()


# ------------------------------------------------------------ the fan-out filter, against Postgres


async def _set_privacy(user_id, **settings_):
    async with db_session() as db:
        from sqlalchemy import update

        from app.domains.users.models import User

        await db.execute(update(User).where(User.id == user_id).values(privacy_settings=settings_))
        await db.commit()


@pytest.mark.parametrize(
    "kind,key", [("online", "show_online"), ("typing", "show_typing"), ("read_receipts", "send_read_receipts")]
)
async def test_an_event_is_delivered_only_when_both_sides_have_it_enabled(kind, key):
    (a, a_id, _), (b, b_id, _), (c, c_id, _) = [await register_account() for _ in range(3)]
    try:
        async with db_session() as db:
            everyone = await privacy_service.filter_recipients(db, a_id, [b_id, c_id], kind)
        assert set(everyone) == {b_id, c_id}

        # B hides their own: B no longer receives A's, C still does.
        await _set_privacy(b_id, **{key: False})
        async with db_session() as db:
            assert set(await privacy_service.filter_recipients(db, a_id, [b_id, c_id], kind)) == {c_id}

        # And B's own events reach nobody.
        async with db_session() as db:
            assert await privacy_service.filter_recipients(db, b_id, [a_id, c_id], kind) == []

        # A hides theirs: nothing leaves A except to A's own devices.
        await _set_privacy(a_id, **{key: False})
        async with db_session() as db:
            assert await privacy_service.filter_recipients(db, a_id, [b_id, c_id], kind) == []
            assert await privacy_service.filter_recipients(db, a_id, [a_id, b_id], kind) == [a_id]
    finally:
        for client in (a, b, c):
            await client.aclose()


async def test_a_block_stops_events_in_both_directions():
    (a, a_id, _), (b, b_id, _), (c, c_id, _) = [await register_account() for _ in range(3)]
    try:
        assert (await a.post("/users/block", json={"user_id": str(b_id)})).status_code == 200
        async with db_session() as db:
            for kind in ("online", "typing", "read_receipts"):
                assert await privacy_service.filter_recipients(db, a_id, [b_id], kind) == []
                # Consistent with chat creation: either side's block silences both directions.
                assert await privacy_service.filter_recipients(db, b_id, [a_id], kind) == []
                # Unrelated users are unaffected.
                assert await privacy_service.filter_recipients(db, a_id, [b_id, c_id], kind) == [c_id]
                assert await privacy_service.filter_recipients(db, b_id, [a_id, c_id], kind) == [c_id]
    finally:
        for client in (a, b, c):
            await client.aclose()
