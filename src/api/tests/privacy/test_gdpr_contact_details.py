"""Changing the email address and the phone number of an existing account."""

import uuid

from app.core.audit import email_digest
from tests.crypto.otp_helpers import KNOWN_OTP, plant_known_otp
from tests.privacy.gdpr_support import (
    PASSWORD,
    mongo,
    redis_client,
    register_account,
    scalar,
)

import httpx

from tests.crypto.test_identity_api import BASE, rate_limit_bypass_headers


def _new_email() -> str:
    return f"changed{uuid.uuid4().hex[:10]}@example.com"


async def _request_change(client, new_email, password=PASSWORD):
    return await client.post(
        "/profile/email/change-request", json={"new_email": new_email, "password": password}
    )


async def test_email_change_needs_the_password_and_a_free_new_address():
    alice, alice_id, alice_body = await register_account()
    bob, _, bob_body = await register_account()
    try:
        r = await _request_change(alice, _new_email(), "not-the-password")
        assert r.status_code == 401 and r.json()["error_code"] == "INVALID_PASSWORD"

        r = await _request_change(alice, bob_body["email"])
        assert r.status_code == 409 and r.json()["error_code"] == "EMAIL_TAKEN"

        r = await _request_change(alice, alice_body["email"])
        assert r.status_code == 400 and r.json()["error_code"] == "EMAIL_UNCHANGED"

        r = await alice.post(
            "/profile/email/change-request", json={"new_email": "not-an-email", "password": PASSWORD}
        )
        assert r.status_code == 422

        assert await scalar("SELECT email FROM users WHERE id = :u", u=alice_id) == alice_body["email"]
    finally:
        await alice.aclose()
        await bob.aclose()


async def test_email_change_completes_with_the_code_and_the_old_address_works_until_then():
    alice, alice_id, body = await register_account()
    new_email = _new_email()
    try:
        r = await _request_change(alice, new_email)
        assert r.status_code == 200, r.text

        # Pending: nothing has changed, and signing in still works as before.
        assert await scalar("SELECT email FROM users WHERE id = :u", u=alice_id) == body["email"]
        async with httpx.AsyncClient(base_url=BASE, headers=rate_limit_bypass_headers()) as anon:
            r = await anon.post(
                "/auth/login", json={"username": body["username"], "password": PASSWORD}
            )
            assert r.status_code == 200

        wrong = await alice.post("/profile/email/change-confirm", json={"code": "000000"})
        assert wrong.status_code == 400 and wrong.json()["error_code"] == "INVALID_OTP"
        assert (await alice.post("/profile/email/change-confirm", json={"code": "12ab56"})).status_code == 422

        await plant_known_otp(f"email-change:{alice_id}|{new_email}")
        r = await alice.post("/profile/email/change-confirm", json={"code": KNOWN_OTP})
        assert r.status_code == 200, r.text
        assert r.json()["data"]["email"] == new_email
        assert r.json()["data"]["is_active"] is True

        row = await scalar("SELECT is_verified FROM users WHERE id = :u", u=alice_id)
        assert row is True

        # Single use, and the pending change is gone.
        r = await alice.post("/profile/email/change-confirm", json={"code": KNOWN_OTP})
        assert r.status_code == 400 and r.json()["error_code"] == "INVALID_OTP"

        # The old address is free again.
        other, _, _ = await register_account(email=body["email"])
        await other.aclose()
    finally:
        await alice.aclose()


async def test_a_code_for_one_address_cannot_confirm_another():
    alice, alice_id, body = await register_account()
    first, second = _new_email(), _new_email()
    try:
        assert (await _request_change(alice, first)).status_code == 200
        # A newer request replaces the pending address; the first code no longer applies to it.
        assert (await _request_change(alice, second)).status_code == 200

        await plant_known_otp(f"email-change:{alice_id}|{first}")
        r = await alice.post("/profile/email/change-confirm", json={"code": KNOWN_OTP})
        assert r.status_code == 400

        assert await scalar("SELECT email FROM users WHERE id = :u", u=alice_id) == body["email"]
    finally:
        await alice.aclose()


async def test_the_pending_change_expires_after_ten_minutes():
    alice, alice_id, _ = await register_account()
    new_email = _new_email()
    try:
        assert (await _request_change(alice, new_email)).status_code == 200
        async with redis_client() as redis:
            ttl = await redis.ttl(f"email-change:{alice_id}|{new_email}")
            pending_ttl = await redis.ttl(f"email-change-pending:{alice_id}")
        assert 0 < ttl <= 600 and 0 < pending_ttl <= 600
    finally:
        await alice.aclose()


async def test_email_change_audit_records_digests_and_never_an_address():
    alice, alice_id, body = await register_account()
    new_email = _new_email()
    try:
        assert (await _request_change(alice, new_email)).status_code == 200
        await plant_known_otp(f"email-change:{alice_id}|{new_email}")
        assert (await alice.post("/profile/email/change-confirm", json={"code": KNOWN_OTP})).status_code == 200

        async with mongo() as db:
            docs = [d async for d in db["security_audit"].find(
                {"user_id": alice_id, "event": {"$in": ["email_change_requested", "email_changed"]}}
            )]
        assert {d["event"] for d in docs} == {"email_change_requested", "email_changed"}
        dump = str(docs)
        assert new_email not in dump and body["email"] not in dump and KNOWN_OTP not in dump
        changed = next(d for d in docs if d["event"] == "email_changed")
        assert changed["details"]["email_hmac"] == email_digest(new_email)
        assert changed["details"]["old_email_hmac"] == email_digest(body["email"])
    finally:
        await alice.aclose()


async def test_email_change_requests_are_rate_limited_per_account():
    alice, _, _ = await register_account()
    try:
        statuses = [(await _request_change(alice, _new_email())).status_code for _ in range(5)]
        assert statuses[:3] == [200, 200, 200]
        assert 429 in statuses
    finally:
        await alice.aclose()


# ------------------------------------------------------------------------------------- phone


async def test_phone_can_be_set_changed_and_removed_with_the_password():
    alice, alice_id, _ = await register_account(phone_number=None)
    number = f"+38067{uuid.uuid4().int % 10_000_000:07d}"
    try:
        r = await alice.put("/profile/phone", json={"phone_number": number, "password": "nope"})
        assert r.status_code == 401 and r.json()["error_code"] == "INVALID_PASSWORD"

        r = await alice.put("/profile/phone", json={"phone_number": "12345", "password": PASSWORD})
        assert r.status_code == 422

        r = await alice.put("/profile/phone", json={"phone_number": number, "password": PASSWORD})
        assert r.status_code == 200, r.text
        assert r.json()["data"]["phone_number"] == number
        # Setting the same number again changes nothing and is not an error.
        r = await alice.put("/profile/phone", json={"phone_number": number, "password": PASSWORD})
        assert r.status_code == 200

        r = await alice.put("/profile/phone", json={"phone_number": None, "password": PASSWORD})
        assert r.status_code == 200 and r.json()["data"]["phone_number"] is None
        assert await scalar("SELECT phone_number FROM users WHERE id = :u", u=alice_id) is None

        async with mongo() as db:
            actions = sorted([d["details"]["action"] async for d in db["security_audit"].find(
                {"user_id": alice_id, "event": "phone_changed"}
            )])
        assert actions == ["removed", "set"]
    finally:
        await alice.aclose()


async def test_a_phone_number_another_account_has_is_refused():
    alice, _, _ = await register_account()
    bob, _, bob_body = await register_account()
    try:
        r = await alice.put(
            "/profile/phone", json={"phone_number": bob_body["phone_number"], "password": PASSWORD}
        )
        assert r.status_code == 409 and r.json()["error_code"] == "PHONE_TAKEN"
        assert bob_body["phone_number"] not in r.text
    finally:
        await alice.aclose()
        await bob.aclose()


async def test_phone_less_accounts_work_everywhere_a_phone_is_read():
    alice, alice_id, _ = await register_account(phone_number=None)
    bob, bob_id, bob_body = await register_account()
    try:
        # Public projections, lookup by username, batch, profile and deletion all tolerate None.
        r = await bob.post("/users/lookup", json={"query": (await alice.get("/profile/me")).json()["data"]["username"]})
        assert r.status_code == 200
        assert (await bob.post("/users/batch", json={"user_ids": [str(alice_id)]})).status_code == 200
        r = await alice.request("DELETE", "/profile", json={"password": PASSWORD})
        assert r.status_code == 200, r.text
    finally:
        await alice.aclose()
        await bob.aclose()


async def test_phone_changes_are_rate_limited_and_success_does_not_reset_it():
    alice, _, _ = await register_account()
    bob, _, bob_body = await register_account()
    try:
        # Probing a taken number counts the same as any other attempt.
        statuses = []
        for _ in range(6):
            r = await alice.put(
                "/profile/phone",
                json={"phone_number": bob_body["phone_number"], "password": PASSWORD},
            )
            statuses.append(r.status_code)
        assert statuses[:5] == [409] * 5
        assert statuses[5] == 429

        # A successful change afterwards is still refused: the budget is not reset.
        r = await alice.put(
            "/profile/phone", json={"phone_number": "+380509999999", "password": PASSWORD}
        )
        assert r.status_code == 429
        # Removing the number is not a probe and is not limited.
        r = await alice.put("/profile/phone", json={"phone_number": None, "password": PASSWORD})
        assert r.status_code == 200
    finally:
        await alice.aclose()
        await bob.aclose()
