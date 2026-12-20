"""Account deletion: the gaps the audit listed, the message-purge option, and the retry job."""

import uuid
from datetime import datetime, timedelta, timezone

from app.core.config import settings
from app.domains.users import tasks as user_tasks
from app.domains.users.services import deletion_job_service
from tests.crypto.sealing import send_sealed
from tests.crypto.test_epoch_api import _group_with
from tests.crypto.test_event_stream import _connect, _recv_type
from tests.privacy.gdpr_support import (
    PASSWORD,
    db_session,
    execute,
    mongo,
    register_account,
    scalar,
)


async def _delete(client, **extra):
    return await client.request("DELETE", "/profile", json={"password": PASSWORD, **extra})


async def _run_jobs(user_id):
    return await user_tasks._process_deletion_jobs(user_id)


async def _messages_in(chat_id) -> list[dict]:
    async with mongo() as db:
        return [m async for m in db["messages"].find({"chat_id": chat_id})]


async def _group_with_messages():
    alice, alice_id, _ = await register_account()
    bob, bob_id, _ = await register_account()
    chat_id = await _group_with(alice, bob_id)
    mine = [(await send_sealed(alice, chat_id, f"a{i}")).json()["data"]["_id"] for i in range(3)]
    theirs = (await send_sealed(bob, chat_id, "b0")).json()["data"]["_id"]
    return alice, alice_id, bob, bob_id, chat_id, mine, theirs


# ------------------------------------------------------------------- the message-purge option


async def test_default_deletion_leaves_the_messages_in_place():
    alice, alice_id, bob, bob_id, chat_id, mine, theirs = await _group_with_messages()
    try:
        assert (await _delete(alice)).status_code == 200
        await _run_jobs(alice_id)
        assert len(await _messages_in(chat_id)) == 4
    finally:
        await alice.aclose()
        await bob.aclose()


async def test_delete_messages_removes_every_message_the_account_sent_and_nobody_elses():
    alice, alice_id, bob, bob_id, chat_id, mine, theirs = await _group_with_messages()
    try:
        async with _connect(bob) as ws:
            r = await _delete(alice, delete_messages=True)
            assert r.status_code == 200, r.text

            # The response did not wait for the purge: the job is what finishes it.
            result = await _run_jobs(alice_id)
            assert result.finished == 1 and result.pending == 0

            event = await _recv_type(ws, "messages_purged", timeout=5.0)
            assert event["chat_id"] == str(chat_id)
            assert event["payload"] == {"chat_id": str(chat_id), "sender_id": str(alice_id)}
            assert event["stream_id"], "durable: a client that was offline replays it"

        remaining = await _messages_in(chat_id)
        assert [str(m["_id"]) for m in remaining] == [theirs]

        # Everything is done: nothing is left on the board, and a second run is a no-op.
        async with mongo() as db:
            assert await db["deletion_jobs"].find_one({"_id": alice_id}) is None
            assert await db["security_audit"].count_documents(
                {"user_id": alice_id, "event": "messages_purged"}
            ) >= 1
        again = await _run_jobs(alice_id)
        assert again.finished == 0 and again.pending == 0
    finally:
        await alice.aclose()
        await bob.aclose()


async def test_a_purge_removes_channel_posts_too():
    from tests.crypto.test_account_deletion import _channel
    from tests.crypto.test_channel_api import _post as channel_post
    from tests.crypto.test_epoch_api import _publish_identity

    alice, alice_id, _ = await register_account()
    bob, bob_id, _ = await register_account()
    carol, carol_id, _ = await register_account()
    try:
        _, keys = await _publish_identity(alice, alice_id)
        # An admin besides the owner, so the channel survives the owner's deletion.
        chat_id = await _channel(alice, [bob_id, carol_id])
        r = await alice.post(
            f"/chats/{chat_id}/change-role", json={"user_id": str(bob_id), "role": "admin"}
        )
        assert r.status_code == 200, r.text
        r = await alice.post("/messages/", json={
            "chat_id": str(chat_id), "channel_post": channel_post(keys, chat_id, alice_id),
        })
        assert r.status_code == 201, r.text
        assert len(await _messages_in(chat_id)) == 1

        assert (await _delete(alice, delete_messages=True)).status_code == 200
        await _run_jobs(alice_id)
        assert await _messages_in(chat_id) == []
        assert await scalar("SELECT count(*) FROM chats WHERE id = :c", c=chat_id) == 1
    finally:
        for c in (alice, bob, carol):
            await c.aclose()


class _FakeMinio:
    def __init__(self, failures: int = 0):
        self.deleted: list[tuple[str, str]] = []
        self.failures = failures

    async def delete_key_strict(self, key, bucket):
        if self.failures:
            self.failures -= 1
            raise OSError("store unavailable")
        self.deleted.append((bucket, key))


class _Publisher:
    def __init__(self):
        self.events = []

    async def publish_durable(self, envelope, recipients):
        self.events.append((envelope, set(recipients)))

    publish_ephemeral = publish_durable


async def _sessions():
    from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

    engine = create_async_engine(settings.DATABASE_URL)
    return engine, async_sessionmaker(bind=engine, expire_on_commit=False)


async def test_purged_attachments_are_deleted_unless_something_else_still_uses_them():
    alice, alice_id, _ = await register_account()
    bob, bob_id, _ = await register_account()
    chat_id = await _group_with(alice, bob_id)
    bucket = settings.MINIO_MESSAGE_BUCKET
    own, shared, sticker = (f"{uuid.uuid4()}.bin" for _ in range(3))

    def attachment(key, bucket_name=bucket):
        return {"url": f"http://store/{bucket_name}/{key}", "name": "n", "size": 1}

    try:
        async with mongo() as db:
            await db["messages"].insert_many([
                {"chat_id": chat_id, "sender_id": alice_id, "attachments": [attachment(own)]},
                {"chat_id": chat_id, "sender_id": alice_id, "attachments": [attachment(shared)]},
                # A forward by someone else still points at the same object.
                {"chat_id": chat_id, "sender_id": bob_id, "attachments": [attachment(shared)]},
                {"chat_id": chat_id, "sender_id": alice_id, "attachments": [
                    attachment(sticker, settings.MINIO_STICKER_BUCKET)
                ]},
            ])
            # The request's own choice is what counts (a stale job no longer wins).
            assert (await _delete(alice, delete_messages=True)).status_code == 200

            minio, publisher = _FakeMinio(), _Publisher()
            engine, sessions = await _sessions()
            try:
                job = await db["deletion_jobs"].find_one({"_id": alice_id})
                outcome = await deletion_job_service.run_job(
                    sessions, db, minio, publisher, settings, job
                )
            finally:
                await engine.dispose()

        assert outcome == "finished"
        keys = {k for b, k in minio.deleted if b == bucket}
        assert own in keys
        assert shared not in keys, "another message still references it"
        assert sticker not in keys, "a sticker is a shared asset, not the message's to delete"
        assert all(k != sticker for _, k in minio.deleted)
        assert [e.event_type for e, _ in publisher.events] == ["messages_purged"]
        assert publisher.events[0][1] == {bob_id}
    finally:
        await alice.aclose()
        await bob.aclose()


async def test_a_failed_step_keeps_the_job_and_the_next_run_finishes_it():
    alice, alice_id, bob, bob_id, chat_id, mine, theirs = await _group_with_messages()
    try:
        assert (await _delete(alice, delete_messages=True)).status_code == 200
        async with mongo() as db:
            job = await db["deletion_jobs"].find_one({"_id": alice_id})
            engine, sessions = await _sessions()
            try:
                broken = _FakeMinio(failures=1)  # the first storage delete fails
                outcome = await deletion_job_service.run_job(
                    sessions, db, broken, _Publisher(), settings, job
                )
                assert outcome == "pending"
                kept = await db["deletion_jobs"].find_one({"_id": alice_id})
                assert kept is not None and kept["attempts"] == 1
                assert kept["last_failed_steps"] == ["chat background"]

                outcome = await deletion_job_service.run_job(
                    sessions, db, _FakeMinio(), _Publisher(), settings, kept
                )
                assert outcome == "finished"
                assert await db["deletion_jobs"].find_one({"_id": alice_id}) is None
            finally:
                await engine.dispose()
        assert [str(m["_id"]) for m in await _messages_in(chat_id)] == [theirs]
    finally:
        await alice.aclose()
        await bob.aclose()


async def test_a_job_never_acts_on_an_account_that_was_not_deleted():
    alice, alice_id, bob, bob_id, chat_id, mine, theirs = await _group_with_messages()
    try:
        async with mongo() as db:
            await deletion_job_service.register(db, alice_id, delete_messages=True)
        result = await _run_jobs(alice_id)
        assert result.pending == 1 and result.finished == 0
        assert len(await _messages_in(chat_id)) == 4

        # A job stranded by a failed deletion is dropped once it is clearly stale.
        async with mongo() as db:
            await db["deletion_jobs"].update_one(
                {"_id": alice_id},
                {"$set": {"created_at": datetime.now(timezone.utc) - timedelta(days=2)}},
            )
        result = await _run_jobs(alice_id)
        assert result.discarded == 1
        assert len(await _messages_in(chat_id)) == 4
    finally:
        await alice.aclose()
        await bob.aclose()


async def test_a_refused_deletion_leaves_no_job_behind():
    alice, alice_id, _ = await register_account()
    try:
        r = await alice.request(
            "DELETE", "/profile", json={"password": "wrong", "delete_messages": True}
        )
        assert r.status_code == 401
        async with mongo() as db:
            assert await db["deletion_jobs"].find_one({"_id": alice_id}) is None
    finally:
        await alice.aclose()


async def test_delete_messages_must_be_a_boolean():
    alice, _, _ = await register_account()
    try:
        r = await alice.request(
            "DELETE", "/profile", json={"password": PASSWORD, "delete_messages": "maybe"}
        )
        assert r.status_code == 422
    finally:
        await alice.aclose()


# ---------------------------------------------------------------------- the audit's gaps


async def test_the_tombstone_keeps_no_phone_appearance_settings_or_consent():
    alice, alice_id, body = await register_account()
    try:
        assert (await alice.patch("/profile/privacy", json={"find_by_phone": True})).status_code == 200
        await execute(
            "UPDATE users SET chat_appearance = CAST(:a AS jsonb) WHERE id = :u",
            a='{"background": {"kind": "default"}}', u=alice_id,
        )

        assert (await _delete(alice)).status_code == 200
        async with db_session() as db:
            from sqlalchemy import text

            row = (await db.execute(
                text("SELECT phone_number, chat_appearance, privacy_settings, terms_version, "
                     "terms_accepted_at, age_confirmed_at FROM users WHERE id = :u"),
                {"u": alice_id},
            )).one()
        assert tuple(row) == (None,) * 6

        # The number is free for its real owner again.
        other, _, _ = await register_account(phone_number=body["phone_number"])
        await other.aclose()
    finally:
        await alice.aclose()


async def test_reactions_and_pins_go_from_every_chat_including_ones_the_account_left():
    alice, alice_id, _ = await register_account()
    bob, bob_id, _ = await register_account()
    carol, carol_id, _ = await register_account()
    try:
        left = await _group_with(bob, alice_id)
        kept = await _group_with(bob, alice_id)
        left_msg = (await send_sealed(bob, left, "one")).json()["data"]["_id"]
        kept_msg = (await send_sealed(bob, kept, "two")).json()["data"]["_id"]
        for mid in (left_msg, kept_msg):
            r = await alice.post(f"/messages/{mid}/reactions", json={"emoji": "👍"})
            assert r.status_code == 200, r.text
        # Alice pins in the chat she is about to leave (she is not an admin there, so plant it).
        async with mongo() as db:
            await db["messages"].update_one(
                {"_id": __import__("bson").ObjectId(left_msg)},
                {"$set": {"is_pinned": True, "pinned_by": alice_id}},
            )

        assert (await alice.post(f"/chats/{left}/leave")).status_code == 200
        assert (await _delete(alice)).status_code == 200

        async with mongo() as db:
            assert await db["messages"].count_documents({"reactions.user_id": alice_id}) == 0
            assert await db["messages"].count_documents({"pinned_by": alice_id}) == 0
            pinned = await db["messages"].find_one({"is_pinned": True, "chat_id": left})
            assert pinned is not None, "the pin itself is chat state and stays"
    finally:
        for c in (alice, bob, carol):
            await c.aclose()


async def test_failed_sign_in_records_that_name_the_account_are_removed_in_any_letter_case():
    alice, alice_id, body = await register_account()
    try:
        async with mongo() as db:
            audit = db["security_audit"]
            await audit.insert_many([
                {"event": "login_failed", "user_id": None, "client_ip": "198.51.100.7",
                 "details": {"username": body["username"].upper()},
                 "created_at": datetime.now(timezone.utc)},
                {"event": "login_failed", "user_id": None, "client_ip": "198.51.100.8",
                 "details": {"username": "someone_else_entirely"},
                 "created_at": datetime.now(timezone.utc)},
            ])
            assert (await _delete(alice)).status_code == 200
            assert await audit.count_documents(
                {"event": "login_failed", "details.username": body["username"].upper()}
            ) == 0
            assert await audit.count_documents(
                {"event": "login_failed", "details.username": "someone_else_entirely"}
            ) >= 1
            assert await audit.count_documents(
                {"user_id": alice_id, "client_ip": {"$ne": None}}
            ) == 0
    finally:
        await alice.aclose()


async def test_the_deletion_records_no_address_digests_after_an_email_change():
    alice, alice_id, _ = await register_account()
    try:
        async with mongo() as db:
            await db["security_audit"].insert_one({
                "event": "email_changed", "user_id": alice_id, "client_ip": None,
                "details": {"email_hmac": "a" * 64, "old_email_hmac": "b" * 64},
                "created_at": datetime.now(timezone.utc),
            })
            assert (await _delete(alice)).status_code == 200
            doc = await db["security_audit"].find_one({"event": "email_changed", "user_id": alice_id})
            assert doc is not None and "email_hmac" not in doc["details"]
            assert "old_email_hmac" not in doc["details"]
    finally:
        await alice.aclose()


async def test_a_store_failure_during_the_purge_orphans_nothing_and_the_retry_finishes():
    alice, alice_id, _ = await register_account()
    bob, bob_id, _ = await register_account()
    chat_id = await _group_with(alice, bob_id)
    key = f"{uuid.uuid4()}.bin"
    url = f"http://store/{settings.MINIO_MESSAGE_BUCKET}/{key}"
    try:
        async with mongo() as db:
            await db["messages"].insert_one({
                "chat_id": chat_id, "sender_id": alice_id,
                "attachments": [{"url": url, "name": "n", "size": 1}],
            })
            assert (await _delete(alice, delete_messages=True)).status_code == 200
            engine, sessions = await _sessions()
            try:
                job = await db["deletion_jobs"].find_one({"_id": alice_id})
                # Fail every storage call: the avatar/background steps and the attachment alike.
                broken = _FakeMinio(failures=1000)
                outcome = await deletion_job_service.run_job(
                    sessions, db, broken, _Publisher(), settings, job
                )
                assert outcome == "pending"
                # The document that names the object is still there, so a retry can find it.
                assert len(await _messages_in(chat_id)) == 1

                healthy = _FakeMinio()
                kept = await db["deletion_jobs"].find_one({"_id": alice_id})
                outcome = await deletion_job_service.run_job(
                    sessions, db, healthy, _Publisher(), settings, kept
                )
                assert outcome == "finished"
                assert (settings.MINIO_MESSAGE_BUCKET, key) in healthy.deleted
                assert await _messages_in(chat_id) == []
            finally:
                await engine.dispose()
    finally:
        await alice.aclose()
        await bob.aclose()


async def test_the_current_requests_choice_wins_over_a_stale_job():
    user_id = uuid.uuid4()
    async with mongo() as db:
        try:
            await deletion_job_service.register(db, user_id, delete_messages=True)
            await deletion_job_service.register(db, user_id, delete_messages=False)
            assert (await db["deletion_jobs"].find_one({"_id": user_id}))["delete_messages"] is False
            await deletion_job_service.register(db, user_id, delete_messages=True)
            assert (await db["deletion_jobs"].find_one({"_id": user_id}))["delete_messages"] is True

            # Once the deletion has committed, a request that lost the race can only ask for more.
            await deletion_job_service.attach_outcome(
                db, user_id, avatar_url=None, sticker_urls=[], old_username=""
            )
            await deletion_job_service.register(db, user_id, delete_messages=False)
            assert (await db["deletion_jobs"].find_one({"_id": user_id}))["delete_messages"] is True
        finally:
            await db["deletion_jobs"].delete_one({"_id": user_id})
