from fastapi import APIRouter, Depends, Query
from redis.asyncio import Redis
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.exceptions import AppException
from app.core.rate_limit import enforce_rate_limit
from app.core.responses import SuccessResponse
from app.domains.users.dependencies import get_current_user
from app.domains.users.models import User
from app.domains.users.schemas.user_schemas import (
    UserBatchRequest,
    UserLookupRequest,
    UserSearchResponse,
)
from app.domains.users.services import user_service
from app.infrastructure.postgres import get_db
from app.infrastructure.redis import get_redis

router = APIRouter(prefix="/users", tags=["Users"])

# Directory reads are cheap individually and dangerous in bulk: search enumerates usernames and
# the phone branch of the lookup below maps numbers to accounts.
LOOKUP_WINDOW = 60
LOOKUP_PER_WINDOW = 60
SEARCH_PER_WINDOW = 60


@router.get("/search", response_model=SuccessResponse[list[UserSearchResponse]])
async def search_users(
    query: str = Query(
        ..., min_length=1, max_length=50, description="Search query for username"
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
