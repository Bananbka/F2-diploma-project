import uuid

from fastapi import APIRouter, Depends, Path, Query
from motor.motor_asyncio import AsyncIOMotorDatabase
from redis.asyncio import Redis
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core import audit
from app.core.audit import AuditEvent
from app.core.exceptions import AppException
from app.core.rate_limit import enforce_rate_limit
from app.core.responses import SuccessResponse
from app.domains.chats.models import ChatParticipant, ChatType, ParticipantRole
from app.domains.chats.schemas.chat_schemas import (
    ArchiveChatResponse,
    ChangeRoleRequest,
    ChannelCreateRequest,
    ChatParticipantResponse,
    ChatResponse,
    ClearHistoryRequest,
    ClearHistoryResponse,
    GroupChatCreateRequest,
    MarkUnreadRequest,
    MarkUnreadResponse,
    MuteChatRequest,
    MuteChatResponse,
    ParticipantReadState,
    PinChatRequest,
    PinChatResponse,
    PinnedOrderRequest,
    PinnedOrderResponse,
    PrivateChatCreateRequest,
    TransferOwnershipRequest,
    UserListRequest,
)
from app.domains.chats.services import chat_services
from app.domains.files.services import avatar_ownership
from app.domains.messages.schemas.messages_schemas import MessageResponse
from app.domains.messages.services import messages_service
from app.domains.users.dependencies import get_current_user
from app.domains.users.models import User
from app.domains.users.services import user_service
from app.infrastructure.mongo import get_mongo_db
from app.infrastructure.postgres import get_db
from app.infrastructure.redis import get_redis
from app.infrastructure.services.event_publisher import (
    EventPublisher,
    get_event_publisher,
)
from app.infrastructure.services import redis_service

router = APIRouter(prefix="/chats", tags=["Chats"])

# Chat-list menu actions (pin, mark unread, clear history). Per-user, cheap, and a person
# tapping through a menu produces a handful a minute - this only stops a script.
CHAT_MENU_WINDOW = 60
CHAT_MENU_LIMIT = 60

# Deleting a chat is destructive and slow (it purges Mongo and object storage), so it gets a much
# tighter budget than the menu toggles.
CHAT_DELETE_WINDOW = 3600
CHAT_DELETE_LIMIT = 20


async def _menu_rate_limit(redis: Redis, user: User) -> None:
    await enforce_rate_limit(
        redis,
        scope="chat-menu",
        identifier=str(user.id),
        limit=CHAT_MENU_LIMIT,
        window_seconds=CHAT_MENU_WINDOW,
        message="Too many chat list changes. Please slow down.",
    )


async def _announce_epoch(
    db: AsyncSession, publisher: EventPublisher, chat_id: uuid.UUID, epoch
) -> None:
    """Notify remaining members that a new key epoch opened. No-op for unencrypted chats."""
    if epoch is None:
        return

    participant_ids = await chat_services.get_chat_participants_ids(db, chat_id)

    await redis_service.send_key_epoch_started(
        publisher,
        chat_id=chat_id,
        epoch=epoch.epoch,
        member_set_hash=epoch.member_set_hash,
        reason=epoch.reason.value
        if hasattr(epoch.reason, "value")
        else str(epoch.reason),
        recipient_ids=list(participant_ids),
    )


@router.post("/private", response_model=SuccessResponse[ChatResponse])
async def private_chat(
    data: PrivateChatCreateRequest,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    chat = await chat_services.get_or_create_private_chat(
        db, user.id, data.target_user_id
    )
    # Reopening an existing chat must report the caller's own pin/unread state, not defaults.
    mine = next((p for p in chat.participants if p.user_id == user.id), None)
    if mine is not None:
        chat.pinned_at = mine.pinned_at
        chat.pin_position = mine.pin_position
        chat.is_archived = mine.is_archived
        chat.marked_unread = mine.marked_unread
        chat.my_role = mine.role
        chat.muted_until = mine.muted_until
    return SuccessResponse(data=chat)


@router.post("/group", response_model=SuccessResponse[ChatResponse])
async def create_group_chat(
    data: GroupChatCreateRequest,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
    publisher: EventPublisher = Depends(get_event_publisher),
):
    # The schema only anchors the url to the public avatar bucket; without this, a group could be
    # created wearing anyone's avatar.
    if data.avatar_url is not None:
        await avatar_ownership.require_owned_avatar(data.avatar_url, user.id)

    chat = await chat_services.create_group_chat(db, user.id, data)

    await redis_service.send_chat_created_message(
        publisher, chat, user.id, data.participant_ids
    )

    # After the broadcast: that payload goes to every member and must not claim OWNER for them.
    chat.my_role = ParticipantRole.OWNER

    return SuccessResponse(data=chat)


@router.post("/channel", response_model=SuccessResponse[ChatResponse])
async def create_channel(
    data: ChannelCreateRequest,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
    publisher: EventPublisher = Depends(get_event_publisher),
):
    """Create a broadcast channel.

    Channels are signed but not encrypted. See the wire spec: confidentiality is unachievable for
    open-enrollment broadcast, and sender-key distribution does not scale to channel membership.
    """
    if data.avatar_url is not None:
        await avatar_ownership.require_owned_avatar(data.avatar_url, user.id)

    chat = await chat_services.create_channel(db, user.id, data)

    await redis_service.send_chat_created_message(
        publisher, chat, user.id, data.subscriber_ids
    )

    # After the broadcast: that payload goes to every member and must not claim OWNER for them.
    chat.my_role = ParticipantRole.OWNER

    return SuccessResponse(data=chat)


@router.get("/", response_model=SuccessResponse[list[ChatResponse]])
async def get_chats(
    limit: int = Query(20, ge=1, le=100),
    offset: int = Query(0, ge=0),
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
    mongo_db: AsyncIOMotorDatabase = Depends(get_mongo_db),
):
    chats_from_pg, total_count = await chat_services.get_user_chats(
        db, user.id, limit, offset
    )

    if not chats_from_pg:
        return SuccessResponse(
            data=[],
            meta={
                "total": total_count,
                "limit": limit,
                "offset": offset,
                "has_more": False,
            },
        )

    enriched_chats = await chat_services.enrich_chats_with_mongo_data(
        mongo_db, user.id, chats_from_pg
    )

    meta = {
        "total": total_count,
        "limit": limit,
        "offset": offset,
        "has_more": (offset + limit) < total_count,
    }

    return SuccessResponse(data=enriched_chats, meta=meta)


@router.put("/pinned-order", response_model=SuccessResponse[PinnedOrderResponse])
async def set_pinned_order(
    data: PinnedOrderRequest,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
    redis: Redis = Depends(get_redis),
    publisher: EventPublisher = Depends(get_event_publisher),
):
    """Replace the caller's whole pinned-chat order (first id = top).

    `chat_ids` must be exactly the caller's currently pinned chats: duplicates are 400
    PINNED_ORDER_INVALID, any missing/extra/foreign id is 409 PINNED_ORDER_MISMATCH (the device's
    view is stale; reload). Atomic per user. The caller's devices get `pinned_order_changed`.
    """
    await _menu_rate_limit(redis, user)

    order = await chat_services.reorder_pinned_chats(db, user.id, data.chat_ids)
    await redis_service.send_pinned_order_changed(publisher, user.id, order)
    return SuccessResponse(data=PinnedOrderResponse(chat_ids=order))


async def _set_archived(
    chat_id: uuid.UUID,
    archived: bool,
    user: User,
    db: AsyncSession,
    redis: Redis,
    publisher: EventPublisher,
):
    await _menu_rate_limit(redis, user)
    changed = await chat_services.set_chat_archived(db, chat_id, user.id, archived)
    if changed:
        await redis_service.send_chat_archive_changed(publisher, chat_id, user.id, archived)
    return SuccessResponse(data=ArchiveChatResponse(chat_id=chat_id, is_archived=archived))


@router.post("/{chat_id}/archive", response_model=SuccessResponse[ArchiveChatResponse])
async def archive_chat(
    chat_id: uuid.UUID = Path(..., description="Chat ID"),
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
    redis: Redis = Depends(get_redis),
    publisher: EventPublisher = Depends(get_event_publisher),
):
    """Archive this chat for the caller only. Idempotent; 403 for a non-member."""
    return await _set_archived(chat_id, True, user, db, redis, publisher)


@router.delete("/{chat_id}/archive", response_model=SuccessResponse[ArchiveChatResponse])
async def unarchive_chat(
    chat_id: uuid.UUID = Path(..., description="Chat ID"),
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
    redis: Redis = Depends(get_redis),
    publisher: EventPublisher = Depends(get_event_publisher),
):
    """Unarchive this chat for the caller only. Idempotent; 403 for a non-member."""
    return await _set_archived(chat_id, False, user, db, redis, publisher)


@router.get("/{chat_id}", response_model=SuccessResponse[ChatResponse])
async def get_chat(
    chat_id: uuid.UUID,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    participant = await messages_service.is_user_in_chat(db, user.id, chat_id)
    if participant is None:
        raise AppException(
            403, "ACCESS_DENIED", "You dont have permission to access this chat."
        )

    chat = await chat_services.get_chat_by_id(db, chat_id)
    if chat is None:
        raise AppException(404, "NOT_FOUND", "Chat doesn't exist.")

    # Not populated by `get_chat_by_id` itself, since mute is per-participant, not a chat-level
    # column — the list endpoint gets it from the join in `get_user_chats` instead.
    chat.muted_until = participant.muted_until
    chat.pinned_at = participant.pinned_at
    chat.pin_position = participant.pin_position
    chat.is_archived = participant.is_archived
    chat.marked_unread = participant.marked_unread
    chat.my_role = participant.role

    if chat.chat_type == ChatType.PRIVATE:
        chat.peer_is_deleted = bool(
            await db.scalar(
                select(User.deleted_at.is_not(None))
                .join(ChatParticipant, ChatParticipant.user_id == User.id)
                .where(ChatParticipant.chat_id == chat_id, ChatParticipant.user_id != user.id)
                .limit(1)
            )
        )

    return SuccessResponse(data=chat)


@router.get(
    "/{chat_id}/read-state", response_model=SuccessResponse[list[ParticipantReadState]]
)
async def get_read_state(
    chat_id: uuid.UUID = Path(..., description="Chat ID"),
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    """Per-participant read high-water marks for this chat.

    One small payload per chat rather than a per-message endpoint: the client already holds every
    rendered message's ObjectId, so it derives read status for its whole message list (and, for a
    group, a "read by N of M" count and the exact roster) by comparing each participant's
    `last_read_message_id` against those ids locally, refreshing this on the `message_read`
    broadcast rather than polling per message.
    """
    if await messages_service.is_user_in_chat(db, user.id, chat_id) is None:
        raise AppException(
            403, "ACCESS_DENIED", "You dont have permission to access this chat."
        )

    rows = await chat_services.get_chat_read_state(db, chat_id)
    rows = await chat_services.mask_read_state(db, user.id, rows)
    return SuccessResponse(
        data=[
            ParticipantReadState(user_id=participant_id, last_read_message_id=last_read)
            for participant_id, last_read in rows
        ]
    )


@router.get(
    "/{chat_id}/pinned-messages", response_model=SuccessResponse[list[MessageResponse]]
)
async def get_pinned_messages(
    chat_id: uuid.UUID = Path(..., description="Chat ID"),
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
    mongo_db: AsyncIOMotorDatabase = Depends(get_mongo_db),
):
    messages = await messages_service.get_pinned_messages(db, mongo_db, user.id, chat_id)
    return SuccessResponse(data=messages)


@router.patch("/{chat_id}/mute", response_model=SuccessResponse[MuteChatResponse])
async def mute_chat(
    data: MuteChatRequest,
    chat_id: uuid.UUID = Path(..., description="Chat ID"),
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    """Mute or unmute this chat for the calling user only.

    Purely local, per-user state — see `MuteChatRequest` for why a single nullable timestamp is
    enough, and `chat_services.set_chat_mute` for why this never publishes a WebSocket event.
    """
    participant = await chat_services.set_chat_mute(
        db, chat_id, user.id, data.muted_until
    )
    return SuccessResponse(
        data=MuteChatResponse(chat_id=chat_id, muted_until=participant.muted_until)
    )


@router.patch("/{chat_id}/pin", response_model=SuccessResponse[PinChatResponse])
async def pin_chat(
    data: PinChatRequest,
    chat_id: uuid.UUID = Path(..., description="Chat ID"),
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
    redis: Redis = Depends(get_redis),
    publisher: EventPublisher = Depends(get_event_publisher),
):
    """Pin or unpin this chat in the caller's own list (max 5 pinned, 409 PINNED_CHAT_LIMIT).

    Idempotent. Only the caller's other devices are told, via `chat_updated`.
    """
    await _menu_rate_limit(redis, user)

    participant, changed = await chat_services.set_chat_pinned(
        db, chat_id, user.id, data.pinned
    )
    if changed:
        await redis_service.send_pinned_order_changed(
            publisher, user.id, await chat_services.get_pinned_order(db, user.id)
        )
        await redis_service.send_chat_updated(
            publisher,
            chat_id=chat_id,
            recipient_ids=[user.id],
            payload={
                "pin_position": participant.pin_position,
                "pinned": data.pinned,
                "pinned_at": participant.pinned_at.isoformat()
                if participant.pinned_at
                else None,
            },
        )
    return SuccessResponse(
        data=PinChatResponse(
            chat_id=chat_id,
            pinned_at=participant.pinned_at,
            pin_position=participant.pin_position,
        )
    )


@router.patch("/{chat_id}/unread", response_model=SuccessResponse[MarkUnreadResponse])
async def mark_chat_unread(
    data: MarkUnreadRequest,
    chat_id: uuid.UUID = Path(..., description="Chat ID"),
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
    redis: Redis = Depends(get_redis),
    publisher: EventPublisher = Depends(get_event_publisher),
):
    """Set or clear the caller's manual unread flag. Moves no read position.

    The flag is cleared automatically the next time the caller reads the chat (a `message_read`
    frame on the socket) or clears its history.
    """
    await _menu_rate_limit(redis, user)

    marked, changed = await chat_services.set_chat_marked_unread(
        db, chat_id, user.id, data.marked
    )
    if changed:
        await redis_service.send_chat_updated(
            publisher,
            chat_id=chat_id,
            recipient_ids=[user.id],
            payload={"marked_unread": marked},
        )
    return SuccessResponse(data=MarkUnreadResponse(chat_id=chat_id, marked_unread=marked))


@router.post(
    "/{chat_id}/clear-history", response_model=SuccessResponse[ClearHistoryResponse]
)
async def clear_history(
    data: ClearHistoryRequest | None = None,
    chat_id: uuid.UUID = Path(..., description="Chat ID"),
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
    mongo_db: AsyncIOMotorDatabase = Depends(get_mongo_db),
    redis: Redis = Depends(get_redis),
    publisher: EventPublisher = Depends(get_event_publisher),
):
    """Hide the chat's current history from the caller only; everyone else keeps all of it.

    Allowed in every chat type the caller belongs to. Idempotent; on an empty chat it is a no-op.
    """
    await _menu_rate_limit(redis, user)

    if await messages_service.is_user_in_chat(db, user.id, chat_id) is None:
        raise AppException(
            403, "ACCESS_DENIED", "You dont have permission to access this chat."
        )

    floor = await chat_services.clear_chat_history(db, mongo_db, chat_id, user.id)
    if floor is not None:
        await redis_service.send_chat_updated(
            publisher,
            chat_id=chat_id,
            recipient_ids=[user.id],
            payload={"history_cleared": True, "floor": floor},
        )
    return SuccessResponse(
        data=ClearHistoryResponse(chat_id=chat_id, history_start_message_id=floor)
    )


@router.get(
    "/{chat_id}/messages", response_model=SuccessResponse[list[MessageResponse]]
)
async def get_chat_messages(
    chat_id: uuid.UUID = Path(..., description="Chat ID"),
    limit: int = Query(50, ge=1, le=100),
    before_id: str | None = Query(
        None, description="_id of the oldest loaded message."
    ),
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
    mongo_db: AsyncIOMotorDatabase = Depends(get_mongo_db),
):
    messages = await messages_service.get_chat_messages(
        db, mongo_db, user.id, chat_id, limit, before_id
    )
    return SuccessResponse(data=messages)


@router.get(
    "/{chat_id}/messages/around/{message_id}",
    response_model=SuccessResponse[list[MessageResponse]],
)
async def get_messages_around(
    chat_id: uuid.UUID = Path(..., description="Chat ID"),
    message_id: str = Path(..., description="_id of the message to centre the window on."),
    limit: int = Query(50, ge=1, le=100),
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
    mongo_db: AsyncIOMotorDatabase = Depends(get_mongo_db),
):
    """History window containing `message_id`, newest first (same order as `GET /messages`).

    Used to jump to a pinned or replied-to message that is outside the loaded history. 404
    MESSAGE_NOT_FOUND if the message is not visible to the caller in this chat.
    """
    messages = await messages_service.get_messages_around(
        db, mongo_db, user.id, chat_id, message_id, limit
    )
    return SuccessResponse(data=messages)


@router.post(
    "/{chat_id}/delete-participants", response_model=SuccessResponse[ChatResponse]
)
async def delete_participants(
    data: UserListRequest,
    user: User = Depends(get_current_user),
    chat_id: uuid.UUID = Path(..., description="Chat ID"),
    db: AsyncSession = Depends(get_db),
    publisher: EventPublisher = Depends(get_event_publisher),
    mongo_db: AsyncIOMotorDatabase = Depends(get_mongo_db),
):
    chat_p = await messages_service.is_user_in_chat(db, user.id, chat_id)

    if chat_p is None:
        raise AppException(
            403, "ACCESS_DENIED", "You dont have permission to access this chat."
        )

    chat = await chat_services.get_chat_by_id(db, chat_id)
    if chat is None:
        raise AppException(404, "NOT_FOUND", "Chat doesn't exist.")

    if chat.chat_type == ChatType.PRIVATE:
        raise AppException(
            400,
            "INVALID_CHAT_TYPE",
            "Participants of a private chat cannot be changed.",
        )

    if chat_p.role == ParticipantRole.MEMBER:
        raise AppException(
            403,
            "ACCESS_DENIED",
            "You dont have permission to delete participants in this chat.",
        )

    targets = await chat_services.get_participants_by_ids(db, chat_id, data.user_ids)
    actor_rank = chat_services.role_rank(chat_p.role)

    for target in targets:
        if target.user_id == user.id:
            raise AppException(
                400, "INVALID_TARGET", "Use the leave endpoint to remove yourself."
            )

        if chat_services.role_rank(target.role) >= actor_rank:
            raise AppException(
                403,
                "ACCESS_DENIED",
                "You cannot remove a participant with an equal or higher role.",
            )

    removed_ids = [target.user_id for target in targets]

    _, epoch = await chat_services.delete_chat_participants(
        db, chat_id, data.user_ids, mongo_db=mongo_db
    )
    await _announce_epoch(db, publisher, chat_id, epoch)

    # The removed members have to be told separately, and this has to happen *after* the delete
    # while their ids are still in hand. `_announce_epoch` resolves recipients from the current
    # participant list, so they are no longer in it — which is why nothing reached them at all
    # and their clients went on showing a chat they had been thrown out of.
    remaining_ids = list(await chat_services.get_chat_participants_ids(db, chat_id))

    await redis_service.send_participants_removed(
        publisher,
        chat_id=chat_id,
        removed_ids=removed_ids,
        recipient_ids=remaining_ids,
    )
    await redis_service.send_chat_deleted(
        publisher, chat_id=chat_id, recipient_ids=removed_ids
    )

    # Membership decides who can read what, so it belongs in the audit log alongside key changes.
    await audit.record(
        mongo_db,
        AuditEvent.PARTICIPANTS_REMOVED,
        user_id=user.id,
        chat_id=chat_id,
        details={"removed": [str(u) for u in removed_ids]},
    )

    chat = await chat_services.get_chat_by_id(db, chat_id)
    chat.my_role = chat_p.role

    return SuccessResponse(data=chat)


@router.post("/{chat_id}/leave", response_model=SuccessResponse[dict])
async def leave_chat(
    user: User = Depends(get_current_user),
    chat_id: uuid.UUID = Path(..., description="Chat ID"),
    db: AsyncSession = Depends(get_db),
    publisher: EventPublisher = Depends(get_event_publisher),
    mongo_db: AsyncIOMotorDatabase = Depends(get_mongo_db),
):
    """Remove yourself from a group or channel.

    Triggers the same mandatory key rotation as being removed by an admin — a departing member
    keeps every key they already held, so the chat must re-key before sending anything else.
    """
    participant = await messages_service.is_user_in_chat(db, user.id, chat_id)
    if participant is None:
        raise AppException(
            403, "ACCESS_DENIED", "You are not a participant of this chat."
        )

    chat = await chat_services.get_chat_by_id(db, chat_id)
    if chat is None:
        raise AppException(404, "NOT_FOUND", "Chat doesn't exist.")

    if chat.chat_type == ChatType.PRIVATE:
        raise AppException(400, "INVALID_CHAT_TYPE", "You cannot leave a private chat.")

    if participant.role == ParticipantRole.OWNER:
        raise AppException(
            400,
            "OWNER_CANNOT_LEAVE",
            "Transfer ownership before leaving, or delete the chat.",
        )

    epoch = await chat_services.leave_chat(db, chat_id, user.id, mongo_db=mongo_db)
    await _announce_epoch(db, publisher, chat_id, epoch)

    await redis_service.send_participants_removed(
        publisher,
        chat_id=chat_id,
        removed_ids=[user.id],
        recipient_ids=list(await chat_services.get_chat_participants_ids(db, chat_id)),
    )

    return SuccessResponse(data={"message": "You have left the chat."})


@router.post(
    "/{chat_id}/add-participants", response_model=SuccessResponse[ChatResponse]
)
async def add_participants(
    data: UserListRequest,
    user: User = Depends(get_current_user),
    chat_id: uuid.UUID = Path(..., description="Chat ID"),
    db: AsyncSession = Depends(get_db),
    publisher: EventPublisher = Depends(get_event_publisher),
    mongo_db: AsyncIOMotorDatabase = Depends(get_mongo_db),
):
    chat_p = await messages_service.is_user_in_chat(db, user.id, chat_id)

    if chat_p is None:
        raise AppException(
            403, "ACCESS_DENIED", "You dont have permission to access this chat."
        )

    chat = await chat_services.get_chat_by_id(db, chat_id)
    if chat is None:
        raise AppException(404, "NOT_FOUND", "Chat doesn't exist.")

    if chat.chat_type == ChatType.PRIVATE:
        raise AppException(
            400,
            "INVALID_CHAT_TYPE",
            "Participants of a private chat cannot be changed.",
        )

    if chat_p.role == ParticipantRole.MEMBER:
        raise AppException(
            403,
            "ACCESS_DENIED",
            "You dont have permission to add participants to this chat.",
        )

    # Adding an id that does not exist used to hit the foreign key and surface as a 500.
    known = await user_service.get_users_by_ids(db, data.user_ids)
    if len(known) != len(set(data.user_ids)):
        raise AppException(
            400, "UNKNOWN_USER", "One or more of those users do not exist."
        )

    _, epoch = await chat_services.add_chat_participants(
        db, chat_id, data.user_ids, mongo_db=mongo_db
    )
    await _announce_epoch(db, publisher, chat_id, epoch)

    participant_ids = list(await chat_services.get_chat_participants_ids(db, chat_id))
    await redis_service.send_participants_added(
        publisher,
        chat_id=chat_id,
        added_ids=list(set(data.user_ids)),
        recipient_ids=participant_ids,
    )

    await audit.record(
        mongo_db,
        AuditEvent.PARTICIPANTS_ADDED,
        user_id=user.id,
        chat_id=chat_id,
        details={"added": [str(u) for u in set(data.user_ids)]},
    )

    chat = await chat_services.get_chat_by_id(db, chat_id)
    chat.my_role = chat_p.role

    return SuccessResponse(data=chat)


@router.post(
    "/{chat_id}/transfer-ownership",
    response_model=SuccessResponse[ChatParticipantResponse],
)
async def transfer_ownership(
    data: TransferOwnershipRequest,
    user: User = Depends(get_current_user),
    chat_id: uuid.UUID = Path(..., description="Chat ID"),
    db: AsyncSession = Depends(get_db),
    publisher: EventPublisher = Depends(get_event_publisher),
    mongo_db: AsyncIOMotorDatabase = Depends(get_mongo_db),
):
    """Hand ownership of a group or channel to another member.

    `leave_chat` refuses to let an owner leave and tells them to transfer ownership or delete the
    chat — but `change_role` explicitly forbids granting OWNER and no delete endpoint existed, so
    neither instruction could be followed. An owner was stuck in every group they ever created.
    """
    participant = await messages_service.is_user_in_chat(db, user.id, chat_id)
    if participant is None:
        raise AppException(
            403, "ACCESS_DENIED", "You are not a participant of this chat."
        )

    if participant.role is not ParticipantRole.OWNER:
        raise AppException(
            403, "ACCESS_DENIED", "Only the owner can transfer ownership."
        )

    chat = await chat_services.get_chat_by_id(db, chat_id)
    if chat is None:
        raise AppException(404, "NOT_FOUND", "Chat doesn't exist.")

    if chat.chat_type == ChatType.PRIVATE:
        raise AppException(400, "INVALID_CHAT_TYPE", "A private chat has no owner.")

    if data.user_id == user.id:
        raise AppException(400, "INVALID_TARGET", "You already own this chat.")

    new_owner = await chat_services.transfer_ownership(
        db, chat_id, user.id, data.user_id
    )

    await redis_service.send_chat_updated(
        publisher,
        chat_id=chat_id,
        recipient_ids=list(await chat_services.get_chat_participants_ids(db, chat_id)),
        payload={"owner_id": str(data.user_id)},
    )

    await audit.record(
        mongo_db,
        AuditEvent.OWNERSHIP_TRANSFERRED,
        user_id=user.id,
        chat_id=chat_id,
        details={"new_owner_id": str(data.user_id)},
    )

    return SuccessResponse(data=new_owner)


@router.delete("/{chat_id}", response_model=SuccessResponse[dict])
async def delete_chat(
    user: User = Depends(get_current_user),
    chat_id: uuid.UUID = Path(..., description="Chat ID"),
    db: AsyncSession = Depends(get_db),
    redis: Redis = Depends(get_redis),
    publisher: EventPublisher = Depends(get_event_publisher),
    mongo_db: AsyncIOMotorDatabase = Depends(get_mongo_db),
):
    """Delete a group or channel, and every message in it. Owner only, and irreversible.

    Private chats are excluded: deleting one would destroy the other person's copy of the
    conversation on a decision they were never party to.
    """
    await enforce_rate_limit(
        redis,
        scope="chat-delete",
        identifier=str(user.id),
        limit=CHAT_DELETE_LIMIT,
        window_seconds=CHAT_DELETE_WINDOW,
        message="Too many chat deletions. Please wait and try again.",
    )

    participant = await messages_service.is_user_in_chat(db, user.id, chat_id)
    if participant is None:
        raise AppException(
            403, "ACCESS_DENIED", "You are not a participant of this chat."
        )

    chat = await chat_services.get_chat_by_id(db, chat_id)
    if chat is None:
        raise AppException(404, "NOT_FOUND", "Chat doesn't exist.")

    if chat.chat_type == ChatType.PRIVATE:
        raise AppException(
            400, "INVALID_CHAT_TYPE", "A private chat cannot be deleted."
        )

    if participant.role is not ParticipantRole.OWNER:
        raise AppException(403, "ACCESS_DENIED", "Only the owner can delete this chat.")

    # Read before the delete. Afterwards `chat` refers to a row that no longer exists, and it
    # only still answers because the session happens to use expire_on_commit=False.
    chat_type = chat.chat_type.value

    participant_ids = await chat_services.delete_chat(
        db, mongo_db, chat_id, user.id
    )

    await redis_service.send_chat_deleted(
        publisher, chat_id=chat_id, recipient_ids=participant_ids
    )

    await audit.record(
        mongo_db,
        AuditEvent.CHAT_DELETED,
        user_id=user.id,
        chat_id=chat_id,
        details={"chat_type": chat_type, "members": len(participant_ids)},
    )

    return SuccessResponse(data={"message": "Chat deleted."})


@router.post(
    "/{chat_id}/change-role", response_model=SuccessResponse[ChatParticipantResponse]
)
async def change_role(
    data: ChangeRoleRequest,
    user: User = Depends(get_current_user),
    chat_id: uuid.UUID = Path(..., description="Chat ID"),
    db: AsyncSession = Depends(get_db),
):
    chat_p = await messages_service.is_user_in_chat(db, user.id, chat_id)

    if chat_p is None:
        raise AppException(
            403, "ACCESS_DENIED", "You dont have permission to access this chat."
        )

    if await messages_service.is_user_in_chat(db, data.user_id, chat_id) is None:
        raise AppException(400, "USER_NOT_IN_CHAT", "This user is not in this chat.")

    if chat_p.role != ParticipantRole.OWNER:
        raise AppException(
            403,
            "ACCESS_DENIED",
            "You dont have permission to change roles in this chat.",
        )

    if data.role == ParticipantRole.OWNER:
        raise AppException(
            400, "ACCESS_DENIED", "You cannot give OWNER role to someone."
        )

    if user.id == data.user_id:
        raise AppException(403, "ACCESS_DENIED", "You cannot change your role.")

    cp = await chat_services.change_role(db, chat_id, data.user_id, data.role)
    return SuccessResponse(data=cp)
