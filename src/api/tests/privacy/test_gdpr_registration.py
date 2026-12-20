"""Registration consent (age, terms version) and the optional phone number."""


import httpx
import pytest

from app.core.config import settings
from tests.crypto.test_identity_api import BASE, rate_limit_bypass_headers
from tests.privacy.gdpr_support import mongo, register_account, registration_body, scalar


async def _register_raw(body: dict) -> httpx.Response:
    async with httpx.AsyncClient(base_url=BASE, headers=rate_limit_bypass_headers()) as anon:
        return await anon.post("/auth/register", json=body)


@pytest.mark.parametrize("overrides", [{"confirm_age": False}, {"confirm_age": ...}])
async def test_registration_without_a_confirmed_age_is_refused(overrides):
    body = registration_body(**overrides)
    r = await _register_raw(body)
    assert r.status_code == 400, r.text
    assert r.json()["error_code"] == "AGE_NOT_CONFIRMED"
    assert await scalar("SELECT count(*) FROM users WHERE username = :u", u=body["username"]) == 0


@pytest.mark.parametrize("version", ["0.9", "", ..., None])
async def test_registration_with_another_terms_version_is_refused(version):
    body = registration_body(accepted_terms_version=version)
    r = await _register_raw(body)
    assert r.status_code == 400, r.text
    assert r.json()["error_code"] == "TERMS_VERSION_MISMATCH"
    assert await scalar("SELECT count(*) FROM users WHERE username = :u", u=body["username"]) == 0


async def test_registration_records_consent_and_audits_it():
    client, user_id, body = await register_account()
    try:
        me = (await client.get("/profile/me")).json()["data"]
        assert me["terms_version"] == settings.TERMS_VERSION
        assert me["terms_accepted_at"] is not None

        assert await scalar(
            "SELECT age_confirmed_at IS NOT NULL AND terms_accepted_at IS NOT NULL "
            "FROM users WHERE id = :u", u=user_id,
        ) is True

        async with mongo() as db:
            doc = await db["security_audit"].find_one(
                {"event": "terms_accepted", "user_id": user_id}
            )
        assert doc is not None
        assert doc["details"]["version"] == settings.TERMS_VERSION
        assert body["email"] not in str(doc)
    finally:
        await client.aclose()


async def test_the_phone_number_is_optional_and_several_accounts_can_have_none():
    first, first_id, _ = await register_account(phone_number=None)
    second, second_id, _ = await register_account(phone_number=...)
    try:
        for client in (first, second):
            me = (await client.get("/profile/me")).json()["data"]
            assert me["phone_number"] is None
        assert await scalar(
            "SELECT count(*) FROM users WHERE id IN (:a, :b) AND phone_number IS NULL",
            a=first_id, b=second_id,
        ) == 2
    finally:
        await first.aclose()
        await second.aclose()


async def test_a_phone_number_that_is_given_must_still_be_valid_and_unique():
    r = await _register_raw(registration_body(phone_number="12345"))
    assert r.status_code == 422, r.text

    client, _, body = await register_account()
    try:
        r = await _register_raw(registration_body(phone_number=body["phone_number"]))
        assert r.status_code == 409 and r.json()["error_code"] == "INVALID_PHONE"
    finally:
        await client.aclose()


async def test_terms_can_be_accepted_later_by_an_existing_account():
    client, user_id, _ = await register_account()
    try:
        # An account from before the privacy notice has no record.
        from tests.privacy.gdpr_support import execute

        await execute(
            "UPDATE users SET terms_version = NULL, terms_accepted_at = NULL WHERE id = :u",
            u=user_id,
        )
        me = (await client.get("/profile/me")).json()["data"]
        assert me["terms_version"] is None and me["terms_accepted_at"] is None

        r = await client.post("/profile/terms", json={"version": "0.1"})
        assert r.status_code == 400 and r.json()["error_code"] == "TERMS_VERSION_MISMATCH"

        r = await client.post("/profile/terms", json={"version": settings.TERMS_VERSION})
        assert r.status_code == 200, r.text
        assert r.json()["data"]["terms_version"] == settings.TERMS_VERSION
        assert r.json()["data"]["terms_accepted_at"] is not None

        r = await client.post("/profile/terms", json={"version": settings.TERMS_VERSION, "x": 1})
        assert r.status_code == 422
    finally:
        await client.aclose()
