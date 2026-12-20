import asyncio
import uuid

from bson import ObjectId
from motor.motor_asyncio import AsyncIOMotorDatabase
from sqlalchemy import Integer, Row, and_, case, collate, delete, func, insert, or_, select, update
from sqlalchemy.dialects import postgresql
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import aliased, selectinload

from app.core.config import settings
from app.core.exceptions import AppException
from app.domains.chats.models import (
    Chat,
    ChatParticipant,
    ChatType,
    Contact,
    ParticipantRole,
)
from app.domains.chats.schemas.chat_schemas import GroupChatCreateRequest
from app.domains.crypto.models import (
    ChatCryptoSettings,
    ChatKeyEpoch,
    CryptoMode,
    EpochReason,
)
from app.domains.crypto.services import epoch_service
from app.domains.users.models import User
from app.infrastructure.minio import minio_manager
from app.domains.users.services import privacy_service
from app.domains.users.services.user_service import get_user_by_id


async def lock_chat(db: AsyncSession, chat_id: uuid.UUID) -> None:
    """Take the chat's row lock for the rest of the transaction.

    Every operation that changes who is in a chat or who owns it (add, remove, leave, transfer,
    invite-link join, account deletion) takes this lock first, so they serialise per chat instead of
    each acting on a membership snapshot another one is already changing. Locks must be taken in
    ascending chat id order when several are needed.
    """
    found = await db.scalar(select(Chat.id).where(Chat.id == chat_id).with_for_update())
    if found is None:
        raise AppException(404, "NOT_FOUND", "Chat doesn't exist.")


async def purge_chat_messages(mongo_db, chat_ids: list[uuid.UUID]) -> None:
    """Delete every message of the given chats, then the attachment objects only they used.

    Mongo first, objects after, and an object is kept if any surviving message still references it
    (a user can name any url in their own attachments, so a document alone is not proof of
    ownership). Object deletion failures are swallowed by `minio_manager.delete_file`.
    """
    if not chat_ids:
        return

    collection = mongo_db["messages"]
    urls: set[str] = set()
    async for doc in collection.find(
        {"chat_id": {"$in": list(chat_ids)}, "attachments.url": {"$exists": True}},
        {"attachments.url": 1},
    ):
        for attachment in doc.get("attachments") or []:
            if attachment.get("url"):
                urls.add(attachment["url"])

    await collection.delete_many({"chat_id": {"$in": list(chat_ids)}})

    for url in urls:
        if await collection.find_one({"attachments.url": url}, {"_id": 1}):
            continue
        await minio_manager.delete_file(url, settings.MINIO_MESSAGE_BUCKET)


async def _reject_deleted_users(db: AsyncSession, user_ids) -> None:
    """A deleted account is a tombstone with no devices; putting it in a chat would only break the roster.

    An unverified account is refused too: it is not discoverable and is removed if it never
    verifies, so to everyone else it does not exist yet.
    """
    ids = set(user_ids)
    if not ids:
        return

    unavailable = (
        await db.execute(
            select(User.deleted_at).where(
                User.id.in_(ids),
                or_(User.deleted_at.is_not(None), User.is_verified.is_(False)),
            )
        )
    ).scalars().all()

    if any(deleted_at is not None for deleted_at in unavailable):
        raise AppException(400, "USER_DELETED", "One or more of these users have deleted their account.")
    if unavailable:
        raise AppException(400, "UNKNOWN_USER", "One or more of those users do not exist.")


async def get_or_create_private_chat(
    db: AsyncSession, current_user_id: uuid.UUID, target_user_id: uuid.UUID
) -> Chat:
    if current_user_id == target_user_id:
        raise AppException(
            400, "INVALID_TARGET", "You cannot create chat with yourself"
        )

    target_user = await get_user_by_id(db, target_user_id)
    if not target_user or not target_user.is_active or not target_user.is_verified:
        raise AppException(400, "INVALID_TARGET", "User does not exist")

    # Serialise on the unordered pair, so two people opening a chat with each other at the same
    # moment cannot both miss the lookup below and each create their own. There is no unique
    # constraint that could express "one private chat per pair" across two participant rows.
    pair = "|".join(sorted([str(current_user_id), str(target_user_id)]))
    await db.execute(select(func.pg_advisory_xact_lock(func.hashtext(pair))))

    stmt = (
        select(Chat)
        .join(ChatParticipant, Chat.id == ChatParticipant.chat_id)
        .where(Chat.chat_type == ChatType.PRIVATE)
        .group_by(Chat.id)
        .having(func.count(ChatParticipant.chat_id) == 2)
        .having(
            func.sum((ChatParticipant.user_id == current_user_id).cast(Integer)) > 0
        )
        .having(func.sum((ChatParticipant.user_id == target_user_id).cast(Integer)) > 0)
        .options(selectinload(Chat.participants))
    )

    result = await db.execute(stmt)
    chat = result.scalar_one_or_none()

    if chat:
        return chat

    # A block, in either direction, stops a *new* private chat. The same error either way, so the
    # caller cannot tell whether they were blocked or whether they blocked the other person. An
    # existing chat is returned above untouched: blocking never rewrites history.
    if await privacy_service.is_blocked_either_way(db, current_user_id, target_user_id):
        raise AppException(403, "CHAT_NOT_ALLOWED", "You cannot start a chat with this user.")

    new_chat = Chat(chat_type=ChatType.PRIVATE)
    db.add(new_chat)
    await db.flush()

    prt1 = ChatParticipant(
        chat_id=new_chat.id, user_id=current_user_id, role=ParticipantRole.MEMBER
    )
    prt2 = ChatParticipant(
        chat_id=new_chat.id, user_id=target_user_id, role=ParticipantRole.MEMBER
    )

    db.add_all([prt1, prt2])
    await db.commit()

    await db.refresh(new_chat, ["participants"])
    return new_chat


async def create_group_chat(
    db: AsyncSession, user_id: uuid.UUID, data: GroupChatCreateRequest
) -> Chat:
    await _reject_deleted_users(db, data.participant_ids)

    new_chat = Chat(
        **data.model_dump(exclude={"participant_ids"}), chat_type=ChatType.GROUP
    )
    db.add(new_chat)
    await db.flush()

    participant_ids = set(data.participant_ids) - {user_id}
    cp_to_create = [
        {"chat_id": new_chat.id, "user_id": pid, "role": ParticipantRole.MEMBER}
        for pid in participant_ids
    ]
    cp_to_create.append(
        {"chat_id": new_chat.id, "user_id": user_id, "role": ParticipantRole.OWNER}
    )

    await db.execute(insert(ChatParticipant), cp_to_create)
    await db.commit()

    await db.refresh(new_chat, ["participants"])
    return new_chat


async def create_channel(
    db: AsyncSession,
    user_id: uuid.UUID,
    data,
) -> Chat:
    """Create a broadcast channel.

    Channels get crypto settings with mode NOT_ENCRYPTED rather than no settings row at all, so
    the choice is explicit and auditable rather than an absence. Subscribers join as MEMBER, which
    is the role the send path gates posting on.
    """
    await _reject_deleted_users(db, data.subscriber_ids)

    new_chat = Chat(
        **data.model_dump(exclude={"subscriber_ids"}),
        chat_type=ChatType.CHANNEL,
    )
    db.add(new_chat)
    await db.flush()

    subscriber_ids = set(data.subscriber_ids) - {user_id}
    participants = [
        {"chat_id": new_chat.id, "user_id": pid, "role": ParticipantRole.MEMBER}
        for pid in subscriber_ids
    ]
    participants.append(
        {"chat_id": new_chat.id, "user_id": user_id, "role": ParticipantRole.OWNER}
    )

    await db.execute(insert(ChatParticipant), participants)

    db.add(
        ChatCryptoSettings(chat_id=new_chat.id, crypto_mode=CryptoMode.NOT_ENCRYPTED)
    )

    await db.commit()
    await db.refresh(new_chat, ["participants"])
    return new_chat


async def get_user_chats(
    db: AsyncSession, user_id: uuid.UUID, limit: int = 20, offset: int = 0
) -> tuple[list, int]:
    count_stmt = (
        select(func.count())
        .select_from(ChatParticipant)
        .where(ChatParticipant.user_id == user_id)
    )
    total_count = await db.scalar(count_stmt)

    if total_count == 0:
        return [], 0

    me = aliased(ChatParticipant)
    other = aliased(ChatParticipant)

    stmt = (
        select(
            Chat,
            me.last_read_message_id,
            me.muted_until,
            me.pinned_at,
            me.pin_position,
            me.is_archived,
            me.marked_unread,
            me.role.label("my_role"),
            me.history_start_message_id,
            Contact.alias_name.label("partner_alias"),
        )
        .join(me, and_(Chat.id == me.chat_id, me.user_id == user_id))
        # Restricted to PRIVATE. The counterpart join exists only to resolve the other party in a
        # two-person chat, but it was unrestricted, so a group of N produced N-1 rows for the same
        # chat: the list showed groups repeated once per member, and limit/offset paged over those
        # duplicates instead of over chats.
        .outerjoin(
            other,
            and_(
                Chat.id == other.chat_id,
                other.user_id != user_id,
                Chat.chat_type == ChatType.PRIVATE,
            ),
        )
        .outerjoin(
            Contact,
            and_(Contact.owner_id == user_id, Contact.contact_id == other.user_id),
        )
        .options(selectinload(Chat.participants).selectinload(ChatParticipant.user))
        # `updated_at` is null until something updates the row, and NULLs sort first under DESC in
        # Postgres — so brand-new chats outranked active ones. coalesce falls back to creation.
        # Pinned chats first in the user's own pin order, then by activity. Done in SQL so that
        # limit/offset page over the final order rather than reordering within a page.
        .order_by(
            me.pin_position.asc().nulls_last(),
            func.coalesce(Chat.updated_at, Chat.created_at).desc(),
            Chat.id,
        )
        .limit(limit)
        .offset(offset)
    )

    res = await db.execute(stmt)

    chats = []
    for row in res.all():
        chat = row.Chat
        chat.last_read_message_id = row.last_read_message_id
        chat.muted_until = row.muted_until
        chat.pinned_at = row.pinned_at
        chat.pin_position = row.pin_position
        chat.is_archived = row.is_archived
        chat.marked_unread = row.marked_unread
        chat.my_role = row.my_role
        chat.history_start_message_id = row.history_start_message_id
        chat.partner_alias = row.partner_alias
        chats.append(chat)

    return chats, total_count


async def touch_chat(db: AsyncSession, chat_id: uuid.UUID) -> int:
    """Bump a chat's `updated_at` so it sorts to the top of the chat list.

    This existed as `update_chat_updated_at` and had no callers anywhere, while `get_user_chats`
    ordered by the column it was supposed to maintain. The column is `onupdate` only and starts
    null, so in practice the chat list was ordered by nothing at all and new messages never moved
    a conversation.

    Does not commit: the caller owns the transaction, and this must not be able to half-apply
    alongside the write that triggered it.
    """
    res = await db.execute(
        update(Chat).where(Chat.id == chat_id).values(updated_at=func.now())
    )
    return res.rowcount


async def get_chat_participants_ids(db: AsyncSession, chat_id: uuid.UUID):
    stmt = select(ChatParticipant.user_id).where(ChatParticipant.chat_id == chat_id)
    res = await db.execute(stmt)

    return res.scalars().all()


async def get_chat_read_state(
    db: AsyncSession, chat_id: uuid.UUID
) -> list[Row[tuple[uuid.UUID, str | None]]]:
    """Per-participant read state for a chat: `user_id` paired with `last_read_message_id`.

    Deliberately returns every participant's own high-water mark rather than a single shared
    flag, so each member's progress is tracked independently. The caller
    (and the client) derives "has user X read message Y" by comparing `last_read_message_id`
    against the message's ObjectId (`$lte`) — ObjectId monotonicity is the ordering key throughout this codebase, so no extra sort
    field is needed here either.

    Does not authorise — callers must check `is_user_in_chat`/`get_chat_or_403` first, same as
    every other chat-scoped Mongo-adjacent read.
    """
    stmt = select(ChatParticipant.user_id, ChatParticipant.last_read_message_id).where(
        ChatParticipant.chat_id == chat_id
    )
    res = await db.execute(stmt)
    return res.all()


async def mask_read_state(
    db: AsyncSession, requester_id: uuid.UUID, rows: list[Row]
) -> list[tuple[uuid.UUID, str | None]]:
    """Hide read marks the receipts setting says must not be shared, reciprocally.

    The requester's own mark is always returned. Another participant's is returned as `None` when
    that participant has `send_read_receipts` off, and every other participant's is `None` when the
    requester has it off (whoever hides their own receipts does not see anyone else's). Without
    this the read-state endpoint would leak exactly what the broadcast filter withholds.
    """
    settings_by_user = {
        uid: privacy_service.effective_settings(raw)["send_read_receipts"]
        for uid, raw in (
            await db.execute(
                select(User.id, User.privacy_settings).where(
                    User.id.in_([r.user_id for r in rows])
                )
            )
        ).all()
    }
    requester_shares = settings_by_user.get(requester_id, True)
    return [
        (
            r.user_id,
            r.last_read_message_id
            if r.user_id == requester_id
            or (requester_shares and settings_by_user.get(r.user_id, True))
            else None,
        )
        for r in rows
    ]


async def update_participant_last_read(
    db: AsyncSession, chat_id: uuid.UUID, user_id: uuid.UUID, last_read_message_id: str
) -> bool:
    """Advance this participant's read high-water mark, and report whether it actually moved.

    `last_read_message_id` must already be a validated, canonical (lowercase, 24-hex-char)
    ObjectId string — the caller (`ws_router`) is responsible for running it through
    `messages_service.objectify_id` before this is ever called, so that a malformed id is
    rejected before it can reach Postgres at all, and a case-variant but valid id (e.g.
    uppercase hex) is normalized rather than stored verbatim.

    Guarded to be monotonic: only applied when there is no existing mark, or the new id sorts
    after it. Mongo ObjectIds are 24 hex characters of fixed width, so plain string comparison
    orders them exactly like `$lte`/`$lt` do against the BSON values elsewhere in this codebase —
    no need to round-trip through `ObjectId` here. The comparison is pinned to the `C` collation
    explicitly (rather than relying on the database's default) because plain `<` over ASCII hex
    is only guaranteed byte-ordered under a byte-comparing collation; a locale-aware default could
    order hex digits differently. Without the monotonicity guard, a `MESSAGE_READ` frame that is
    delivered out of order (the socket has no dedup or sequencing of its own) could regress a
    reader's mark backwards, which would both under-report their progress to peers and make the
    unread count be computed against a stale cursor.

    This is the only read state; messages carry no read flag of their own.

    The return value is what the caller uses to decide whether the `message_read` broadcast is
    worth publishing — see `ws_router`.
    """
    stmt = (
        update(ChatParticipant)
        .where(
            ChatParticipant.chat_id == chat_id,
            ChatParticipant.user_id == user_id,
            (ChatParticipant.last_read_message_id.is_(None))
            | (
                collate(ChatParticipant.last_read_message_id, "C")
                < collate(last_read_message_id, "C")
            ),
        )
        .values(last_read_message_id=last_read_message_id)
    )

    res = await db.execute(stmt)
    await db.commit()
    return res.rowcount > 0


async def set_chat_mute(
    db: AsyncSession,
    chat_id: uuid.UUID,
    user_id: uuid.UUID,
    muted_until,
) -> ChatParticipant:
    """Mute or unmute a chat for one user only. Purely local state: no WebSocket event fires,
    because muting a chat is not something any other participant needs to learn about."""
    stmt = (
        update(ChatParticipant)
        .where(
            ChatParticipant.chat_id == chat_id,
            ChatParticipant.user_id == user_id,
        )
        .values(muted_until=muted_until)
        .returning(ChatParticipant)
    )

    res = await db.execute(stmt)
    participant = res.scalar_one_or_none()

    if participant is None:
        raise AppException(403, "ACCESS_DENIED", "You are not a participant of this chat.")

    await db.commit()
    return participant


MAX_PINNED_CHATS = 5


async def _lock_pins(db: AsyncSession, user_id: uuid.UUID) -> None:
    """Serialise every pin mutation of one user (pin, unpin, reorder) for this transaction."""
    await db.execute(select(func.pg_advisory_xact_lock(func.hashtext(f"pin:{user_id}"))))


async def get_pinned_order(db: AsyncSession, user_id: uuid.UUID) -> list[uuid.UUID]:
    """This user's pinned chat ids, in display order."""
    rows = await db.scalars(
        select(ChatParticipant.chat_id)
        .where(ChatParticipant.user_id == user_id, ChatParticipant.pinned_at.is_not(None))
        .order_by(ChatParticipant.pin_position.asc(), ChatParticipant.chat_id)
    )
    return list(rows)


async def reorder_pinned_chats(
    db: AsyncSession, user_id: uuid.UUID, chat_ids: list[uuid.UUID]
) -> list[uuid.UUID]:
    """Replace the whole pin order. `chat_ids` must be exactly this user's pinned chats.

    Replace-whole-list semantics, like `PATCH /chat-folder/{id}`: a stale list from a device that
    missed a pin/unpin is refused (409) rather than silently dropping or resurrecting a pin. One
    transaction under the per-user advisory lock, so two devices cannot interleave.
    """
    await _lock_pins(db, user_id)

    if len(set(chat_ids)) != len(chat_ids):
        raise AppException(400, "PINNED_ORDER_INVALID", "chat_ids contains duplicates.")

    current = set(await get_pinned_order(db, user_id))
    if set(chat_ids) != current:
        raise AppException(
            409,
            "PINNED_ORDER_MISMATCH",
            "chat_ids must be exactly your currently pinned chats. Reload the list and retry.",
        )

    if chat_ids:
        await db.execute(
            update(ChatParticipant)
            .where(ChatParticipant.user_id == user_id, ChatParticipant.chat_id.in_(chat_ids))
            .values(
                pin_position=case(
                    {cid: pos for pos, cid in enumerate(chat_ids)},
                    value=ChatParticipant.chat_id,
                )
            )
        )
    await db.commit()
    return await get_pinned_order(db, user_id)


async def set_chat_archived(
    db: AsyncSession, chat_id: uuid.UUID, user_id: uuid.UUID, archived: bool
) -> bool:
    """Set this user's archive flag. Returns whether it changed. Idempotent.

    403 for a non-member. Touches nothing but the flag: pin position, read position and unread
    counts are untouched, so unarchiving restores the chat exactly as it was.
    """
    current = await db.scalar(
        select(ChatParticipant.is_archived).where(
            ChatParticipant.chat_id == chat_id, ChatParticipant.user_id == user_id
        )
    )
    if current is None:
        raise AppException(403, "ACCESS_DENIED", "You are not a participant of this chat.")
    if current == archived:
        return False
    await db.execute(
        update(ChatParticipant)
        .where(ChatParticipant.chat_id == chat_id, ChatParticipant.user_id == user_id)
        .values(is_archived=archived)
    )
    await db.commit()
    return True


async def set_chat_pinned(
    db: AsyncSession, chat_id: uuid.UUID, user_id: uuid.UUID, pinned: bool
) -> tuple[ChatParticipant, bool]:
    """Pin or unpin a chat in this user's own list. Returns the row and whether it changed.

    Idempotent: pinning a pinned chat keeps its place and does not count against the limit;
    unpinning an unpinned chat does nothing. A new pin goes to the END of the pinned block
    (`pin_position` = max + 1); an unpin closes the gap behind it. The cap is check-then-act over
    several rows, so everything is serialised per user with an advisory lock - without it two
    concurrent pins at 4/5 would both pass, and two could take the same position.
    """
    await _lock_pins(db, user_id)

    participant = (
        await db.execute(
            select(ChatParticipant).where(
                ChatParticipant.chat_id == chat_id, ChatParticipant.user_id == user_id
            )
        )
    ).scalar_one_or_none()
    if participant is None:
        raise AppException(403, "ACCESS_DENIED", "You are not a participant of this chat.")

    if pinned == (participant.pinned_at is not None):
        return participant, False

    if pinned:
        count, top = (
            await db.execute(
                select(func.count(), func.max(ChatParticipant.pin_position)).where(
                    ChatParticipant.user_id == user_id,
                    ChatParticipant.pinned_at.is_not(None),
                )
            )
        ).one()
        if count >= MAX_PINNED_CHATS:
            raise AppException(
                409,
                "PINNED_CHAT_LIMIT",
                f"You can pin at most {MAX_PINNED_CHATS} chats. Unpin one first.",
            )
        participant.pinned_at = func.now()
        participant.pin_position = 0 if top is None else top + 1
    else:
        old_position = participant.pin_position
        participant.pinned_at = None
        participant.pin_position = None
        await db.flush()
        if old_position is not None:
            await db.execute(
                update(ChatParticipant)
                .where(
                    ChatParticipant.user_id == user_id,
                    ChatParticipant.pin_position > old_position,
                )
                .values(pin_position=ChatParticipant.pin_position - 1)
            )
    await db.commit()
    await db.refresh(participant)
    return participant, True


async def set_chat_marked_unread(
    db: AsyncSession, chat_id: uuid.UUID, user_id: uuid.UUID, marked: bool
) -> tuple[bool, bool]:
    """Set this user's manual unread flag. Returns `(marked_unread, changed)`.

    Touches only the flag: `last_read_message_id` and therefore every real unread count stay put.
    """
    current = await db.scalar(
        select(ChatParticipant.marked_unread).where(
            ChatParticipant.chat_id == chat_id, ChatParticipant.user_id == user_id
        )
    )
    if current is None:
        raise AppException(403, "ACCESS_DENIED", "You are not a participant of this chat.")

    if current == marked:
        return marked, False

    await db.execute(
        update(ChatParticipant)
        .where(ChatParticipant.chat_id == chat_id, ChatParticipant.user_id == user_id)
        .values(marked_unread=marked)
    )
    await db.commit()
    return marked, True


async def clear_marked_unread(
    db: AsyncSession, chat_id: uuid.UUID, user_id: uuid.UUID
) -> bool:
    """Reading a chat resets the manual unread flag. True if it was actually set.

    Separate from `update_participant_last_read` on purpose: that one only reports whether the
    read position *advanced*, and a user opening a chat they are already caught up on (the very
    case "mark as unread" is for) advances nothing but must still clear the flag.

    This runs on every read frame, which is a hot path, so the common case (flag not set) is one
    indexed SELECT and no write or commit. The UPDATE re-asserts the flag, so a racing clear is
    still counted once.
    """
    is_set = await db.scalar(
        select(ChatParticipant.marked_unread).where(
            ChatParticipant.chat_id == chat_id, ChatParticipant.user_id == user_id
        )
    )
    if not is_set:
        return False

    res = await db.execute(
        update(ChatParticipant)
        .where(
            ChatParticipant.chat_id == chat_id,
            ChatParticipant.user_id == user_id,
            ChatParticipant.marked_unread.is_(True),
        )
        .values(marked_unread=False)
    )
    await db.commit()
    return res.rowcount > 0


async def clear_chat_history(
    db: AsyncSession,
    mongo_db,
    chat_id: uuid.UUID,
    user_id: uuid.UUID,
) -> str | None:
    """Hide the chat's existing history from this user only. Returns their new floor.

    The floor is the newest message id in the chat (control messages included, so a trailing vote
    cannot reappear as "unread"). Nothing is deleted from Mongo: every other member keeps the full
    history, and the floor is applied by every read path that already honours
    `history_start_message_id`. The read position moves to the same id and the manual unread flag is
    cleared, since nothing is left to be unread.

    An empty chat is a no-op and returns the existing floor unchanged. Callers authorise first.
    """
    newest = await mongo_db["messages"].find_one(
        {"chat_id": chat_id}, {"_id": 1}, sort=[("_id", -1)]
    )

    current_floor = await db.scalar(
        select(ChatParticipant.history_start_message_id).where(
            ChatParticipant.chat_id == chat_id, ChatParticipant.user_id == user_id
        )
    )
    if newest is None:
        return current_floor

    floor = str(newest["_id"])
    # Floors only move forward: a repeat clear, or one racing a newer clear, never regresses it.
    await db.execute(
        update(ChatParticipant)
        .where(
            ChatParticipant.chat_id == chat_id,
            ChatParticipant.user_id == user_id,
            (ChatParticipant.history_start_message_id.is_(None))
            | (collate(ChatParticipant.history_start_message_id, "C") <= collate(floor, "C")),
        )
        .values(
            history_start_message_id=floor,
            marked_unread=False,
        )
    )
    await db.execute(
        update(ChatParticipant)
        .where(
            ChatParticipant.chat_id == chat_id,
            ChatParticipant.user_id == user_id,
            (ChatParticipant.last_read_message_id.is_(None))
            | (collate(ChatParticipant.last_read_message_id, "C") < collate(floor, "C")),
        )
        .values(last_read_message_id=floor)
    )
    await db.commit()
    return floor


async def enrich_chats_with_mongo_data(
    mongo_db: AsyncIOMotorDatabase, user_id: uuid.UUID, pg_chats: list
) -> list[dict]:
    chat_ids = [chat.id for chat in pg_chats]

    # Each chat is matched from the caller's own history floor onward. The floor is what "clear
    # history" and a late join set, so a chat whose only messages sit below it has no preview and
    # no unread count, exactly as if it were empty. Unread needs no separate floor term: nothing at
    # or below the floor survives this match to be counted.
    #
    # Fails closed: a floor that is present but not a valid ObjectId (the column has a CHECK, so
    # this should be unreachable) hides the chat's messages entirely rather than falling back to
    # an unscoped match that would expose history the member was never meant to see.
    #
    # Each chat is answered by two bounded queries (newest message, unread count) that ride
    # `ix_chat_id_id`, run concurrently, rather than one aggregation that scans and sorts every
    # message of every listed chat.
    collection = mongo_db["messages"]
    gate = asyncio.Semaphore(16)

    async def _chat_stats(chat) -> tuple[uuid.UUID, dict] | None:
        # Poll control messages (votes) are neither unread nor a chat preview.
        scope: dict = {"chat_id": chat.id, "is_control": {"$ne": True}}
        floor = getattr(chat, "history_start_message_id", None)
        if floor:
            if not ObjectId.is_valid(floor):
                return None  # fail closed: nothing of this chat can match
            scope["_id"] = {"$gt": ObjectId(floor)}

        unread_query = {**scope, "sender_id": {"$ne": user_id}}
        last_read = getattr(chat, "last_read_message_id", None)
        if last_read and ObjectId.is_valid(last_read):
            # The cursor can sit below the floor, and the floor must win.
            lower = ObjectId(last_read)
            if "_id" in scope:
                lower = max(lower, scope["_id"]["$gt"])
            unread_query["_id"] = {"$gt": lower}

        async with gate:
            last_message, unread_count = await asyncio.gather(
                collection.find_one(scope, sort=[("_id", -1)]),
                collection.count_documents(unread_query),
            )
        if last_message is None:
            return None  # no messages in scope, so nothing is unread either
        return chat.id, {"last_message": last_message, "unread_count": unread_count}

    mongo_dict = dict(
        entry
        for entry in await asyncio.gather(*(_chat_stats(chat) for chat in pg_chats))
        if entry is not None
    )

    result = []
    for chat in pg_chats:
        stats = mongo_dict.get(chat.id, {"unread_count": 0, "last_message": None})

        last_msg = stats["last_message"]
        if last_msg and "_id" in last_msg:
            last_msg["_id"] = str(last_msg["_id"])

        display_name = chat.title
        partner_avatar = chat.avatar_url
        peer_is_deleted = False
        if chat.chat_type == ChatType.PRIVATE:
            partner = next(
                (p.user for p in chat.participants if p.user_id != user_id), None
            )

            if partner:
                partner_avatar = partner.avatar_url
                display_name = getattr(chat, "partner_alias", None) or partner.full_name
                peer_is_deleted = partner.deleted_at is not None

        result.append(
            {
                "id": chat.id,
                "title": display_name,
                "avatar_url": partner_avatar,
                "chat_type": chat.chat_type,
                "unread_count": stats["unread_count"],
                "last_message": last_msg,
                "muted_until": getattr(chat, "muted_until", None),
                "pinned_at": getattr(chat, "pinned_at", None),
                "pin_position": getattr(chat, "pin_position", None),
                "is_archived": bool(getattr(chat, "is_archived", False)),
                "marked_unread": bool(getattr(chat, "marked_unread", False)),
                "my_role": getattr(chat, "my_role", None),
                "peer_is_deleted": peer_is_deleted,
                "created_at": chat.created_at,
                "updated_at": chat.updated_at,
            }
        )

    return result


async def get_chat_by_id(db, chat_id: uuid.UUID) -> Chat | None:
    """Fetch a chat with its participants eagerly loaded.

    `populate_existing=True` matters whenever this runs after a participant mutation earlier in
    the *same* request/session (`add_participants`, `delete_participants`): without it, a `Chat`
    already in the session's identity map from an earlier query keeps its previously-loaded
    `participants` collection, and `selectinload` silently declines to refresh an already-loaded
    collection on a cache hit. The database write itself is correct either way — only the response
    payload returned from this same request was stale, still listing a participant who had just
    been removed (or omitting one just added) until the caller made a second, fresh request.
    """
    stmt = (
        select(Chat)
        .where(Chat.id == chat_id)
        .options(selectinload(Chat.participants))
        .execution_options(populate_existing=True)
    )
    res = await db.execute(stmt)

    return res.scalar_one_or_none()


ROLE_RANK = {
    ParticipantRole.OWNER: 3,
    ParticipantRole.ADMIN: 2,
    ParticipantRole.MEMBER: 1,
}


def role_rank(role: ParticipantRole) -> int:
    return ROLE_RANK[role]


async def get_participants_by_ids(
    db: AsyncSession, chat_id: uuid.UUID, user_ids: list[uuid.UUID]
) -> list[ChatParticipant]:
    stmt = select(ChatParticipant).where(
        ChatParticipant.chat_id == chat_id, ChatParticipant.user_id.in_(user_ids)
    )
    res = await db.execute(stmt)
    return list(res.scalars().all())


async def delete_chat_participants(
    db: AsyncSession,
    chat_id: uuid.UUID,
    user_ids: list[uuid.UUID],
    mongo_db=None,
) -> tuple[int, "ChatKeyEpoch | None"]:
    """Remove participants, rotating the chat's key epoch in the same transaction.

    Rotation on removal is mandatory and must be atomic with the removal itself: the departed
    member keeps every key they already held, so anything sent under the old epoch after they left
    would still be readable by them.
    """
    await lock_chat(db, chat_id)

    stmt = delete(ChatParticipant).where(
        ChatParticipant.chat_id == chat_id, ChatParticipant.user_id.in_(user_ids)
    )
    res = await db.execute(stmt)

    epoch = await epoch_service.rotate_if_encrypted(
        db, chat_id, EpochReason.MEMBER_REMOVED, mongo_db=mongo_db
    )

    await db.commit()
    return res.rowcount, epoch


async def add_chat_participants(
    db: AsyncSession,
    chat_id: uuid.UUID,
    user_ids: list[uuid.UUID],
    mongo_db=None,
) -> tuple[int, "ChatKeyEpoch | None"]:
    """Add participants, enforcing the encrypted-group member cap when the chat is encrypted.

    `enable_encryption` only checks the cap at the moment encryption is turned on — nothing stopped
    an owner from enabling it at 5 members and then adding past `MAX_E2E_GROUP_MEMBERS` afterwards,
    which breaks the sender-key cost invariant (`S x (N-1)` grants per epoch) the cap exists to
    bound. Only encrypted chats are capped; plain groups have no such limit.

    The count-then-insert below is check-then-act, so it takes `FOR UPDATE` on the chat's crypto
    settings row first: a second concurrent call for the same chat blocks until the first commits,
    at which point its `count()` observes the first call's inserts. Without the lock, two concurrent
    calls near the cap could both read the same count, both pass, and both commit, overshooting it.
    """
    await _reject_deleted_users(db, user_ids)
    await lock_chat(db, chat_id)

    crypto_settings = (
        await db.execute(
            select(ChatCryptoSettings)
            .where(ChatCryptoSettings.chat_id == chat_id)
            .with_for_update()
        )
    ).scalar_one_or_none()
    if (
        crypto_settings is not None
        and crypto_settings.crypto_mode == CryptoMode.SENDER_KEYS_V1
    ):
        current_count = await db.scalar(
            select(func.count())
            .select_from(ChatParticipant)
            .where(ChatParticipant.chat_id == chat_id)
        )
        already_in = set(
            (
                await db.execute(
                    select(ChatParticipant.user_id).where(
                        ChatParticipant.chat_id == chat_id,
                        ChatParticipant.user_id.in_(user_ids),
                    )
                )
            ).scalars()
        )
        joining = len(set(user_ids) - already_in)

        if current_count + joining > epoch_service.MAX_E2E_GROUP_MEMBERS:
            raise AppException(
                400,
                "GROUP_TOO_LARGE",
                f"Encrypted chats are limited to {epoch_service.MAX_E2E_GROUP_MEMBERS} members "
                f"because key distribution cost grows with the square of the membership.",
            )

    stmt = (
        postgresql.insert(ChatParticipant)
        .values(
            [
                {"chat_id": chat_id, "user_id": user_id, "role": ParticipantRole.MEMBER}
                for user_id in user_ids
            ]
        )
        .on_conflict_do_nothing(index_elements=["chat_id", "user_id"])
    )

    result = await db.execute(stmt)

    epoch = await epoch_service.rotate_if_encrypted(
        db,
        chat_id,
        EpochReason.MEMBER_ADDED,
        joining_user_ids=user_ids,
        mongo_db=mongo_db,
    )

    await db.commit()
    return result.rowcount, epoch


async def leave_chat(
    db: AsyncSession,
    chat_id: uuid.UUID,
    user_id: uuid.UUID,
    mongo_db=None,
) -> "ChatKeyEpoch | None":
    """Remove yourself from a chat. Same rotation requirement as being removed by an admin."""
    await lock_chat(db, chat_id)
    await db.execute(
        delete(ChatParticipant).where(
            ChatParticipant.chat_id == chat_id,
            ChatParticipant.user_id == user_id,
        )
    )

    epoch = await epoch_service.rotate_if_encrypted(
        db, chat_id, EpochReason.MEMBER_REMOVED, mongo_db=mongo_db
    )

    await db.commit()
    return epoch


async def transfer_ownership(
    db: AsyncSession,
    chat_id: uuid.UUID,
    current_owner_id: uuid.UUID,
    new_owner_id: uuid.UUID,
) -> ChatParticipant:
    """Hand OWNER to another member, demoting yourself to ADMIN.

    There was no way to do this: `change_role` refuses to grant OWNER, and `leave_chat` tells the
    owner to "transfer ownership before leaving, or delete the chat" — neither of which existed.
    An owner was therefore permanently stuck in every group they created.

    One statement per row inside one transaction, so the chat can never be observed with two
    owners or none.
    """
    await lock_chat(db, chat_id)

    # Re-checked under the lock: the caller's ownership was read before it, and an account deletion
    # or another transfer may have moved it since. Acting on the stale read would leave two owners.
    still_owner = await db.scalar(
        select(ChatParticipant.role).where(
            ChatParticipant.chat_id == chat_id, ChatParticipant.user_id == current_owner_id
        )
    )
    if still_owner is not ParticipantRole.OWNER:
        raise AppException(403, "ACCESS_DENIED", "Only the owner can transfer ownership.")

    target = (
        await db.execute(
            select(ChatParticipant).where(
                ChatParticipant.chat_id == chat_id,
                ChatParticipant.user_id == new_owner_id,
            )
        )
    ).scalar_one_or_none()

    if target is None:
        raise AppException(400, "USER_NOT_IN_CHAT", "That user is not in this chat.")

    await db.execute(
        update(ChatParticipant)
        .where(
            ChatParticipant.chat_id == chat_id,
            ChatParticipant.user_id == current_owner_id,
        )
        .values(role=ParticipantRole.ADMIN)
    )
    await db.execute(
        update(ChatParticipant)
        .where(
            ChatParticipant.chat_id == chat_id, ChatParticipant.user_id == new_owner_id
        )
        .values(role=ParticipantRole.OWNER)
    )

    await db.commit()
    await db.refresh(target)
    return target


async def delete_chat(
    db: AsyncSession,
    mongo_db,
    chat_id: uuid.UUID,
    user_id: uuid.UUID,
) -> list[uuid.UUID]:
    """Delete a chat, its participants and every message in it. Returns who to notify.

    Also missing entirely, which is why groups accumulated forever. Participants are read before
    the delete, because after it there is nobody left to send the notification to.

    The chat lock is taken first and the caller's ownership is re-read under it. The route's own
    check ran before the lock, so a concurrent `transfer_ownership` could demote the caller between
    that check and this delete, and a demoted owner would still destroy the chat. Both operations
    take the same lock, so exactly one of them wins and the other sees its outcome.

    Messages live in Mongo and the chat row lives in Postgres, so this cannot be one transaction.
    Mongo goes first: an orphaned Postgres row is a chat that still lists and can be retried,
    whereas orphaned Mongo documents are invisible and unreachable forever.
    """
    await lock_chat(db, chat_id)

    role = await db.scalar(
        select(ChatParticipant.role).where(
            ChatParticipant.chat_id == chat_id, ChatParticipant.user_id == user_id
        )
    )
    if role is not ParticipantRole.OWNER:
        raise AppException(403, "ACCESS_DENIED", "Only the owner can delete this chat.")

    participant_ids = list(await get_chat_participants_ids(db, chat_id))

    await purge_chat_messages(mongo_db, [chat_id])

    await db.execute(delete(Chat).where(Chat.id == chat_id))
    await db.commit()

    return participant_ids


async def change_role(
    db: AsyncSession, chat_id: uuid.UUID, user_id: uuid.UUID, role: ParticipantRole
) -> ChatParticipant | None:
    stmt = (
        update(ChatParticipant)
        .where(
            ChatParticipant.chat_id == chat_id,
            ChatParticipant.user_id == user_id,
        )
        .values(role=role)
        .returning(ChatParticipant)
    )

    res = await db.execute(stmt)
    await db.commit()

    return res.scalar_one_or_none()
