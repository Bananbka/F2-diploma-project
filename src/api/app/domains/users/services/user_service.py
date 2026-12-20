import uuid
from datetime import datetime, timezone

from sqlalchemy import or_, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession
from starlette import status

from app.core.exceptions import AppException
from app.core.security import get_password_hash_async
from app.domains.users.models.user import User
from app.domains.users.schemas.user_schemas import UserCreate
from app.domains.users.services import privacy_service


async def get_user_by_id(db: AsyncSession, user_id: uuid.UUID) -> User | None:
    result = await db.execute(select(User).where(User.id == user_id))
    return result.scalar_one_or_none()


async def lock_user(db: AsyncSession, user_id: uuid.UUID) -> User | None:
    """Re-read one user under a row lock, held until the transaction ends."""
    result = await db.execute(
        select(User)
        .where(User.id == user_id)
        .with_for_update()
        .execution_options(populate_existing=True)
    )
    return result.scalar_one_or_none()


async def get_user_by_username(db: AsyncSession, username: str) -> User | None:
    result = await db.execute(select(User).where(User.username == username))
    return result.scalar_one_or_none()


async def get_user_by_phone(db: AsyncSession, phone_number: str) -> User | None:
    result = await db.execute(select(User).where(User.phone_number == phone_number))
    return result.scalar_one_or_none()


async def get_user_by_email_and_username(
    db: AsyncSession, username: str, email: str
) -> User | None:
    result = await db.execute(
        select(User).where(
            User.username == username,
            User.email == email,
            User.deleted_at.is_(None),
        )
    )
    return result.scalar_one_or_none()


async def get_user_by_email(
    db: AsyncSession, email: str, *, for_update: bool = False
) -> User | None:
    stmt = select(User).where(User.email == email)
    if for_update:
        stmt = stmt.with_for_update()
    result = await db.execute(stmt)
    return result.scalar_one_or_none()


async def lookup_public_user(db: AsyncSession, query: str) -> User | None:
    """One discoverable account by exact username, or by phone number when `query` starts with `+`.

    Neither a tombstone (its placeholders mean nothing, and a former name or number must not
    resolve to it) nor an unverified account (the address is unproven, so the sign-up may be
    someone else's data) is discoverable.

    A phone query succeeds only for an account that opted in with `find_by_phone`, and otherwise
    answers exactly as for an unknown number: confirming that a number belongs to *somebody* who
    chose not to be found would defeat the choice. Username lookups are unaffected.
    """
    by_phone = query.startswith("+")
    finder = get_user_by_phone if by_phone else get_user_by_username
    user = await finder(db, query)
    if (
        user is None
        or user.deleted_at is not None
        or not user.is_verified
        or not user.is_active
    ):
        return None
    if by_phone and not privacy_service.effective_settings(user.privacy_settings)["find_by_phone"]:
        return None
    return user


async def find_users_by_username(
    db: AsyncSession, username: str, current_user_id: uuid.UUID, limit: int
) -> list[User] | None:
    """Substring search over usernames.

    LIKE wildcards in the query are escaped. Unescaped, a search for `%` matched every account in
    the system, turning the search box into a bulk directory export one page at a time.
    """
    pattern = username.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")

    stmt = (
        select(User)
        .where(
            User.username.ilike(f"%{pattern}%", escape="\\"),
            User.id != current_user_id,
            User.is_active.is_(True),
            User.is_verified.is_(True),
        )
        .order_by(User.username)
        .limit(limit)
    )
    results = await db.execute(stmt)
    return results.scalars().all()


async def get_users_by_ids(db: AsyncSession, user_ids: list[uuid.UUID]) -> list[User]:
    """Look up several users at once.

    Ids that do not exist are simply absent from the result rather than raising — a caller resolving
    a roster should not fail wholesale because one member's account was deleted. Unverified accounts
    are absent too; tombstones stay, so old history can still be labelled "Deleted user".
    """
    stmt = select(User).where(
        User.id.in_(set(user_ids)),
        or_(User.is_verified.is_(True), User.deleted_at.is_not(None)),
    )
    results = await db.execute(stmt)
    return list(results.scalars().all())


async def _raise_taken(db: AsyncSession, user_in: UserCreate) -> None:
    """Raise the same error the pre-checks would for whichever unique value is already in use."""
    if await get_user_by_email(db, user_in.email):
        raise AppException(409, "INVALID_EMAIL", "Email already exists.") from None
    if user_in.phone_number and await get_user_by_phone(db, user_in.phone_number):
        raise AppException(409, "INVALID_PHONE", "Phone number already registered.") from None
    if await get_user_by_username(db, user_in.username):
        raise AppException(
            400, "USER_ALREADY_EXISTS", "User with that username already exists."
        ) from None


async def create_user(db: AsyncSession, user_in: UserCreate) -> User | None:
    existing_user = await get_user_by_username(db, user_in.username)
    if existing_user:
        raise AppException(
            status_code=status.HTTP_400_BAD_REQUEST,
            error_code="USER_ALREADY_EXISTS",
            message="User with that username already exists.",
        )

    now = datetime.now(timezone.utc)
    user_dict = {
        **user_in.model_dump(exclude={"password", "confirm_age", "accepted_terms_version"}),
        "hashed_password": await get_password_hash_async(user_in.password),
        # The route has already refused anything but a confirmed age and the current terms; these
        # record that it happened and when.
        "terms_version": user_in.accepted_terms_version,
        "terms_accepted_at": now,
        "age_confirmed_at": now,
    }

    user = User(**user_dict)

    db.add(user)
    try:
        await db.commit()
    except IntegrityError:
        # Another registration took one of the unique values after the pre-checks. Answered here,
        # because the database's message quotes the value ("Key (email)=(...)") and would be logged.
        await db.rollback()
        await _raise_taken(db, user_in)
        raise
    await db.refresh(user)

    return user
