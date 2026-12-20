"""What account deletion leaves to do after Postgres has committed, kept until it is done.

Deleting an account is one Postgres transaction, but some of it cannot join that transaction: the
object store, reactions and pins in MongoDB, the audit log, and, when the owner asked for it, every
message they wrote. Each used to run once, inline, and swallow its own failure, so an outage at the
wrong moment left the data behind with nothing to notice and nothing to retry.

A job is a MongoDB document keyed by the user id. It is written *before* the deletion commits, so
the owner's choice survives a crash between the commit and the response, and removed only when every
step has succeeded. A Celery task re-runs whatever is still on the board (see
`users.tasks.process_deletion_jobs_task`), and every step is idempotent: deleting an object that is
already gone succeeds, and a purge of messages that are already gone finds none.

A job never acts on an account that has not actually been deleted. The row is checked first, so a
job left behind by a deletion that failed is discarded rather than executed.

Personal data in a job is limited to what the retry cannot do without, and goes with the job: the
avatar and sticker object keys (random names) and a keyed digest of the old username.
"""

import uuid
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone

from loguru import logger
from motor.motor_asyncio import AsyncIOMotorDatabase
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from app.core import audit
from app.core.audit import AuditEvent
from app.core.config import Settings
from app.domains.chats.models import ChatParticipant
from app.domains.messages.schemas.ws_schemas import WSEventType, WSMessageEnvelope
from app.domains.users.models import User
from app.domains.users.services import account_deletion_service
from app.infrastructure.minio import MinioClient
from app.infrastructure.services.event_publisher import EventPublisher

COLLECTION = "deletion_jobs"

# A job whose account was never deleted (the deletion failed after the job was written, and the
# route could not remove it either) is dropped after this long.
STALE_UNDELETED_JOB = timedelta(days=1)

PURGE_BATCH = 500


@dataclass
class JobRunResult:
    finished: int = 0
    pending: int = 0
    discarded: int = 0


async def register(
    mongo_db: AsyncIOMotorDatabase, user_id: uuid.UUID, *, delete_messages: bool
) -> None:
    """Record the intent.

    While the deletion has not committed, the current request's choice wins: a stale job left by an
    earlier failed attempt must not override a later "keep my messages". Once the deletion has
    committed (`attach_outcome` has run, which always writes `username_hmac`) the job is owned by
    the request that won; a concurrent loser may only ask for more deletion, never less.
    """
    from pymongo.errors import DuplicateKeyError

    jobs = mongo_db[COLLECTION]
    now = datetime.now(timezone.utc)
    try:
        await jobs.update_one(
            {"_id": user_id, "username_hmac": {"$exists": False}},
            {
                "$setOnInsert": {"created_at": now, "attempts": 0},
                "$set": {"updated_at": now, "delete_messages": delete_messages},
            },
            upsert=True,
        )
    except DuplicateKeyError:
        # The job exists and its deletion already committed: only escalate.
        if delete_messages:
            await jobs.update_one(
                {"_id": user_id},
                {"$max": {"delete_messages": True}, "$set": {"updated_at": now}},
            )


async def attach_outcome(
    mongo_db: AsyncIOMotorDatabase,
    user_id: uuid.UUID,
    *,
    avatar_url: str | None,
    sticker_urls: list[str],
    old_username: str,
) -> None:
    await mongo_db[COLLECTION].update_one(
        {"_id": user_id},
        {
            "$set": {
                "avatar_url": avatar_url,
                "sticker_urls": sticker_urls,
                "username_hmac": audit.username_digest(old_username) if old_username else None,
            }
        },
        upsert=True,
    )


async def discard(mongo_db: AsyncIOMotorDatabase, user_id: uuid.UUID) -> None:
    await mongo_db[COLLECTION].delete_one({"_id": user_id})


async def _delete_object(minio: MinioClient, url_or_key: str, bucket: str) -> None:
    await minio.delete_key_strict(url_or_key.rsplit("/", 1)[-1], bucket)


async def _purge_chat(
    mongo_db: AsyncIOMotorDatabase,
    minio: MinioClient,
    config: Settings,
    chat_id: uuid.UUID,
    user_id: uuid.UUID,
) -> int:
    """Delete one sender's messages in one chat, in batches, then the objects only they used."""
    messages = mongo_db["messages"]
    removed = 0
    message_bucket_marker = f"/{config.MINIO_MESSAGE_BUCKET}/"

    while True:
        batch = [
            doc
            async for doc in messages.find(
                {"chat_id": chat_id, "sender_id": user_id},
                {"attachments.url": 1, "is_control": 1},
            ).limit(PURGE_BATCH)
        ]
        if not batch:
            return removed

        ids = [doc["_id"] for doc in batch]
        urls = {
            attachment["url"]
            for doc in batch
            for attachment in (doc.get("attachments") or [])
            # Keyed on where the object actually lives, never on the client-supplied `kind`:
            # stickers are shared public assets and are not this message's to delete.
            if attachment.get("url") and message_bucket_marker in attachment["url"]
        }
        poll_ids = [str(doc["_id"]) for doc in batch if not doc.get("is_control")]

        # Objects first, documents second. The document is the only record of which objects the
        # batch owned, so it must outlive the deletion of them: if the store fails here nothing is
        # orphaned and the retry finds the same batch. Deleting an absent object succeeds, so a
        # repeat after a crash between the two steps is harmless.
        for url in urls:
            # Another message may reference the same object (a forward); it keeps it. The batch
            # itself is excluded, since its documents are still present.
            if await messages.find_one(
                {"attachments.url": url, "_id": {"$nin": ids}}, {"_id": 1}
            ):
                continue
            await _delete_object(minio, url, config.MINIO_MESSAGE_BUCKET)

        await messages.delete_many({"_id": {"$in": ids}})
        if poll_ids:
            # Votes and close markers are meaningless without their poll (same rule as a single
            # message delete).
            await messages.delete_many(
                {"chat_id": chat_id, "is_control": True, "poll_message_id": {"$in": poll_ids}}
            )
        removed += len(ids)


async def _notify_purged(
    sessions: async_sessionmaker[AsyncSession],
    publisher: EventPublisher,
    chat_id: uuid.UUID,
    user_id: uuid.UUID,
) -> None:
    async with sessions() as db:
        recipient_ids = list(
            (
                await db.execute(
                    select(ChatParticipant.user_id)
                    .join(User, User.id == ChatParticipant.user_id)
                    .where(
                        ChatParticipant.chat_id == chat_id,
                        ChatParticipant.user_id != user_id,
                        User.deleted_at.is_(None),
                    )
                )
            ).scalars()
        )
    if not recipient_ids:
        return

    await publisher.publish_durable(
        WSMessageEnvelope(
            event_type=WSEventType.MESSAGES_PURGED,
            chat_id=chat_id,
            payload={"chat_id": str(chat_id), "sender_id": str(user_id)},
        ),
        recipient_ids,
    )


async def purge_user_messages(
    sessions: async_sessionmaker[AsyncSession],
    mongo_db: AsyncIOMotorDatabase,
    minio: MinioClient,
    publisher: EventPublisher,
    config: Settings,
    user_id: uuid.UUID,
) -> int:
    """Delete every message `user_id` sent, in every chat. Returns how many were removed.

    The affected chats are written to the job *before* anything is deleted and removed again only
    once their participants have been told, so a crash between the delete and the notice repeats the
    notice (harmless) instead of dropping it.
    """
    jobs = mongo_db[COLLECTION]
    messages = mongo_db["messages"]

    chat_ids = await messages.distinct("chat_id", {"sender_id": user_id})
    if chat_ids:
        await jobs.update_one(
            {"_id": user_id}, {"$addToSet": {"pending_notice": {"$each": chat_ids}}}
        )

    job = await jobs.find_one({"_id": user_id}, {"pending_notice": 1}) or {}
    to_notify = list(job.get("pending_notice") or [])

    removed = 0
    for chat_id in to_notify:
        removed += await _purge_chat(mongo_db, minio, config, chat_id, user_id)
        await _notify_purged(sessions, publisher, chat_id, user_id)
        await jobs.update_one({"_id": user_id}, {"$pull": {"pending_notice": chat_id}})

    return removed


async def run_job(
    sessions: async_sessionmaker[AsyncSession],
    mongo_db: AsyncIOMotorDatabase,
    minio: MinioClient,
    publisher: EventPublisher,
    config: Settings,
    job: dict,
) -> str:
    """Run one job. Returns "finished", "pending" (something failed; will be retried) or "discarded"."""
    user_id: uuid.UUID = job["_id"]
    jobs = mongo_db[COLLECTION]

    async with sessions() as db:
        row = (
            await db.execute(select(User.deleted_at).where(User.id == user_id))
        ).one_or_none()

    # No row at all is a hard-deleted never-verified account: nothing to protect, cleanup applies.
    if row is not None and row.deleted_at is None:
        age = datetime.now(timezone.utc) - job["created_at"].replace(tzinfo=timezone.utc)
        if age > STALE_UNDELETED_JOB:
            await jobs.delete_one({"_id": user_id})
            return "discarded"
        return "pending"

    failures: list[str] = []

    async def step(label: str, awaitable) -> None:
        try:
            await awaitable
        except Exception as exc:
            # The type only: a storage or driver message can quote keys or addresses.
            failures.append(label)
            logger.error(f"deletion job step failed ({label}) for {user_id}: {type(exc).__name__}")

    if job.get("avatar_url"):
        await step("avatar", _delete_object(minio, job["avatar_url"], config.MINIO_AVATAR_BUCKET))
    await step(
        "chat background",
        minio.delete_key_strict(f"chat-backgrounds/{user_id}", config.MINIO_MESSAGE_BUCKET),
    )
    for url in job.get("sticker_urls") or []:
        await step("sticker", _delete_object(minio, url, config.MINIO_STICKER_BUCKET))

    messages = mongo_db["messages"]
    await step(
        "reactions",
        messages.update_many(
            {"reactions.user_id": user_id}, {"$pull": {"reactions": {"user_id": user_id}}}
        ),
    )
    await step(
        "pins", messages.update_many({"pinned_by": user_id}, {"$set": {"pinned_by": None}})
    )

    await step(
        "audit",
        account_deletion_service.scrub_audit_log_strict(
            mongo_db, user_id, None, job.get("username_hmac")
        ),
    )

    if job.get("delete_messages"):
        removed_holder: list[int] = []

        async def purge() -> None:
            removed_holder.append(
                await purge_user_messages(sessions, mongo_db, minio, publisher, config, user_id)
            )

        await step("messages", purge())
        if removed_holder and removed_holder[0]:
            # Count only; never content, never the chats.
            await audit.record(
                mongo_db,
                AuditEvent.MESSAGES_PURGED,
                user_id=user_id,
                details={"removed": removed_holder[0]},
            )

    if failures:
        await jobs.update_one(
            {"_id": user_id},
            {
                "$inc": {"attempts": 1},
                "$set": {"last_failed_steps": failures, "updated_at": datetime.now(timezone.utc)},
            },
        )
        return "pending"

    await jobs.delete_one({"_id": user_id})
    return "finished"


async def run_pending(
    sessions: async_sessionmaker[AsyncSession],
    mongo_db: AsyncIOMotorDatabase,
    minio: MinioClient,
    publisher: EventPublisher,
    config: Settings,
    *,
    only: uuid.UUID | None = None,
) -> JobRunResult:
    result = JobRunResult()
    query = {"_id": only} if only is not None else {}
    jobs = [job async for job in mongo_db[COLLECTION].find(query)]

    for job in jobs:
        try:
            outcome = await run_job(sessions, mongo_db, minio, publisher, config, job)
        except Exception as exc:
            logger.error(f"deletion job crashed for {job['_id']}: {type(exc).__name__}")
            outcome = "pending"
        setattr(result, outcome, getattr(result, outcome) + 1)
    return result
