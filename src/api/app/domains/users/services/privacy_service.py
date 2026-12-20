"""Privacy settings, blocking, and who may see a user's presence, typing and read receipts.

**Reciprocal by design.** An event of kind K from user A reaches user B only if A has K enabled and
B has K enabled, and neither has blocked the other. Someone who hides their own typing indicator therefore
does not see anyone else's either; that is what makes the switch honest rather than a one-way
mirror.

Only the outgoing *broadcast* is filtered. Reading a chat still advances the reader's own
`last_read_message_id` and unread counts whatever the receipt setting says, and a user's own other
devices always receive their own events.
"""

import uuid
from collections.abc import Iterable
from typing import Literal

from sqlalchemy import delete, select
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.ext.asyncio import AsyncSession

from app.domains.chats.models import ChatParticipant
from app.domains.messages.schemas.ws_schemas import WSEventType, WSMessageEnvelope
from app.domains.users.models import User, UserBlock
from app.domains.users.schemas.profile_schemas import PrivacySettings
from app.infrastructure.postgres import AsyncSessionLocal
from app.infrastructure.services.event_publisher import EventPublisher

EventKind = Literal["online", "typing", "read_receipts"]

_KEY_FOR_KIND: dict[str, str] = {
    "online": "show_online",
    "typing": "show_typing",
    "read_receipts": "send_read_receipts",
}

DEFAULT_PRIVACY: dict[str, bool] = PrivacySettings().model_dump()


def effective_settings(raw: dict | None) -> dict[str, bool]:
    """Stored settings with every missing or malformed value replaced by its default."""
    merged = dict(DEFAULT_PRIVACY)
    if isinstance(raw, dict):
        for key in DEFAULT_PRIVACY:
            if isinstance(raw.get(key), bool):
                merged[key] = raw[key]
    return merged


def privacy_of(user: User) -> PrivacySettings:
    return PrivacySettings(**effective_settings(user.privacy_settings))


async def update_privacy(
    db: AsyncSession, user: User, changes: dict[str, bool]
) -> tuple[PrivacySettings, dict[str, bool]]:
    """Apply a partial update. Commits. Returns the new settings and the keys that actually changed."""
    before = effective_settings(user.privacy_settings)
    after = {**before, **changes}
    changed = {k: v for k, v in after.items() if before[k] != v}

    # Assigned as a fresh dict so SQLAlchemy sees the JSONB column as modified.
    user.privacy_settings = after
    await db.commit()
    await db.refresh(user)
    return PrivacySettings(**after), changed


# --------------------------------------------------------------------------- fan-out filtering


async def filter_recipients(
    db: AsyncSession,
    sender_id: uuid.UUID,
    candidate_ids: Iterable[uuid.UUID],
    kind: EventKind,
) -> list[uuid.UUID]:
    """The candidates who may receive an event of `kind` from `sender_id`.

    One query for the recipients' settings and one for the sender's blocks; both are indexed
    primary-key or composite-key reads, so this is cheap enough for the typing hot path.
    """
    candidates = set(candidate_ids)
    own = {sender_id} & candidates
    others = candidates - {sender_id}
    key = _KEY_FOR_KIND[kind]

    sender_raw = await db.scalar(select(User.privacy_settings).where(User.id == sender_id))
    if not effective_settings(sender_raw)[key]:
        return list(own)

    if not others:
        return list(own)

    rows = (
        await db.execute(
            select(User.id, User.privacy_settings).where(User.id.in_(others))
        )
    ).all()
    allowed = {row.id for row in rows if effective_settings(row.privacy_settings)[key]}

    if allowed:
        # Both directions, matching the chat-creation rule: if either side blocked the other,
        # nothing flows either way.
        pairs = (
            await db.execute(
                select(UserBlock.blocker_id, UserBlock.blocked_id).where(
                    ((UserBlock.blocker_id == sender_id) & UserBlock.blocked_id.in_(allowed))
                    | ((UserBlock.blocked_id == sender_id) & UserBlock.blocker_id.in_(allowed))
                )
            )
        ).all()
        allowed -= {b if a == sender_id else a for a, b in pairs}

    return list(allowed | own)


async def _peer_ids(db: AsyncSession, user_id: uuid.UUID) -> list[uuid.UUID]:
    my_chats = select(ChatParticipant.chat_id).where(ChatParticipant.user_id == user_id)
    return list(
        (
            await db.execute(
                select(ChatParticipant.user_id)
                .where(ChatParticipant.chat_id.in_(my_chats), ChatParticipant.user_id != user_id)
                .distinct()
            )
        ).scalars()
    )


def presence_envelope(user_id: uuid.UUID, online: bool) -> WSMessageEnvelope:
    return WSMessageEnvelope(
        event_type=WSEventType.USER_ONLINE if online else WSEventType.USER_OFFLINE,
        user_id=user_id,
        payload={"user_id": str(user_id), "online": online},
    )


async def broadcast_presence(
    publisher: EventPublisher,
    user_id: uuid.UUID,
    online: bool,
    *,
    respect_privacy: bool = True,
) -> None:
    """Tell this user's conversation partners that they came online or went offline.

    `respect_privacy=False` is for retracting: when someone hides their status or blocks a person
    while connected, "offline" must reach everyone who was told "online", whatever the settings now
    say.

    Fan-out is per-user, so the peers have to be resolved from Postgres first, in a short session
    closed before the publish: a socket must not hold a pooled connection while it waits on Redis.
    """
    async with AsyncSessionLocal() as db:
        peer_ids = await _peer_ids(db, user_id)
        if respect_privacy and peer_ids:
            peer_ids = await filter_recipients(db, user_id, peer_ids, "online")

    if not peer_ids:
        return

    # Ephemeral: presence is a fact about now, and a replayed "online" would be a lie.
    await publisher.publish_ephemeral(presence_envelope(user_id, online), peer_ids)


async def is_connected(redis, user_id: uuid.UUID) -> bool:
    return int(await redis.get(f"presence:{user_id}") or 0) > 0


# --------------------------------------------------------------------------- blocking


async def is_blocked_either_way(db: AsyncSession, a: uuid.UUID, b: uuid.UUID) -> bool:
    return (
        await db.scalar(
            select(UserBlock.blocker_id)
            .where(
                ((UserBlock.blocker_id == a) & (UserBlock.blocked_id == b))
                | ((UserBlock.blocker_id == b) & (UserBlock.blocked_id == a))
            )
            .limit(1)
        )
    ) is not None


async def block(db: AsyncSession, blocker_id: uuid.UUID, blocked_id: uuid.UUID) -> bool:
    """Idempotent. Commits. Returns whether a new block was created."""
    result = await db.execute(
        pg_insert(UserBlock)
        .values(blocker_id=blocker_id, blocked_id=blocked_id)
        .on_conflict_do_nothing()
    )
    await db.commit()
    return bool(result.rowcount)


async def unblock(db: AsyncSession, blocker_id: uuid.UUID, blocked_id: uuid.UUID) -> bool:
    """Idempotent. Commits. Returns whether a block was removed."""
    result = await db.execute(
        delete(UserBlock).where(
            UserBlock.blocker_id == blocker_id, UserBlock.blocked_id == blocked_id
        )
    )
    await db.commit()
    return bool(result.rowcount)


async def list_blocked(db: AsyncSession, blocker_id: uuid.UUID) -> list[User]:
    return list(
        (
            await db.execute(
                select(User)
                .join(UserBlock, UserBlock.blocked_id == User.id)
                .where(UserBlock.blocker_id == blocker_id, User.deleted_at.is_(None))
                .order_by(UserBlock.created_at.desc(), User.username)
            )
        ).scalars()
    )
