"""`POST /profile/export`: the account document."""

from datetime import datetime, timedelta, timezone

from tests.privacy.gdpr_support import PASSWORD, mongo, register_account

from tests.crypto.test_epoch_api import _group_with


async def test_export_needs_the_password_and_is_not_cacheable():
    alice, _, _ = await register_account()
    try:
        r = await alice.post("/profile/export", json={"password": "wrong"})
        assert r.status_code == 401 and r.json()["error_code"] == "INVALID_PASSWORD"
        assert (await alice.post("/profile/export", json={})).status_code == 422

        r = await alice.post("/profile/export", json={"password": PASSWORD})
        assert r.status_code == 200, r.text
        assert r.headers["cache-control"] == "no-store"
    finally:
        await alice.aclose()


async def test_export_holds_the_account_and_what_hangs_off_it():
    alice, alice_id, body = await register_account()
    bob, bob_id, bob_body = await register_account()
    try:
        assert (await alice.patch("/profile/me", json={"bio": "hello"})).status_code == 200
        assert (await alice.patch("/profile/privacy", json={"find_by_phone": True})).status_code == 200
        r = await alice.post("/contact/", json={"target_user_id": str(bob_id), "alias": "Bobby"})
        assert r.status_code == 200, r.text
        group_id = await _group_with(alice, bob_id)
        r = await alice.post("/chat-folder/", json={"title": "Work", "chat_ids": [str(group_id)]})
        assert r.status_code == 200, r.text
        carol, carol_id, carol_body = await register_account()
        try:
            assert (await alice.post("/users/block", json={"user_id": str(carol_id)})).status_code == 200
        finally:
            await carol.aclose()

        r = await alice.post("/profile/export", json={"password": PASSWORD})
        assert r.status_code == 200, r.text
        doc = r.json()["data"]

        assert doc["format_version"] == 1
        datetime.fromisoformat(doc["exported_at"])
        assert doc["account"]["id"] == str(alice_id)
        assert doc["account"]["email"] == body["email"]
        assert doc["account"]["phone_number"] == body["phone_number"]
        assert doc["account"]["bio"] == "hello"
        assert doc["account"]["terms_version"] and doc["account"]["age_confirmed_at"]
        assert doc["privacy_settings"]["find_by_phone"] is True

        assert doc["contacts"] == [
            {"user_id": str(bob_id), "username": bob_body["username"], "alias": "Bobby"}
        ]
        assert doc["folders"] == [{"name": "Work", "icon": None, "chat_ids": [str(group_id)]}]
        assert doc["blocked"] == [{"id": str(carol_id), "username": carol_body["username"]}]
        memberships = {m["chat_id"]: m for m in doc["memberships"]}
        assert memberships[str(group_id)]["role"] == "owner"
        assert memberships[str(group_id)]["type"] == "group"
        assert any(e["event"] == "login_succeeded" for e in doc["sign_in_history"])
        assert set(doc["sign_in_history"][0]) == {"at", "event", "ip"}
        assert isinstance(doc["devices"], list)
        assert "appearance" in doc

        async with mongo() as db:
            assert await db["security_audit"].count_documents(
                {"user_id": alice_id, "event": "data_exported"}
            ) == 1
    finally:
        await alice.aclose()
        await bob.aclose()


async def test_export_contains_no_secrets_and_nobody_elses_private_data():
    alice, alice_id, _ = await register_account()
    bob, bob_id, bob_body = await register_account()
    try:
        assert (await alice.post("/contact/", json={"target_user_id": str(bob_id)})).status_code == 200
        r = await alice.post("/profile/export", json={"password": PASSWORD})
        text = r.text

        for forbidden in (
            "hashed_password", "$2b$", "encrypted_private", "public_key", "wrapped", "token",
            "otp", PASSWORD,
        ):
            assert forbidden not in text, forbidden
        # A contact's username is shown, their email and phone are not.
        assert bob_body["username"] in text
        assert bob_body["email"] not in text and bob_body["phone_number"] not in text
    finally:
        await alice.aclose()
        await bob.aclose()


async def test_sign_in_history_is_limited_to_a_year_and_to_this_account():
    alice, alice_id, _ = await register_account()
    bob, bob_id, _ = await register_account()
    try:
        async with mongo() as db:
            await db["security_audit"].insert_one({
                "event": "login_succeeded", "user_id": alice_id, "client_ip": "203.0.113.9",
                "details": {}, "created_at": datetime.now(timezone.utc) - timedelta(days=400),
            })
        doc = (await alice.post("/profile/export", json={"password": PASSWORD})).json()["data"]
        assert "203.0.113.9" not in str(doc["sign_in_history"])
        assert all(e["event"] != "membership" for e in doc["sign_in_history"])

        bob_doc = (await bob.post("/profile/export", json={"password": PASSWORD})).json()["data"]
        assert bob_doc["account"]["id"] == str(bob_id)
    finally:
        await alice.aclose()
        await bob.aclose()


async def test_export_is_limited_to_three_an_hour():
    alice, _, _ = await register_account()
    try:
        statuses = [
            (await alice.post("/profile/export", json={"password": PASSWORD})).status_code
            for _ in range(4)
        ]
        assert statuses == [200, 200, 200, 429]
    finally:
        await alice.aclose()
