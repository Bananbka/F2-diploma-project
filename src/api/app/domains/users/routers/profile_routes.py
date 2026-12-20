from datetime import datetime, timezone

import anyio
from loguru import logger
from fastapi import APIRouter, Depends, File, Path, Request, Response, UploadFile
from motor.motor_asyncio import AsyncIOMotorDatabase
from redis.asyncio import Redis
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core import audit
from app.core.audit import AuditEvent
from app.core.config import settings
from app.core.exceptions import AppException
from app.core.rate_limit import client_identifier, enforce_rate_limit, reset_rate_limit
from app.core.responses import SuccessResponse
from app.core.security import delete_token_cookies, revocation_cutoff, verify_password_async
from app.domains.chats.models import Chat
from app.domains.files.services import avatar_ownership
from app.domains.files.services.image_metadata import (
    ImageMetadataError,
    ImageTooLargeError,
    strip_metadata,
)
from app.domains.users.dependencies import get_current_unverified_user, get_current_user
from app.domains.users.models import User
from app.domains.users.schemas.appearance_schemas import Appearance, AppearanceResponse
from app.domains.users.schemas.profile_schemas import (
    EmailChangeConfirm,
    EmailChangeRequest,
    ExportRequest,
    PhoneChangeRequest,
    PrivacySettings,
    PrivacySettingsPatch,
    ProfileRequestSchema,
    TermsAcceptRequest,
)
from app.domains.users.schemas.user_schemas import AccountDeleteRequest, UserResponse
from app.domains.users.routers.auth_routes import (
    CHANGE_PASSWORD_PER_ACCOUNT,
    CHANGE_PASSWORD_WINDOW,
    OTP_REQUEST_PER_ACCOUNT,
    OTP_REQUEST_WINDOW,
    REAUTH_SCOPE,
)
from app.domains.users.services import (
    account_deletion_service,
    background_image,
    contact_details_service,
    deletion_job_service,
    export_service,
    privacy_service,
)
from app.domains.users.services.profile_service import is_username_taken
from app.domains.users.tasks import EmailTasks, enqueue_email, process_deletion_jobs_task
from app.infrastructure.mongo import get_mongo_db
from app.infrastructure.redis import get_events_redis, get_redis
from app.infrastructure.services.event_publisher import (
    EventPublisher,
    gap_key,
    get_event_publisher,
    stream_key,
)
from app.infrastructure.services import redis_service
from app.infrastructure.minio import minio_manager
from app.infrastructure.postgres import get_db

router = APIRouter(prefix="/profile", tags=["Profile"])


@router.get("/me", response_model=SuccessResponse[UserResponse])
async def get_me(current_user: User = Depends(get_current_user)):
    return SuccessResponse(data=current_user)


# ---------------------------------------------------------------------------- consent and privacy


async def _reauthenticate(
    request: Request,
    redis: Redis,
    mongo_db: AsyncIOMotorDatabase,
    user: User,
    password: str,
    action: str,
) -> None:
    """Re-check the password of an already signed-in session before a sensitive change.

    Draws on the same counter as change-password and account deletion, so alternating between them
    does not multiply the guesses a stolen session gets.
    """
    await enforce_rate_limit(
        redis,
        scope=REAUTH_SCOPE,
        identifier=str(user.id),
        limit=CHANGE_PASSWORD_PER_ACCOUNT,
        window_seconds=CHANGE_PASSWORD_WINDOW,
        message="Too many failed attempts. Please wait and try again.",
    )
    if not await verify_password_async(password, user.hashed_password):
        await audit.record(
            mongo_db,
            AuditEvent.PASSWORD_REAUTH_FAILED,
            user_id=user.id,
            client_ip=client_identifier(request),
            details={"action": action},
        )
        raise AppException(401, "INVALID_PASSWORD", "Invalid password.")
    await reset_rate_limit(
        redis, scope=REAUTH_SCOPE, identifier=str(user.id), window_seconds=CHANGE_PASSWORD_WINDOW
    )


@router.post("/terms", response_model=SuccessResponse[UserResponse])
async def accept_terms(
    data: TermsAcceptRequest,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
    mongo_db: AsyncIOMotorDatabase = Depends(get_mongo_db),
):
    """Record that an existing account has accepted the current terms and privacy notice."""
    if data.version != settings.TERMS_VERSION:
        raise AppException(
            400,
            "TERMS_VERSION_MISMATCH",
            "The terms and privacy notice changed. Reload the page and accept the current version.",
        )
    user.terms_version = data.version
    user.terms_accepted_at = datetime.now(timezone.utc)
    await db.commit()
    await db.refresh(user)
    await audit.record(
        mongo_db,
        AuditEvent.TERMS_ACCEPTED,
        user_id=user.id,
        details={"version": data.version, "via": "profile"},
    )
    return SuccessResponse(data=user)


@router.get("/privacy", response_model=SuccessResponse[PrivacySettings])
async def get_privacy(user: User = Depends(get_current_user)):
    return SuccessResponse(data=privacy_service.privacy_of(user))


@router.patch("/privacy", response_model=SuccessResponse[PrivacySettings])
async def patch_privacy(
    data: PrivacySettingsPatch,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
    redis: Redis = Depends(get_redis),
    publisher: EventPublisher = Depends(get_event_publisher),
    mongo_db: AsyncIOMotorDatabase = Depends(get_mongo_db),
):
    """Partial update of the four switches. A null value is a mistake, not an instruction."""
    changes = data.model_dump(exclude_unset=True)
    if any(value is None for value in changes.values()):
        raise AppException(400, "INVALID_SETTING", "A setting cannot be cleared; omit it instead.")

    await enforce_rate_limit(
        redis,
        scope="privacy-settings",
        identifier=str(user.id),
        limit=30,
        window_seconds=60,
    )
    new_settings, changed = await privacy_service.update_privacy(db, user, changes)

    if changed:
        await audit.record(
            mongo_db,
            AuditEvent.PRIVACY_SETTINGS_CHANGED,
            user_id=user.id,
            details={"changed": sorted(changed), "values": changed},
        )

    # Hiding the status while connected must retract the "online" peers were already shown, and
    # showing it again must announce it; otherwise the switch only works from the next connection.
    if "show_online" in changed:
        try:
            if await privacy_service.is_connected(redis, user.id):
                await privacy_service.broadcast_presence(
                    publisher,
                    user.id,
                    online=changed["show_online"],
                    respect_privacy=changed["show_online"],
                )
        except Exception as exc:
            logger.warning(f"presence refresh after a privacy change failed: {type(exc).__name__}")

    return SuccessResponse(data=new_settings)


# ------------------------------------------------------------------------- email and phone


@router.post("/email/change-request", response_model=SuccessResponse[dict])
async def request_email_change(
    data: EmailChangeRequest,
    request: Request,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
    redis: Redis = Depends(get_redis),
    mongo_db: AsyncIOMotorDatabase = Depends(get_mongo_db),
):
    """Send a six-digit code to the new address. The current address is unchanged until it is used."""
    # An outbound-mail limit as much as a security one: without it this is a mail cannon aimed at
    # any address.
    await enforce_rate_limit(
        redis,
        scope="email-change-request",
        identifier=str(user.id),
        limit=OTP_REQUEST_PER_ACCOUNT,
        window_seconds=OTP_REQUEST_WINDOW,
        message="A code was just sent. Please wait before requesting another.",
    )
    await _reauthenticate(request, redis, mongo_db, user, data.password, "email_change")

    code = await contact_details_service.start_email_change(redis, db, user, data.new_email)
    enqueue_email(EmailTasks.EMAIL_CHANGE, data.new_email, code)
    await audit.record(
        mongo_db,
        AuditEvent.EMAIL_CHANGE_REQUESTED,
        user_id=user.id,
        details={"new_email_hmac": audit.email_digest(data.new_email)},
    )
    return SuccessResponse(data={"message": "A confirmation code was sent to the new address."})


@router.post("/email/change-confirm", response_model=SuccessResponse[UserResponse])
async def confirm_email_change(
    data: EmailChangeConfirm,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
    redis: Redis = Depends(get_redis),
    mongo_db: AsyncIOMotorDatabase = Depends(get_mongo_db),
):
    await enforce_rate_limit(
        redis,
        scope="email-change-confirm",
        identifier=str(user.id),
        limit=10,
        window_seconds=OTP_REQUEST_WINDOW,
    )
    old_email = user.email
    new_email = await contact_details_service.confirm_email_change(redis, db, user, data.code)
    await db.refresh(user)
    # Keyed digests of both addresses, so the log can show which change this was without being a
    # list of addresses.
    await audit.record(
        mongo_db,
        AuditEvent.EMAIL_CHANGED,
        user_id=user.id,
        details={
            "old_email_hmac": audit.email_digest(old_email),
            "email_hmac": audit.email_digest(new_email),
        },
    )
    return SuccessResponse(data=user)


PHONE_CHANGE_PER_USER = 5
PHONE_CHANGE_WINDOW = 3600


@router.put("/phone", response_model=SuccessResponse[UserResponse])
async def put_phone(
    data: PhoneChangeRequest,
    request: Request,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
    redis: Redis = Depends(get_redis),
    mongo_db: AsyncIOMotorDatabase = Depends(get_mongo_db),
):
    """Set, change or (with `null`) remove the phone number. Not verified, as at registration."""
    await _reauthenticate(request, redis, mongo_db, user, data.password, "phone_change")

    if data.phone_number is not None:
        # Every attempt counts and a success does not reset it (no `reset_rate_limit`): a 409
        # PHONE_TAKEN is a yes/no answer about whether a number is registered, so the budget has
        # to hold however the guesses end. Residual leak, accepted: within this budget an
        # authenticated, re-authenticated user can still learn whether a number is taken, because
        # the uniqueness constraint has to be reported to the person who tripped it.
        await enforce_rate_limit(
            redis,
            scope="phone-change",
            identifier=str(user.id),
            limit=PHONE_CHANGE_PER_USER,
            window_seconds=PHONE_CHANGE_WINDOW,
            message="Too many phone number changes. Please try again later.",
        )

    changed = await contact_details_service.set_phone(db, user, data.phone_number)
    if changed:
        await audit.record(
            mongo_db,
            AuditEvent.PHONE_CHANGED,
            user_id=user.id,
            details={"action": "removed" if data.phone_number is None else "set"},
        )
    return SuccessResponse(data=user)


# ------------------------------------------------------------------------------- data export

EXPORT_PER_USER = 3
EXPORT_WINDOW = 3600


@router.post("/export", response_model=SuccessResponse[dict])
async def export_my_data(
    data: ExportRequest,
    request: Request,
    response: Response,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
    redis: Redis = Depends(get_redis),
    mongo_db: AsyncIOMotorDatabase = Depends(get_mongo_db),
):
    """The account's data as JSON: profile, settings, contacts, folders, blocks, devices, chat
    memberships and sign-in history. Messages are not in it: the client reads and decrypts its own
    history locally (see `export_service`).
    """
    await _reauthenticate(request, redis, mongo_db, user, data.password, "export")
    await enforce_rate_limit(
        redis,
        scope="data-export",
        identifier=str(user.id),
        limit=EXPORT_PER_USER,
        window_seconds=EXPORT_WINDOW,
        message="You can download your data three times an hour. Please try again later.",
    )

    appearance = None
    if user.chat_appearance:
        appearance = _appearance_of(user).model_dump(mode="json")
    document = await export_service.build_export(db, mongo_db, user, appearance)

    await audit.record(mongo_db, AuditEvent.DATA_EXPORTED, user_id=user.id)
    response.headers["Cache-Control"] = "no-store"
    return SuccessResponse(data=document)


APPEARANCE_PER_USER = 60
APPEARANCE_WINDOW = 60


def _appearance_of(user: User) -> AppearanceResponse:
    if not user.chat_appearance:
        return AppearanceResponse()
    try:
        return AppearanceResponse.model_validate(user.chat_appearance)
    except ValueError:
        # A stored document that no longer satisfies the schema must not break the client.
        return AppearanceResponse()


@router.get("/me/appearance", response_model=SuccessResponse[AppearanceResponse])
async def get_appearance(user: User = Depends(get_current_user)):
    return SuccessResponse(data=_appearance_of(user))


@router.put("/me/appearance", response_model=SuccessResponse[AppearanceResponse])
async def put_appearance(
    data_in: Appearance,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
    redis: Redis = Depends(get_redis),
):
    await enforce_rate_limit(
        redis,
        scope="appearance",
        identifier=str(user.id),
        limit=APPEARANCE_PER_USER,
        window_seconds=APPEARANCE_WINDOW,
    )
    # The uploaded image is server state: a client can tune it but never choose which object, or
    # which version, it points at.
    stored_version = _appearance_of(user).background_image_version
    doc = data_in.model_dump(mode="json")
    doc["background_image_version"] = stored_version
    if data_in.background.kind == "image":
        if stored_version is None:
            raise AppException(
                422, "NO_BACKGROUND_IMAGE", "Upload a background image before selecting it."
            )
        doc["background"]["image"]["version"] = stored_version
    user.chat_appearance = doc
    await db.commit()
    await db.refresh(user)
    return SuccessResponse(data=_appearance_of(user))


@router.delete("/me/appearance", response_model=SuccessResponse[AppearanceResponse])
async def reset_appearance(
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    had_image = _appearance_of(user).background_image_version is not None
    user.chat_appearance = None
    await db.commit()
    await db.refresh(user)
    if had_image:
        await minio_manager.delete_key(_background_key(user.id), settings.MINIO_MESSAGE_BUCKET)
    return SuccessResponse(data=AppearanceResponse())


# One image per user, in the private message bucket under a reserved prefix. It is only ever
# served by the endpoints below, keyed by the authenticated user, never by a URL.
BACKGROUND_WRITES_PER_USER = 10
BACKGROUND_WINDOW = 60
BACKGROUND_UPLOAD_CHUNK = 1024 * 1024


def _background_key(user_id) -> str:
    return f"chat-backgrounds/{user_id}"


async def _read_background(file: UploadFile) -> bytes:
    chunks: list[bytes] = []
    total = 0
    while chunk := await file.read(BACKGROUND_UPLOAD_CHUNK):
        total += len(chunk)
        if total > background_image.MAX_BACKGROUND_BYTES:
            raise AppException(
                413, "FILE_SIZE_TOO_LARGE", "Background image must be 5 MB or smaller."
            )
        chunks.append(chunk)
    return b"".join(chunks)


async def _limit_background_writes(redis: Redis, user: User) -> None:
    await enforce_rate_limit(
        redis,
        scope="appearance-image",
        identifier=str(user.id),
        limit=BACKGROUND_WRITES_PER_USER,
        window_seconds=BACKGROUND_WINDOW,
    )


@router.put(
    "/me/appearance/background-image", response_model=SuccessResponse[AppearanceResponse]
)
async def upload_background_image(
    file: UploadFile = File(...),
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
    redis: Redis = Depends(get_redis),
):
    await _limit_background_writes(redis, user)
    data = await _read_background(file)
    try:
        # Validated first, so oversized dimensions are refused before anything could decode them.
        background_image.inspect(data)
        data = await anyio.to_thread.run_sync(
            strip_metadata, data, background_image.MAX_BACKGROUND_BYTES
        )
        # Again on what is actually stored: the version is a hash of those bytes, and a rotation
        # swaps the dimensions.
        content_type, version = background_image.inspect(data)
    except ImageTooLargeError:
        raise AppException(413, "FILE_SIZE_TOO_LARGE", "That image is too large.") from None
    except (background_image.InvalidImage, ImageMetadataError) as exc:
        raise AppException(415, "UNSUPPORTED_IMAGE", str(exc))

    await minio_manager.put_object_at(
        _background_key(user.id),
        data,
        content_type,
        settings.MINIO_MESSAGE_BUCKET,
        owner_id=str(user.id),
    )

    doc = _appearance_of(user).model_dump(mode="json")
    doc["background_image_version"] = version
    if doc["background"]["kind"] == "image":
        doc["background"]["image"]["version"] = version
    user.chat_appearance = doc
    await db.commit()
    await db.refresh(user)
    return SuccessResponse(data=_appearance_of(user))


@router.get("/me/appearance/background-image")
async def get_background_image(request: Request, user: User = Depends(get_current_user)):
    version = _appearance_of(user).background_image_version
    if version is None:
        raise AppException(404, "NO_BACKGROUND_IMAGE", "No background image uploaded.")

    headers = {
        "ETag": f'"{version}"',
        "Cache-Control": "private, max-age=3600",
        "X-Content-Type-Options": "nosniff",
        "Vary": "Cookie",
    }
    if request.headers.get("if-none-match", "").strip() in (f'"{version}"', f'W/"{version}"'):
        return Response(status_code=304, headers=headers)

    try:
        body, content_type, _ = await minio_manager.stream_object(
            _background_key(user.id), settings.MINIO_MESSAGE_BUCKET
        )
    except Exception:
        raise AppException(404, "NO_BACKGROUND_IMAGE", "No background image uploaded.")
    return Response(content=body, media_type=content_type, headers=headers)


@router.delete(
    "/me/appearance/background-image", response_model=SuccessResponse[AppearanceResponse]
)
async def delete_background_image(
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
    redis: Redis = Depends(get_redis),
):
    await _limit_background_writes(redis, user)
    await minio_manager.delete_key(_background_key(user.id), settings.MINIO_MESSAGE_BUCKET)

    doc = _appearance_of(user).model_dump(mode="json")
    doc["background_image_version"] = None
    if doc["background"]["kind"] == "image":
        doc["background"] = {"kind": "default", "color": None, "gradient": None, "image": None}
    user.chat_appearance = doc
    await db.commit()
    await db.refresh(user)
    return SuccessResponse(data=_appearance_of(user))


@router.patch("/me", response_model=SuccessResponse[UserResponse])
async def change_me(
    data_in: ProfileRequestSchema,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    update_data = data_in.model_dump(exclude_unset=True)
    if not update_data:
        return SuccessResponse(data=user)

    if "username" in update_data:
        new_username = update_data["username"]
        # A null username would clear a NOT NULL column. Omitting the key is how you leave it
        # alone; sending null is a mistake, not an instruction.
        if new_username is None:
            raise AppException(
                400,
                "INVALID_USERNAME",
                "Username cannot be cleared; omit the field instead.",
            )

        if await is_username_taken(db, new_username, user.id):
            raise AppException(400, "USERNAME_TAKEN", "Username is already taken.")

    if update_data.get("full_name", "") is None:
        raise AppException(
            400,
            "INVALID_NAME",
            "Display name cannot be cleared; omit the field instead.",
        )

    old_avatar_url = user.avatar_url if "avatar_url" in update_data else None

    # The schema only anchors the url to the avatar bucket, which is public: every avatar url is
    # known to everyone who has seen it. Without this check, setting a victim's url and then
    # switching away from it made the reap below delete the victim's avatar. Re-sending the avatar
    # you already have is not a claim on anything new, so it is let through unchecked.
    new_avatar_url = update_data.get("avatar_url")
    if new_avatar_url is not None and new_avatar_url != user.avatar_url:
        await avatar_ownership.require_owned_avatar(new_avatar_url, user.id)

    for key, value in update_data.items():
        setattr(user, key, value)

    await db.commit()
    await db.refresh(user)

    # Only reap the old object once the replacement has actually landed — deleting it first and
    # having the commit fail would leave the profile pointing at an already-deleted avatar.
    #
    # Re-check against the database immediately before deleting: a concurrent PATCH could have
    # swapped the avatar back to old_avatar_url between our commit above and this point (e.g. A
    # changes X->Y while B concurrently changes Y->X). Comparing against the in-memory `user`
    # object here would still be comparing against the stale value captured before commit, so we
    # issue a fresh column-level SELECT rather than trusting the ORM identity map.
    if old_avatar_url is not None and old_avatar_url != user.avatar_url:
        current_avatar_url = await db.scalar(select(User.avatar_url).where(User.id == user.id))
        if current_avatar_url != old_avatar_url and await _may_reap_avatar(
            db, old_avatar_url, user
        ):
            await minio_manager.delete_file(old_avatar_url, settings.MINIO_AVATAR_BUCKET)

    return SuccessResponse(data=user)


async def _may_reap_avatar(db: AsyncSession, url: str, user: User) -> bool:
    """Only an object the caller uploaded, and that nothing else still displays, is deleted.

    Ownership is the real gate: a profile row set before ownership checks existed may still point
    at someone else's object, and switching away from it must not delete it. The reference check
    covers the caller's own upload reused elsewhere — e.g. as the avatar of a group they created.
    Anything skipped here is left to the avatar garbage collector, which reaps unreferenced keys.
    """
    if not await avatar_ownership.is_owned_avatar(url, user.id):
        return False

    still_used_by_user = await db.scalar(
        select(User.id).where(User.avatar_url == url, User.id != user.id).limit(1)
    )
    still_used_by_chat = await db.scalar(select(Chat.id).where(Chat.avatar_url == url).limit(1))
    return still_used_by_user is None and still_used_by_chat is None


# Same budget and the same counter as change-password: both re-check the password of an
# already-authenticated session, so a stolen cookie must not become an unlimited password-guessing
# oracle, and alternating between the two endpoints must not double the guesses.
DELETE_ACCOUNT_WINDOW = CHANGE_PASSWORD_WINDOW
DELETE_ACCOUNT_PER_ACCOUNT = CHANGE_PASSWORD_PER_ACCOUNT


@router.delete("", response_model=SuccessResponse[dict])
@router.delete("/", response_model=SuccessResponse[dict], include_in_schema=False)
async def delete_me(
    data: AccountDeleteRequest,
    request: Request,
    response: Response,
    user: User = Depends(get_current_unverified_user),
    db: AsyncSession = Depends(get_db),
    redis: Redis = Depends(get_redis),
    publisher: EventPublisher = Depends(get_event_publisher),
    events_redis: Redis = Depends(get_events_redis),
    mongo_db: AsyncIOMotorDatabase = Depends(get_mongo_db),
):
    """Delete the calling account. Irreversible.

    Open to unverified accounts too: erasing your data must not require confirming an address first.

    With `delete_messages=true` every message the account sent is deleted too, in every chat,
    together with its attachments, by a background job; the response does not wait for it, and the
    other members are told per chat with a `messages_purged` event. Without it the messages stay and
    are shown as written by "Deleted user".

    The account becomes a tombstone rather than disappearing: personal data is erased and the
    account can never sign in again, but its public keys, key distributions and messages stay so
    everyone else can still open and verify what it wrote. See
    `account_deletion_service` for exactly what is erased, kept and re-keyed.

    Once Postgres has committed, the deletion has happened: every later step is independent and
    best-effort, and the response is a success whatever they do.
    """
    await enforce_rate_limit(
        redis,
        scope=REAUTH_SCOPE,
        identifier=str(user.id),
        limit=DELETE_ACCOUNT_PER_ACCOUNT,
        window_seconds=DELETE_ACCOUNT_WINDOW,
        message="Too many failed attempts. Please wait and try again.",
    )

    if not await verify_password_async(data.password, user.hashed_password):
        await audit.record(
            mongo_db,
            AuditEvent.PASSWORD_REAUTH_FAILED,
            user_id=user.id,
            client_ip=client_identifier(request),
            details={"action": "delete_account"},
        )
        raise AppException(401, "INVALID_PASSWORD", "Invalid password.")

    await reset_rate_limit(
        redis,
        scope=REAUTH_SCOPE,
        identifier=str(user.id),
        window_seconds=DELETE_ACCOUNT_WINDOW,
    )

    user_id = user.id

    # The deletion job is written before the account is touched, so what the owner chose about
    # their messages survives a crash between the commit and the response. When they asked for the
    # messages to go, failing to record that is a reason not to delete: the alternative is an
    # account that is gone with every message still in place.
    try:
        await deletion_job_service.register(
            mongo_db, user_id, delete_messages=data.delete_messages
        )
    except Exception as exc:
        if data.delete_messages:
            logger.error(f"deletion job could not be recorded: {type(exc).__name__}")
            raise AppException(
                503,
                "TEMPORARILY_UNAVAILABLE",
                "Your messages could not be queued for deletion. Nothing was deleted; try again.",
            ) from None
        logger.warning(f"deletion job could not be recorded: {type(exc).__name__}")

    try:
        outcome = await account_deletion_service.delete_account(db, user_id, mongo_db)
    except Exception as exc:
        # Nothing was deleted, so nothing may act on it later. (A concurrent request that lost the
        # race finds the account already deleted, and that deletion's job must stay.)
        if not (isinstance(exc, AppException) and exc.error_code == "ACCOUNT_ALREADY_DELETED"):
            await account_deletion_service.safely(
                "job discard", deletion_job_service.discard(mongo_db, user_id)
            )
        raise

    # Cookies are cleared no matter what follows.
    delete_token_cookies(response)

    safely = account_deletion_service.safely

    # No client address and no name: the record must not carry what the deletion just erased.
    await safely(
        "audit",
        audit.record(
            mongo_db,
            AuditEvent.ACCOUNT_DELETED,
            user_id=user_id,
            details={
                "chats_left": sum(e.kind == "left" for e in outcome.effects),
                "chats_deleted": len(outcome.deleted_chat_ids),
                "private_chats_frozen": sum(e.kind == "peer_deleted" for e in outcome.effects),
                "ownership_transfers": sum(e.new_owner_id is not None for e in outcome.effects),
                "messages_requested_deleted": data.delete_messages,
            },
        ),
    )
    for effect in outcome.effects:
        if effect.new_owner_id is not None:
            await safely(
                "audit ownership",
                audit.record(
                    mongo_db,
                    AuditEvent.OWNERSHIP_TRANSFERRED,
                    user_id=user_id,
                    chat_id=effect.chat_id,
                    details={
                        "new_owner_id": str(effect.new_owner_id),
                        "reason": "account_deleted",
                    },
                ),
            )

    await safely("force_logout", redis.setex(f"force_logout:{user_id}", 604800, revocation_cutoff()))
    await safely("session_revoked", redis_service.publish_session_revoked(publisher, user_id, "all"))
    await safely("notify", account_deletion_service.notify_chats(publisher, outcome))
    # The deleted user's own queue (and its gap marker) goes with the account. Entries about them
    # in other members' streams cannot be selectively removed and expire with those streams.
    async def purge_event_stream() -> None:
        await events_redis.delete(stream_key(user_id), gap_key(user_id))

    await safely("event stream", purge_event_stream())
    # Presence is a record of when someone was last connected; it goes with the account.
    await safely("presence", redis.delete(f"status:{user_id}", f"presence:{user_id}"))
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
        account_deletion_service.purge_outside_postgres(
            mongo_db, minio_manager, settings, outcome
        ),
    )

    # The rest runs in a worker: deleting every message an account ever sent can take long, must
    # survive a restart, and is retried by the recurring task if this hand-off is lost.
    async def hand_off() -> None:
        process_deletion_jobs_task.delay(str(user_id))

    await safely("hand off", hand_off())

    return SuccessResponse(data={"message": "Account deleted."})


@router.get("/is-username-available/{username}", response_model=SuccessResponse[bool])
async def is_username_available(
    current_user: User = Depends(get_current_user),
    username: str = Path(..., description="Username"),
    db: AsyncSession = Depends(get_db),
):
    res = await is_username_taken(db, username, current_user.id)
    return SuccessResponse(data=not res)
