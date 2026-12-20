import uuid

from fastapi import APIRouter, Depends, Path, Query
from loguru import logger
from motor.motor_asyncio import AsyncIOMotorDatabase
from redis.asyncio import Redis
from sqlalchemy.ext.asyncio import AsyncSession

from app.core import audit
from app.core.audit import AuditEvent
from app.core.exceptions import AppException
from app.core.rate_limit import enforce_rate_limit
from app.core.responses import SuccessResponse
from app.domains.users.dependencies import get_current_user
from app.domains.users.models import User
from app.domains.users.schemas.user_schemas import (
    BlockedUserResponse,
    BlockRequest,
    UserBatchRequest,
    UserLookupRequest,
    UserSearchHit,
    UserSearchResponse,
)
from app.domains.users.services import privacy_service, user_service
from app.infrastructure.mongo import get_mongo_db
from app.infrastructure.postgres import get_db
from app.infrastructure.redis import get_redis
from app.infrastructure.services.event_publisher import EventPublisher, get_event_publisher

router = APIRouter(prefix="/users", tags=["Users"])

# Directory reads are cheap individually and dangerous in bulk: search enumerates usernames and
# the phone branch of the lookup below maps numbers to accounts.
LOOKUP_WINDOW = 60
LOOKUP_PER_WINDOW = 60
SEARCH_PER_WINDOW = 60
BLOCK_PER_WINDOW = 30

# Shorter queries match so many accounts that the search stops being "find the person I know" and
# becomes a way to page through the directory.
SEARCH_MIN_LENGTH = 3


@router.get("/search", response_model=SuccessResponse[list[UserSearchHit]])
async def search_users(
    query: str = Query(
        ...,
        min_length=SEARCH_MIN_LENGTH,
        max_length=50,
        description="Search query for username, at least 3 characters",
    ),
    limit: int = Query(20, ge=1, le=50),
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
    redis: Redis = Depends(get_redis),
):
    await enforce_rate_limit(
        redis,
        scope="user-search",
        identifier=str(user.id),
        limit=SEARCH_PER_WINDOW,
        window_seconds=LOOKUP_WINDOW,
        message="Too many searches. Please slow down.",
    )

    users = await user_service.find_users_by_username(db, query, user.id, limit)
    return SuccessResponse(data=users)


@router.post("/batch", response_model=SuccessResponse[list[UserSearchResponse]])
async def get_users_batch(
    data: UserBatchRequest,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    """Resolve user ids to display names, mirroring POST /crypto/keys/batch.

    Nothing else could do this: `POST /users/lookup` matches username or phone, the chat participant
    list carries only ids and roles, and the crypto roster carries only keys. Without it a client can
    name contacts and private-chat counterparts but not other group members, who then render as a
    truncated uuid.

    Only the public search projection is returned — no email, no phone — because being in a chat with
    someone should not disclose more about them than searching for them would.
    """
    users = await user_service.get_users_by_ids(db, data.user_ids)
    return SuccessResponse(data=users, meta={"count": len(users)})


@router.post("/block", response_model=SuccessResponse[dict])
async def block_user(
    data: BlockRequest,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
    redis: Redis = Depends(get_redis),
    publisher: EventPublisher = Depends(get_event_publisher),
    mongo_db: AsyncIOMotorDatabase = Depends(get_mongo_db),
):
    """Block a user. Idempotent.

    Two effects and nothing else: they can no longer start a private chat with you, and your
    presence and typing are no longer delivered to them. Existing chats and messages are untouched.
    """
    await enforce_rate_limit(
        redis,
        scope="user-block",
        identifier=str(user.id),
        limit=BLOCK_PER_WINDOW,
        window_seconds=LOOKUP_WINDOW,
        message="Too many changes. Please slow down.",
    )
    if data.user_id == user.id:
        raise AppException(400, "INVALID_TARGET", "You cannot block yourself.")

    target = await user_service.get_user_by_id(db, data.user_id)
    if target is None or target.deleted_at is not None or not target.is_verified:
        raise AppException(404, "USER_NOT_FOUND", "User not found.")

    created = await privacy_service.block(db, user.id, target.id)
    if created:
        await audit.record(
            mongo_db, AuditEvent.USER_BLOCKED, user_id=user.id, details={"target_id": str(target.id)}
        )
        # If they were told this account is online, tell them it no longer is.
        try:
            if await privacy_service.is_connected(redis, user.id):
                await publisher.publish_ephemeral(
                    privacy_service.presence_envelope(user.id, False), [target.id]
                )
        except Exception as exc:
            logger.warning(f"presence retraction after block failed: {type(exc).__name__}")
    return SuccessResponse(data={"blocked": True})


@router.delete("/block/{user_id}", response_model=SuccessResponse[dict])
async def unblock_user(
    user_id: uuid.UUID = Path(...),
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
    redis: Redis = Depends(get_redis),
    publisher: EventPublisher = Depends(get_event_publisher),
    mongo_db: AsyncIOMotorDatabase = Depends(get_mongo_db),
):
    """Remove a block. Idempotent: unblocking someone who is not blocked succeeds."""
    await enforce_rate_limit(
        redis,
        scope="user-block",
        identifier=str(user.id),
        limit=BLOCK_PER_WINDOW,
        window_seconds=LOOKUP_WINDOW,
        message="Too many changes. Please slow down.",
    )
    removed = await privacy_service.unblock(db, user.id, user_id)
    if removed:
        await audit.record(
            mongo_db, AuditEvent.USER_UNBLOCKED, user_id=user.id, details={"target_id": str(user_id)}
        )
        try:
            if await privacy_service.is_connected(redis, user.id):
                allowed = await privacy_service.filter_recipients(db, user.id, [user_id], "online")
                if allowed:
                    await publisher.publish_ephemeral(
                        privacy_service.presence_envelope(user.id, True), allowed
                    )
        except Exception as exc:
            logger.warning(f"presence refresh after unblock failed: {type(exc).__name__}")
    return SuccessResponse(data={"blocked": False})


@router.get("/blocked", response_model=SuccessResponse[list[BlockedUserResponse]])
async def list_blocked(
    user: User = Depends(get_current_user), db: AsyncSession = Depends(get_db)
):
    """The people this account has blocked, as public profiles."""
    return SuccessResponse(data=await privacy_service.list_blocked(db, user.id))


async def _lookup(
    db: AsyncSession, redis: Redis, caller: User, query: str
) -> SuccessResponse[UserSearchResponse]:
    """Rate limited because a phone lookup is a reverse-lookup oracle: without a limit, an attacker
    can walk a number range and map phone numbers to accounts. Both routes share one budget.
    """
    await enforce_rate_limit(
        redis,
        scope="user-lookup",
        identifier=str(caller.id),
        limit=LOOKUP_PER_WINDOW,
        window_seconds=LOOKUP_WINDOW,
        message="Too many lookups. Please slow down.",
    )

    found = await user_service.lookup_public_user(db, query)
    if found is None:
        raise AppException(404, "USER_NOT_FOUND", "User not found.")
    return SuccessResponse(data=found)


@router.post("/lookup", response_model=SuccessResponse[UserSearchResponse])
async def lookup_user(
    data: UserLookupRequest,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
    redis: Redis = Depends(get_redis),
):
    """Look one user up by exact username, or by phone number when the query starts with `+`.

    Returns the **public** projection only: being able to find someone must not disclose their
    email address or phone number. A POST so that a phone number never appears in a URL, and so
    never in an access log or browser history.
    """
    return await _lookup(db, redis, user, data.query)


@router.get("/{query}", response_model=SuccessResponse[UserSearchResponse])
async def find_user(
    query: str,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
    redis: Redis = Depends(get_redis),
):
    """Look one user up by exact username. Phone numbers go through `POST /users/lookup`."""
    if query.startswith("+"):
        raise AppException(
            400,
            "USE_LOOKUP_ENDPOINT",
            "Look up phone numbers with POST /users/lookup.",
        )
    return await _lookup(db, redis, user, query)
