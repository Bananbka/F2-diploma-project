"""Shared helpers for the GDPR suites. They talk to the running stack like the other `*_api` suites."""

import contextlib
import uuid

import httpx
from motor.motor_asyncio import AsyncIOMotorClient
from redis.asyncio import Redis
from sqlalchemy import text
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app.core.config import settings
from tests.crypto.otp_helpers import plant_known_otp
from tests.crypto.test_identity_api import BASE, rate_limit_bypass_headers

PASSWORD = "TestPassw0rd!"


def registration_body(**overrides) -> dict:
    suffix = uuid.uuid4().hex[:10]
    body = {
        "full_name": "Gdpr Test",
        "username": f"gdpr{suffix}",
        "password": PASSWORD,
        "email": f"gdpr{suffix}@example.com",
        "phone_number": f"+38050{uuid.uuid4().int % 10_000_000:07d}",
        "public_key": "legacy",
        "encrypted_private_key": "legacy",
        "confirm_age": True,
        "accepted_terms_version": settings.TERMS_VERSION,
    }
    body.update(overrides)
    return {k: v for k, v in body.items() if v is not ...}


async def register_account(**overrides) -> tuple[httpx.AsyncClient, uuid.UUID, dict]:
    """Register, verify and sign in. Pass `field=...` (Ellipsis) to omit a field, `None` to null it."""
    client = httpx.AsyncClient(base_url=BASE, timeout=30.0, headers=rate_limit_bypass_headers())
    for _ in range(5):
        body = registration_body(**overrides)
        r = await client.post("/auth/register", json=body)
        # A generated number can collide with an earlier run's: the space is only 10^7 wide.
        if "phone_number" not in overrides and r.status_code == 409:
            if r.json().get("error_code") == "INVALID_PHONE":
                continue
        break
    assert r.status_code == 200, r.text
    user_id = uuid.UUID(r.json()["data"]["id"])

    otp = await plant_known_otp(f"email-verification:{body['email']}")
    r = await client.post("/auth/verify-email", json={"email": body["email"], "otp": otp})
    assert r.status_code == 200, r.text
    r = await client.post(
        "/auth/login", json={"username": body["username"], "password": PASSWORD}
    )
    assert r.status_code == 200, r.text
    return client, user_id, body


@contextlib.asynccontextmanager
async def db_session():
    engine = create_async_engine(settings.DATABASE_URL)
    try:
        async with async_sessionmaker(bind=engine, expire_on_commit=False)() as db:
            yield db
    finally:
        await engine.dispose()


async def scalar(sql: str, **params):
    async with db_session() as db:
        return (await db.execute(text(sql), params)).scalar()


async def execute(sql: str, **params) -> None:
    async with db_session() as db:
        await db.execute(text(sql), params)
        await db.commit()


@contextlib.asynccontextmanager
async def mongo():
    client = AsyncIOMotorClient(settings.MONGO_URL, uuidRepresentation="standard")
    try:
        yield client[settings.MONGO_DB_NAME]
    finally:
        client.close()


@contextlib.asynccontextmanager
async def redis_client():
    client = Redis.from_url(settings.REDIS_URL, decode_responses=True)
    try:
        yield client
    finally:
        await client.aclose()
