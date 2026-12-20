"""Removal of accounts that never confirmed their email address.

Such an account holds an address and a phone number nobody has proved they own, and keeps their
real owner from registering with them. After `UNVERIFIED_ACCOUNT_TTL_HOURS` it goes:

  * normally the row is deleted outright, since an unverified account cannot create anything;
  * one that nevertheless has chats, keys, invite links, sticker packs or messages (added by someone
    else, or created before verification was enforced) becomes a tombstone through
    `account_deletion_service`, which keeps what other people's history depends on.

Both paths re-check "still unverified" under a row lock, and `verify-email` takes the same lock, so
an account being verified at the same moment is not removed.
"""

import uuid
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone

from loguru import logger
from motor.motor_asyncio import AsyncIOMotorDatabase
from sqlalchemy import delete, exists, or_, select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from app.core import audit
from app.core.audit import AuditEvent
from app.core.config import Settings
from app.core.exceptions import AppException
from app.domains.chats.models import Chat, ChatInviteLink, ChatParticipant
from app.domains.crypto.models import (
    SenderKeyDistribution,
    SenderKeyGrant,
    UserDevice,
    UserIdentityKey,
)
from app.domains.stickers.models import StickerPack
from app.domains.users.models import User
from app.domains.users.services import account_deletion_service, deletion_job_service
from app.infrastructure.minio import MinioClient
from app.infrastructure.services.event_publisher import EventPublisher

AUTHOR_QUERY_CHUNK = 1000

# Rows whose existence means a plain delete would damage someone else's data or strand an object.
# Contacts, folders and pack subscriptions are not listed: they cascade and nothing depends on them.
_DEPENDENT_COLUMNS = (
    ChatParticipant.user_id,
    ChatInviteLink.created_by,
    UserDevice.user_id,
    UserIdentityKey.user_id,
    SenderKeyDistribution.sender_user_id,
    SenderKeyGrant.recipient_user_id,
    StickerPack.owner_id,
)


@dataclass
class PurgeResult:
    deleted: int = 0
    tombstoned: int = 0
    skipped: int = 0
    failed: int = 0


def _is_expired_unverified(cutoff: datetime):
    return (
        User.is_verified.is_(False),
        User.deleted_at.is_(None),
        User.created_at < cutoff,
    )


async def _has_dependents(db: AsyncSession, user_id: uuid.UUID) -> bool:
    return bool(
        await db.scalar(
            select(or_(*(exists().where(column == user_id) for column in _DEPENDENT_COLUMNS)))
        )
    )


async def _message_authors(
    mongo_db: AsyncIOMotorDatabase, user_ids: list[uuid.UUID]
) -> set[uuid.UUID]:
    authors: set[uuid.UUID] = set()
    for start in range(0, len(user_ids), AUTHOR_QUERY_CHUNK):
        chunk = user_ids[start : start + AUTHOR_QUERY_CHUNK]
        authors.update(
            await mongo_db["messages"].distinct("sender_id", {"sender_id": {"$in": chunk}})
        )
    return authors


async def _cleanup_deleted_row(
    sessions: async_sessionmaker[AsyncSession],
    mongo_db: AsyncIOMotorDatabase,
    minio: MinioClient,
    config: Settings,
    user_id: uuid.UUID,
    username: str,
    avatar_url: str | None,
) -> None:
    """Best-effort cleanup outside Postgres after a hard delete. Never raises."""
    safely = account_deletion_service.safely

    async def delete_avatar() -> None:
        # The url may be one somebody else also displays; only an unreferenced object goes.
        async with sessions() as db:
            used = await db.scalar(
                select(
                    or_(
                        exists().where(User.avatar_url == avatar_url),
                        exists().where(Chat.avatar_url == avatar_url),
                    )
                )
            )
        if not used:
            await minio.delete_file(avatar_url, config.MINIO_AVATAR_BUCKET)

    if avatar_url:
        await safely("avatar", delete_avatar())
    await safely(
        "chat background",
        minio.delete_key(f"chat-backgrounds/{user_id}", config.MINIO_MESSAGE_BUCKET),
    )
    await account_deletion_service.scrub_audit_log(mongo_db, user_id, username)


async def _purge_one(
    sessions: async_sessionmaker[AsyncSession],
    mongo_db: AsyncIOMotorDatabase,
    minio: MinioClient,
    publisher: EventPublisher,
    config: Settings,
    user_id: uuid.UUID,
    cutoff: datetime,
    wrote_messages: bool,
) -> str:
    """Remove one account. Returns the `PurgeResult` field to count it under."""
    async with sessions() as db:
        # The lock also blocks any insert referencing this user, so nothing can start depending on
        # the account between the check below and the delete.
        user = (
            await db.execute(
                select(User)
                .where(User.id == user_id, *_is_expired_unverified(cutoff))
                .with_for_update()
            )
        ).scalar_one_or_none()
        if user is None:
            return "skipped"

        if not wrote_messages and not await _has_dependents(db, user_id):
            username, avatar_url = user.username, user.avatar_url
            # A bulk delete, so the database's ON DELETE rules apply rather than ORM cascades.
            await db.execute(delete(User).where(User.id == user_id))
            await db.commit()
            outcome = None
        else:
            # Release the row first: deletion locks the chats before the user row, and taking them
            # in the other order could deadlock. It re-checks "unverified" under its own lock.
            await db.rollback()
            try:
                outcome = await account_deletion_service.delete_account(
                    db, user_id, mongo_db, only_if_unverified=True
                )
            except AppException:
                return "skipped"

    safely = account_deletion_service.safely
    await safely(
        "audit",
        audit.record(
            mongo_db,
            AuditEvent.ACCOUNT_DELETED,
            user_id=user_id,
            details={"reason": "unverified_expired"},
        ),
    )

    if outcome is None:
        await _cleanup_deleted_row(
            sessions, mongo_db, minio, config, user_id, username, avatar_url
        )
        return "deleted"

    await safely("notify", account_deletion_service.notify_chats(publisher, outcome))
    # Recorded so that a storage or Mongo failure in the purge below is retried, not forgotten.
    await safely("job", deletion_job_service.register(mongo_db, user_id, delete_messages=False))
    await safely(
        "job",
        deletion_job_service.attach_outcome(
            mongo_db,
            user_id,
            avatar_url=outcome.avatar_url,
            sticker_urls=outcome.sticker_urls,
            old_username=outcome.old_username,
        ),
    )
    await safely(
        "purge",
        account_deletion_service.purge_outside_postgres(mongo_db, minio, config, outcome),
    )
    return "tombstoned"


async def purge_unverified_accounts(
    sessions: async_sessionmaker[AsyncSession],
    mongo_db: AsyncIOMotorDatabase,
    minio: MinioClient,
    publisher: EventPublisher,
    config: Settings,
) -> PurgeResult:
    """Remove every account still unverified `UNVERIFIED_ACCOUNT_TTL_HOURS` after registration.

    One account failing does not stop the others; it is retried on the next run.
    """
    cutoff = datetime.now(timezone.utc) - timedelta(hours=config.UNVERIFIED_ACCOUNT_TTL_HOURS)

    async with sessions() as db:
        candidates = list(
            (await db.execute(select(User.id).where(*_is_expired_unverified(cutoff)))).scalars()
        )

    result = PurgeResult()
    if not candidates:
        return result

    authors = await _message_authors(mongo_db, candidates)

    for user_id in candidates:
        try:
            counter = await _purge_one(
                sessions,
                mongo_db,
                minio,
                publisher,
                config,
                user_id,
                cutoff,
                user_id in authors,
            )
        except Exception as exc:
            # The type only: a database error message can quote the account's own values.
            logger.error(f"unverified account purge failed for {user_id}: {type(exc).__name__}")
            counter = "failed"
        setattr(result, counter, getattr(result, counter) + 1)

    return result
