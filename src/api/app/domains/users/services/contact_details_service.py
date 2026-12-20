"""Changing the email address and phone number of an existing account (GDPR art. 16).

**Email** changes in two steps. The request sends a six-digit code to the *new* address and records
that address server-side; the confirmation presents the code. The old address keeps working, for
sign-in recovery and for everything else, until the confirmation succeeds, and the account stays
verified because the new address has just proved itself by receiving the code.

The code is bound to the pair (account, new address) through the OTP digest, so it cannot be
confirmed for a different address than the one it was mailed to even if the pending record were
tampered with, and it carries the usual five-attempt limit and single use.

**Phone** is not verified at all, as at registration: it is a discovery hint the owner chooses to
publish, not a credential. It can be set or removed.
"""

import uuid

from redis.asyncio import Redis
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.exceptions import AppException
from app.domains.users.models import User
from app.domains.users.services import user_service
from app.domains.users.services.auth_service import check_otp, generate_otp

EMAIL_CHANGE_NAMING = "email-change"
EMAIL_CHANGE_TTL_SECONDS = 600


def _pending_key(user_id: uuid.UUID) -> str:
    return f"email-change-pending:{user_id}"


def _identificator(user_id: uuid.UUID, new_email: str) -> str:
    return f"{user_id}|{new_email.strip().lower()}"


async def start_email_change(redis: Redis, db: AsyncSession, user: User, new_email: str) -> str:
    """Issue a code for `new_email` and remember it as pending. Returns the code, to be mailed.

    Raises:
        AppException: 400 `EMAIL_UNCHANGED` for the current address, 409 `EMAIL_TAKEN` when another
            account has it (registration answers the same way, so this reveals nothing new).
    """
    if new_email.strip().lower() == user.email.strip().lower():
        raise AppException(400, "EMAIL_UNCHANGED", "That is already your email address.")

    if await user_service.get_user_by_email(db, new_email):
        raise AppException(409, "EMAIL_TAKEN", "That email address is already in use.")

    code = await generate_otp(
        redis,
        EMAIL_CHANGE_NAMING,
        _identificator(user.id, new_email),
        ttl_seconds=EMAIL_CHANGE_TTL_SECONDS,
    )
    # One pending change per account: a newer request replaces the older one. The code issued for
    # the replaced address keeps its own key and simply expires unused.
    await redis.setex(_pending_key(user.id), EMAIL_CHANGE_TTL_SECONDS, new_email.strip())
    return code


async def confirm_email_change(redis: Redis, db: AsyncSession, user: User, code: str) -> str:
    """Apply the pending change if `code` is right. Commits. Returns the new address.

    Raises:
        AppException: 400 `INVALID_OTP` for a missing, expired or wrong code (deliberately the same
            answer), 409 `EMAIL_TAKEN` if someone registered the address in the meantime.
    """
    new_email = await redis.get(_pending_key(user.id))
    if not new_email:
        raise AppException(400, "INVALID_OTP", "Invalid or expired code.")

    if not await check_otp(redis, EMAIL_CHANGE_NAMING, _identificator(user.id, new_email), code):
        raise AppException(400, "INVALID_OTP", "Invalid or expired code.")

    locked = await user_service.lock_user(db, user.id)
    if locked is None or locked.deleted_at is not None:
        raise AppException(400, "INVALID_OTP", "Invalid or expired code.")

    locked.email = new_email
    # Proved by receiving the code. Stated rather than assumed, so an account that somehow was not
    # verified is not left in a state where the new address is unconfirmed.
    locked.is_verified = True
    try:
        await db.commit()
    except IntegrityError:
        await db.rollback()
        raise AppException(409, "EMAIL_TAKEN", "That email address is already in use.") from None

    await redis.delete(_pending_key(user.id))
    return new_email


async def set_phone(db: AsyncSession, user: User, phone_number: str | None) -> bool:
    """Set or clear the number. Commits. Returns whether anything changed.

    Raises:
        AppException: 409 `PHONE_TAKEN` if another account has it.
    """
    if phone_number == user.phone_number:
        return False

    if phone_number is not None:
        owner = await user_service.get_user_by_phone(db, phone_number)
        if owner is not None and owner.id != user.id:
            raise AppException(409, "PHONE_TAKEN", "That phone number is already registered.")

    user.phone_number = phone_number
    try:
        await db.commit()
    except IntegrityError:
        await db.rollback()
        raise AppException(409, "PHONE_TAKEN", "That phone number is already registered.") from None
    await db.refresh(user)
    return True
