"""The GDPR migration against a scratch database: schema, drift, and a downgrade that refuses to lie."""

import asyncio
import os
import subprocess
import sys
import uuid
from pathlib import Path

from sqlalchemy import text
from sqlalchemy.engine import make_url
from sqlalchemy.ext.asyncio import create_async_engine

from app.core.config import settings as app_settings

API_DIR = Path(__file__).resolve().parents[2]
REVISION = "a1c5e7b93d20"
BEFORE = "d2b8f4a6c1e9"


def _alembic(database_url: str, *args: str) -> subprocess.CompletedProcess:
    env = {**os.environ, "DATABASE_URL": database_url}
    return subprocess.run(
        [sys.executable, "-m", "alembic", *args],
        cwd=API_DIR, env=env, capture_output=True, text=True, timeout=300,
    )


async def test_upgrade_downgrade_cycle_has_no_drift_and_protects_phoneless_accounts():
    scratch = f"migtest_{uuid.uuid4().hex[:12]}"
    base = make_url(app_settings.DATABASE_URL)
    admin = create_async_engine(base.set(database="postgres"), isolation_level="AUTOCOMMIT")
    scratch_url = base.set(database=scratch).render_as_string(hide_password=False)
    run = lambda *a: asyncio.to_thread(_alembic, scratch_url, *a)  # noqa: E731

    try:
        async with admin.connect() as conn:
            await conn.execute(text(f'CREATE DATABASE "{scratch}"'))

        result = await run("upgrade", BEFORE)
        assert result.returncode == 0, result.stderr[-2000:]

        user_id = uuid.uuid4()
        engine = create_async_engine(scratch_url)
        async with engine.begin() as conn:
            await conn.execute(text(
                "INSERT INTO users (id, full_name, username, phone_number, hashed_password, email, "
                "is_verified, public_key, encrypted_private_key, is_active) VALUES "
                "(:u, 'n', 'olduser', '+380500000001', 'h', 'old@example.com', true, 'k', 'k', true)"
            ), {"u": user_id})

        # Existing accounts survive with no consent record and default (NULL) privacy settings.
        result = await run("upgrade", "head")
        assert result.returncode == 0, (result.stdout + result.stderr)[-2000:]
        async with engine.connect() as conn:
            row = (await conn.execute(text(
                "SELECT phone_number, terms_version, terms_accepted_at, age_confirmed_at, "
                "privacy_settings FROM users WHERE id = :u"), {"u": user_id})).one()
            assert row.phone_number == "+380500000001"
            assert row[1:] == (None, None, None, None)
            nullable = (await conn.execute(text(
                "SELECT is_nullable FROM information_schema.columns "
                "WHERE table_name = 'users' AND column_name = 'phone_number'"))).scalar()
            assert nullable == "YES"
            assert (await conn.execute(text("SELECT to_regclass('user_blocks')"))).scalar() == "user_blocks"

        result = await run("check")
        assert result.returncode == 0, (result.stdout + result.stderr)[-2000:]

        # The block table's constraints do their job.
        other = uuid.uuid4()
        async with engine.begin() as conn:
            await conn.execute(text(
                "INSERT INTO users (id, full_name, username, phone_number, hashed_password, email, "
                "is_verified, public_key, encrypted_private_key, is_active) VALUES "
                "(:u, 'n', 'nophone', NULL, 'h', 'nophone@example.com', true, 'k', 'k', true)"
            ), {"u": other})
            await conn.execute(text(
                "INSERT INTO user_blocks (blocker_id, blocked_id) VALUES (:a, :b)"
            ), {"a": user_id, "b": other})
        try:
            async with engine.begin() as conn:
                await conn.execute(text(
                    "INSERT INTO user_blocks (blocker_id, blocked_id) VALUES (:a, :a)"
                ), {"a": user_id})
            raise AssertionError("a self-block must be refused by the database")
        except AssertionError:
            raise
        except Exception as exc:
            assert "ck_user_blocks_not_self" in str(exc)

        # A phone-less account makes NOT NULL impossible to restore: the downgrade says so, and
        # changes nothing (no column dropped half way).
        result = await run("downgrade", BEFORE)
        output = result.stdout + result.stderr
        assert result.returncode != 0 and "downgrade aborted" in output
        async with engine.connect() as conn:
            assert (await conn.execute(text("SELECT to_regclass('user_blocks')"))).scalar() == "user_blocks"
            assert (await conn.execute(text(
                "SELECT count(*) FROM information_schema.columns "
                "WHERE table_name = 'users' AND column_name = 'privacy_settings'"))).scalar() == 1

        async with engine.begin() as conn:
            await conn.execute(text("UPDATE users SET phone_number = '+380500000002' WHERE id = :u"),
                               {"u": other})
        await engine.dispose()

        for args in (("downgrade", BEFORE), ("upgrade", "head")):
            result = await run(*args)
            assert result.returncode == 0, f"{args}: {(result.stdout + result.stderr)[-2000:]}"
        result = await run("check")
        assert result.returncode == 0, (result.stdout + result.stderr)[-2000:]
    finally:
        async with admin.connect() as conn:
            await conn.execute(text(f'DROP DATABASE IF EXISTS "{scratch}" WITH (FORCE)'))
        await admin.dispose()
