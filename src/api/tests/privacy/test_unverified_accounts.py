"""Never-verified accounts: invisible to others, self-deletable, and purged after the TTL.

Needs the running stack, like the `*_api.py` suites in tests/crypto.
"""

import contextlib
import uuid
from datetime import datetime, timedelta, timezone

import httpx
import pytest
from motor.motor_asyncio import AsyncIOMotorClient
from sqlalchemy import text
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app.core import audit
from app.core.config import settings
from app.domains.users import tasks as user_tasks
from app.domains.users.services import account_deletion_service
from app.core.exceptions import AppException

from tests.crypto.otp_helpers import plant_known_otp
from tests.crypto.test_identity_api import BASE, _register_user, rate_limit_bypass_headers

PASSWORD = "TestPassw0rd!"


async def _register_unverified() -> tuple[httpx.AsyncClient, uuid.UUID, dict]:
    suffix = uuid.uuid4().hex[:10]
    body = {
        "full_name": "Pending",
        "username": f"pending{suffix}",
        "password": PASSWORD,
        "email": f"pending{suffix}@example.com",
        "phone_number": f"+38067{uuid.uuid4().int % 10_000_000:07d}",
        "public_key": "legacy",
        "encrypted_private_key": "legacy",
        "confirm_age": True,
        "accepted_terms_version": settings.TERMS_VERSION,
    }
    client = httpx.AsyncClient(base_url=BASE, timeout=30.0, headers=rate_limit_bypass_headers())
    r = await client.post("/auth/register", json=body)
    assert r.status_code == 200, r.text
    return client, uuid.UUID(r.json()["data"]["id"]), body


@contextlib.asynccontextmanager
async def _session():
    engine = create_async_engine(settings.DATABASE_URL)
    try:
        async with async_sessionmaker(bind=engine, expire_on_commit=False)() as db:
            yield db
    finally:
        await engine.dispose()


async def _execute(sql: str, **params) -> None:
    async with _session() as db:
        await db.execute(text(sql), params)
        await db.commit()


async def _row(user_id: uuid.UUID):
    async with _session() as db:
        return (
            await db.execute(
                text("SELECT username, email, deleted_at, is_verified FROM users WHERE id = :u"),
                {"u": user_id},
            )
        ).one_or_none()


async def _age(user_id: uuid.UUID, hours: int) -> None:
    await _execute(
        "UPDATE users SET created_at = :at WHERE id = :u",
        at=datetime.now(timezone.utc) - timedelta(hours=hours),
        u=user_id,
    )


async def test_an_unverified_account_is_invisible_and_cannot_be_pulled_into_chats():
    alice, _ = await _register_user()
    pending, pending_id, body = await _register_unverified()
    try:
        for query in (body["username"], body["phone_number"]):
            r = await alice.post("/users/lookup", json={"query": query})
            assert r.status_code == 404, r.text
        assert (await alice.get(f"/users/{body['username']}")).status_code == 404

        r = await alice.get("/users/search", params={"query": body["username"]})
        assert r.json()["data"] == []
        r = await alice.post("/users/batch", json={"user_ids": [str(pending_id)]})
        assert r.json()["data"] == []

        r = await alice.post("/contact/", json={"target_user_id": str(pending_id)})
        assert r.status_code == 404, r.text
        r = await alice.post("/chats/private", json={"target_user_id": str(pending_id)})
        assert r.status_code == 400, r.text
        r = await alice.post(
            "/chats/group", json={"title": "g", "participant_ids": [str(pending_id)]}
        )
        assert r.status_code == 400, r.text
        assert r.json()["error_code"] == "UNKNOWN_USER"
    finally:
        await alice.aclose()
        await pending.aclose()


async def test_an_unverified_user_can_delete_their_own_account():
    pending, pending_id, body = await _register_unverified()
    try:
        assert (await pending.get("/profile/me")).status_code == 403

        r = await pending.request("DELETE", "/profile", json={"password": PASSWORD})
        assert r.status_code == 200, r.text

        row = await _row(pending_id)
        assert row.deleted_at is not None
        assert row.email != body["email"] and row.username != body["username"]
    finally:
        await pending.aclose()


async def test_a_password_reset_verifies_the_account():
    pending, pending_id, body = await _register_unverified()
    try:
        r = await pending.post(
            "/auth/forgot-password",
            json={"username": body["username"], "email": body["email"]},
        )
        assert r.status_code == 200, r.text
        otp = await plant_known_otp(f"password_reset:{pending_id}")

        r = await pending.post(
            "/auth/reset-password",
            json={
                "username": body["username"],
                "otp": otp,
                "new_password": "AnotherPassw0rd!",
                "new_public_key": "legacy",
                "new_encrypted_private_key": "legacy",
            },
        )
        assert r.status_code == 200, r.text
        assert (await _row(pending_id)).is_verified is True

        r = await pending.post(
            "/auth/login", json={"username": body["username"], "password": "AnotherPassw0rd!"}
        )
        assert r.status_code == 200, r.text
        assert (await pending.get("/profile/me")).status_code == 200
    finally:
        await pending.aclose()


async def test_purge_removes_only_expired_unverified_accounts():
    expired, expired_id, expired_body = await _register_unverified()
    fresh, fresh_id, _ = await _register_unverified()
    verified, verified_id = await _register_user()
    mongo = AsyncIOMotorClient(settings.MONGO_URL, uuidRepresentation="standard")
    audit_log = mongo[settings.MONGO_DB_NAME][audit.COLLECTION]
    try:
        await expired.post(
            "/auth/login", json={"username": expired_body["username"], "password": "wrong-pass"}
        )
        ttl = settings.UNVERIFIED_ACCOUNT_TTL_HOURS
        await _age(expired_id, ttl + 1)
        await _age(verified_id, ttl + 1)

        result = await user_tasks._purge_unverified_accounts()

        assert result.deleted >= 1 and result.failed == 0
        assert await _row(expired_id) is None
        assert await _row(fresh_id) is not None
        assert (await _row(verified_id)).deleted_at is None
        assert await audit_log.count_documents(
            {"event": "login_failed", "user_id": expired_id}
        ) == 0

        # The address and phone number are free for their real owner again.
        async with httpx.AsyncClient(base_url=BASE, headers=rate_limit_bypass_headers()) as anon:
            r = await anon.post("/auth/register", json=expired_body)
            assert r.status_code == 200, r.text
    finally:
        mongo.close()
        for client in (expired, fresh, verified):
            await client.aclose()


async def test_purge_tombstones_an_unverified_account_that_has_chats():
    alice, _ = await _register_user()
    bob, bob_id = await _register_user()
    try:
        r = await alice.post("/chats/private", json={"target_user_id": str(bob_id)})
        assert r.status_code == 200, r.text

        # As left behind by data from before verification was enforced.
        await _execute("UPDATE users SET is_verified = false WHERE id = :u", u=bob_id)
        await _age(bob_id, settings.UNVERIFIED_ACCOUNT_TTL_HOURS + 1)

        result = await user_tasks._purge_unverified_accounts()

        assert result.tombstoned >= 1 and result.failed == 0
        row = await _row(bob_id)
        assert row is not None and row.deleted_at is not None
        assert row.username.startswith("deleted-")
    finally:
        await alice.aclose()
        await bob.aclose()


async def test_deletion_for_the_purge_refuses_an_account_verified_meanwhile():
    client, user_id = await _register_user()
    try:
        async with _session() as db:
            with pytest.raises(AppException) as excinfo:
                await account_deletion_service.delete_account(db, user_id, only_if_unverified=True)
        assert excinfo.value.error_code == "ACCOUNT_VERIFIED"
        assert (await _row(user_id)).deleted_at is None
    finally:
        await client.aclose()


async def test_an_account_verified_before_the_purge_survives_it():
    pending, pending_id, body = await _register_unverified()
    try:
        await _age(pending_id, settings.UNVERIFIED_ACCOUNT_TTL_HOURS + 1)
        otp = await plant_known_otp(f"email-verification:{body['email']}")
        r = await pending.post("/auth/verify-email", json={"email": body["email"], "otp": otp})
        assert r.status_code == 200, r.text

        await user_tasks._purge_unverified_accounts()

        assert (await _row(pending_id)).deleted_at is None
    finally:
        await pending.aclose()
