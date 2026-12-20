import uuid

from fastapi import APIRouter, Depends, Request, Response
from fastapi import Path, Query
from motor.motor_asyncio import AsyncIOMotorDatabase
from sqlalchemy.ext.asyncio import AsyncSession
from loguru import logger
from redis.asyncio import Redis

from app.core.exceptions import AppException
from app.core.config import settings
from app.core.rate_limit import enforce_rate_limit, enforce_user_tiers
from app.core.responses import SuccessResponse
from app.domains.chats.services.chat_services import get_chat_participants_ids
from app.domains.messages.schemas.messages_schemas import (
    MessageResponse,
    MessageCreateRequest,
    MessageUpdateRequest,
    ReactionRequest,
)
from app.domains.messages.schemas.ws_schemas import WSMessageEnvelope, WSEventType
from app.domains.messages.services import messages_service
from app.domains.users.dependencies import get_current_user
from app.domains.users.models import User
from app.infrastructure.mongo import get_mongo_db
from app.infrastructure.postgres import get_db
from app.infrastructure.redis import get_redis
from app.infrastructure.services.event_publisher import (
    EventPublisher,
    get_event_publisher,
)

router = APIRouter(prefix="/messages", tags=["Messages"])

# Generous enough not to touch normal chat use, but bounded so a compromised or buggy client
# cannot flood a chat or hammer envelope validation. Per user, not per chat, since fan-out already
# resolves per-participant regardless of which chat a burst targets.
MESSAGE_WRITE_WINDOW = 60
MESSAGE_WRITE_LIMIT = 300

# Reacting is cheap and expected to happen far more often than sending, so it gets a higher cap on
# the same window. Pinning is the opposite: rare and restricted to admins/owners already, so it
# gets a much tighter one — mostly to bound a buggy client rather than a malicious one.
REACTION_WRITE_WINDOW = 60
REACTION_WRITE_LIMIT = 600
PIN_WRITE_WINDOW = 60

# Reading a poll's votes is a per-user read like a directory lookup: cheap, but a loop over a
# 200-row page should not be free.
POLL_VOTES_READ_WINDOW = 60
POLL_VOTES_READ_LIMIT = 120
PIN_WRITE_LIMIT = 60


def send_tiers() -> list[tuple[str, int, int]]:
    """Burst then sustained tiers for POST /messages/ (sends, stickers, forwards, poll controls)."""
    return [
        ("burst", settings.MSG_SEND_BURST_LIMIT, settings.MSG_SEND_BURST_WINDOW),
        ("sustained", settings.MSG_SEND_SUSTAINED_LIMIT, settings.MSG_SEND_SUSTAINED_WINDOW),
    ]


async def _fan_out(
    publisher: EventPublisher, db: AsyncSession, chat_id, envelope: WSMessageEnvelope
) -> None:
    """Deliver an event to every participant of a chat, after the write it describes was saved.

    A failure here is logged and swallowed. The message is already committed, so answering 5xx
    would make the client retry and the user see a duplicate (or a spurious "not sent"); the
    response stays what the write actually was. Members who missed the live event get it from
    their stream cursor or the next HTTP reload.
    """
    try:
        participant_ids = await get_chat_participants_ids(db, chat_id)
        await publisher.publish_durable(envelope, participant_ids)
    except Exception:
        logger.exception(
            f"event fan-out failed after save: type={envelope.event_type} chat={chat_id}"
        )


async def _broadcast(
    publisher: EventPublisher, db: AsyncSession, event_type: WSEventType, msg: MessageResponse, user_id
) -> None:
    await _fan_out(
        publisher,
        db,
        msg.chat_id,
        WSMessageEnvelope(
            event_type=event_type,
            chat_id=msg.chat_id,
            user_id=user_id,
            payload=msg.model_dump(mode="json", by_alias=True),
        ),
    )


# MESSAGES CRUD
@router.post("", response_model=SuccessResponse[MessageResponse], status_code=201)
@router.post("/", response_model=SuccessResponse[MessageResponse], status_code=201,
             include_in_schema=False)
async def create_message(
        message_in: MessageCreateRequest, response: Response, request: Request,
        user: User = Depends(get_current_user),
        db: AsyncSession = Depends(get_db), redis: Redis = Depends(get_redis),
        publisher: EventPublisher = Depends(get_event_publisher),
        mongo_db: AsyncIOMotorDatabase = Depends(get_mongo_db)
):
    await enforce_rate_limit(
        redis,
        scope="message-send",
        identifier=str(user.id),
        limit=MESSAGE_WRITE_LIMIT,
        window_seconds=MESSAGE_WRITE_WINDOW,
        message="You are sending messages too quickly. Please slow down.",
    )
    await enforce_user_tiers(
        redis, request, scope="message-send", user_id=user.id,
        tiers=send_tiers(),
        message="You are sending messages too quickly. Please slow down.",
    )

    new_msg, created = await messages_service.send_message(db, mongo_db, user.id, message_in)

    if not created:
        # Idempotent replay. Broadcast again regardless: the original request may have died
        # between the insert and the publish, and clients dedup by message id.
        response.status_code = 200

    await _broadcast(publisher, db, WSEventType.NEW_MESSAGE, new_msg, user.id)

    return SuccessResponse(data=new_msg)


@router.get(
    "/{chat_id}/polls/{poll_message_id}/votes",
    response_model=SuccessResponse[list[MessageResponse]],
)
async def get_poll_votes(
        chat_id: uuid.UUID = Path(..., description="Chat ID"),
        poll_message_id: str = Path(..., description="Poll message ID"),
        limit: int = Query(100, ge=1, le=200),
        before: str | None = Query(None, description="_id of the oldest control message loaded."),
        user: User = Depends(get_current_user),
        db: AsyncSession = Depends(get_db), mongo_db: AsyncIOMotorDatabase = Depends(get_mongo_db),
        redis: Redis = Depends(get_redis),
):
    """Sealed vote / close messages of one poll, newest first. Clients decrypt and tally."""
    await enforce_rate_limit(
        redis,
        scope="poll-votes-read",
        identifier=str(user.id),
        limit=POLL_VOTES_READ_LIMIT,
        window_seconds=POLL_VOTES_READ_WINDOW,
        message="You are loading poll votes too quickly. Please slow down.",
    )

    votes = await messages_service.get_poll_votes(
        db, mongo_db, user.id, chat_id, poll_message_id, limit, before
    )
    return SuccessResponse(data=votes)


@router.put("/{message_id}", response_model=SuccessResponse[MessageResponse])
async def edit_message(
        message_in: MessageUpdateRequest, request: Request,
        message_id: str = Path(..., description="Message ID"), user: User = Depends(get_current_user),
        db: AsyncSession = Depends(get_db), mongo_db: AsyncIOMotorDatabase = Depends(get_mongo_db),
        redis: Redis = Depends(get_redis),
        publisher: EventPublisher = Depends(get_event_publisher)
):
    await enforce_rate_limit(
        redis,
        scope="message-send",
        identifier=str(user.id),
        limit=MESSAGE_WRITE_LIMIT,
        window_seconds=MESSAGE_WRITE_WINDOW,
        message="You are sending messages too quickly. Please slow down.",
    )
    await enforce_user_tiers(
        redis, request, scope="message-edit", user_id=user.id,
        tiers=[("minute", settings.MSG_EDIT_LIMIT, settings.MSG_EDIT_WINDOW)],
        message="You are editing messages too quickly. Please slow down.",
    )

    upd_msg = await messages_service.update_message(db, mongo_db, user.id, message_id, message_in)

    await _broadcast(publisher, db, WSEventType.MESSAGE_EDITED, upd_msg, user.id)

    return SuccessResponse(data=upd_msg)


@router.delete("/{message_id}", response_model=SuccessResponse[dict])
async def delete_message(
        request: Request,
        message_id: str = Path(..., description="Message ID"), user: User = Depends(get_current_user),
        db: AsyncSession = Depends(get_db), mongo_db: AsyncIOMotorDatabase = Depends(get_mongo_db),
        redis: Redis = Depends(get_redis),
        publisher: EventPublisher = Depends(get_event_publisher)
):
    await enforce_user_tiers(
        redis, request, scope="message-delete", user_id=user.id,
        tiers=[("minute", settings.MSG_DELETE_LIMIT, settings.MSG_DELETE_WINDOW)],
        message="You are deleting messages too quickly. Please slow down.",
    )

    chat_id = await messages_service.delete_message(db, mongo_db, user.id, message_id)

    await _fan_out(
        publisher,
        db,
        chat_id,
        WSMessageEnvelope(
            event_type=WSEventType.MESSAGE_DELETED,
            chat_id=chat_id,
            user_id=user.id,
            payload={"message_id": str(message_id)},
        ),
    )

    return SuccessResponse(data={"message": "Message deleted"})


# REACTIONS
@router.post("/{message_id}/reactions", response_model=SuccessResponse[MessageResponse])
async def react_to_message(
        reaction_in: ReactionRequest, request: Request,
        message_id: str = Path(..., description="Message ID"), user: User = Depends(get_current_user),
        db: AsyncSession = Depends(get_db), mongo_db: AsyncIOMotorDatabase = Depends(get_mongo_db),
        redis: Redis = Depends(get_redis),
        publisher: EventPublisher = Depends(get_event_publisher)
):
    """Toggle the caller's reaction with this emoji.

    Reacting with an emoji the caller already placed on this message removes it again; reacting
    with a different one adds an additional, independent reaction. See
    `messages_service.toggle_reaction` for the reasoning.
    """
    await enforce_rate_limit(
        redis,
        scope="message-reaction",
        identifier=str(user.id),
        limit=REACTION_WRITE_LIMIT,
        window_seconds=REACTION_WRITE_WINDOW,
        message="You are reacting too quickly. Please slow down.",
    )
    await enforce_user_tiers(
        redis, request, scope="message-reaction", user_id=user.id,
        tiers=[("burst", settings.MSG_REACTION_BURST_LIMIT, settings.MSG_REACTION_BURST_WINDOW)],
        message="You are reacting too quickly. Please slow down.",
    )

    msg, added = await messages_service.toggle_reaction(
        db, mongo_db, user.id, message_id, reaction_in.emoji
    )

    await _broadcast(
        publisher,
        db,
        WSEventType.MESSAGE_REACTION_ADDED if added else WSEventType.MESSAGE_REACTION_REMOVED,
        msg,
        user.id,
    )

    return SuccessResponse(data=msg)


@router.delete(
    "/{message_id}/reactions/{emoji}", response_model=SuccessResponse[MessageResponse]
)
async def unreact_to_message(
        request: Request,
        message_id: str = Path(..., description="Message ID"),
        emoji: str = Path(..., description="The emoji to remove", min_length=1, max_length=32),
        user: User = Depends(get_current_user),
        db: AsyncSession = Depends(get_db), mongo_db: AsyncIOMotorDatabase = Depends(get_mongo_db),
        redis: Redis = Depends(get_redis),
        publisher: EventPublisher = Depends(get_event_publisher)
):
    """Explicit removal, distinct from the toggle above and idempotent: removing a reaction that
    was never there is a success, not a 404."""
    # Deliberately NOT `validate_emoji`: that guards what may be *added*. Removal is a `$pull` of
    # the caller's own entry matching this exact string, so there is nothing a malformed value can
    # do except match nothing — while running the stricter add-time grammar here would strand any
    # reaction stored before that grammar existed, with no way for its owner to take it back.
    emoji = emoji.strip()
    if not emoji:
        raise AppException(422, "INVALID_EMOJI", "emoji must not be empty")

    await enforce_rate_limit(
        redis,
        scope="message-reaction",
        identifier=str(user.id),
        limit=REACTION_WRITE_LIMIT,
        window_seconds=REACTION_WRITE_WINDOW,
        message="You are reacting too quickly. Please slow down.",
    )
    await enforce_user_tiers(
        redis, request, scope="message-reaction", user_id=user.id,
        tiers=[("burst", settings.MSG_REACTION_BURST_LIMIT, settings.MSG_REACTION_BURST_WINDOW)],
        message="You are reacting too quickly. Please slow down.",
    )

    msg = await messages_service.remove_reaction(db, mongo_db, user.id, message_id, emoji)

    await _broadcast(publisher, db, WSEventType.MESSAGE_REACTION_REMOVED, msg, user.id)

    return SuccessResponse(data=msg)


# PINNING
@router.post("/{message_id}/pin", response_model=SuccessResponse[MessageResponse])
async def pin_message(
        message_id: str = Path(..., description="Message ID"), user: User = Depends(get_current_user),
        db: AsyncSession = Depends(get_db), mongo_db: AsyncIOMotorDatabase = Depends(get_mongo_db),
        redis: Redis = Depends(get_redis),
        publisher: EventPublisher = Depends(get_event_publisher)
):
    """Pin a message. Open to either participant in a private chat; admins and the owner only in
    groups and channels. Idempotent, and bounded by a per-chat cap — see `messages_service.pin_message`."""
    await enforce_rate_limit(
        redis,
        scope="message-pin",
        identifier=str(user.id),
        limit=PIN_WRITE_LIMIT,
        window_seconds=PIN_WRITE_WINDOW,
        message="You are pinning messages too quickly. Please slow down.",
    )

    msg = await messages_service.pin_message(db, mongo_db, user.id, message_id)

    await _broadcast(publisher, db, WSEventType.MESSAGE_PINNED, msg, user.id)

    return SuccessResponse(data=msg)


@router.post("/{message_id}/unpin", response_model=SuccessResponse[MessageResponse])
async def unpin_message(
        message_id: str = Path(..., description="Message ID"), user: User = Depends(get_current_user),
        db: AsyncSession = Depends(get_db), mongo_db: AsyncIOMotorDatabase = Depends(get_mongo_db),
        redis: Redis = Depends(get_redis),
        publisher: EventPublisher = Depends(get_event_publisher)
):
    """Unpin a message. Same permission rule as pinning. Idempotent."""
    await enforce_rate_limit(
        redis,
        scope="message-pin",
        identifier=str(user.id),
        limit=PIN_WRITE_LIMIT,
        window_seconds=PIN_WRITE_WINDOW,
        message="You are pinning messages too quickly. Please slow down.",
    )

    msg = await messages_service.unpin_message(db, mongo_db, user.id, message_id)

    await _broadcast(publisher, db, WSEventType.MESSAGE_UNPINNED, msg, user.id)

    return SuccessResponse(data=msg)
