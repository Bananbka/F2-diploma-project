import asyncio
import enum
import uuid
from datetime import datetime, timedelta, timezone

from smtplib import SMTPException

import aiosmtplib
import redis.asyncio as aioredis
from celery import shared_task
from fastapi_mail.errors import ConnectionErrors
from fastapi_mail import ConnectionConfig, FastMail, MessageSchema, MessageType
from loguru import logger
from motor.motor_asyncio import AsyncIOMotorClient
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine
from sqlalchemy.pool import NullPool

from app.core import audit
from app.core.config import settings
# Imported for their side effect on the SQLAlchemy registry: relationships name their targets as
# strings, and a Celery worker never goes through app.main.
from app.domains.chats.models import Chat  # noqa: F401
from app.domains.crypto.models import UserDevice  # noqa: F401
from app.domains.stickers.models import StickerPack  # noqa: F401
from app.domains.users.models import User  # noqa: F401
from app.domains.users.services import deletion_job_service, unverified_cleanup_service
from app.domains.users.services.auth_service import OTP_TTL_SECONDS
from app.domains.users.services.mail_payload import (
    InvalidMailPayload,
    describe_error,
    mask_email,
    open_mail,
    seal_mail,
)
from app.infrastructure.minio import minio_manager
from app.infrastructure.services.event_publisher import RedisEventPublisher

conf = ConnectionConfig(
    MAIL_USERNAME=settings.SMTP_USER,
    MAIL_PASSWORD=settings.SMTP_PASSWORD,
    MAIL_FROM=settings.SMTP_USER,
    MAIL_PORT=settings.SMTP_PORT,
    MAIL_SERVER=settings.SMTP_HOST,
    MAIL_FROM_NAME=settings.EMAILS_FROM_NAME,
    MAIL_STARTTLS=True,
    MAIL_SSL_TLS=False,
    USE_CREDENTIALS=True,
    VALIDATE_CERTS=True,
)


async def send_password_reset_email(email_to: str, otp: str):
    html_content = f"""
    <div style="font-family: Arial, sans-serif; padding: 20px;">
        <h2>Відновлення пароля - Mess&Gags</h2>
        <p>Ваш код підтвердження:</p>
        <h1 style="color: #4CAF50; letter-spacing: 5px;">{otp}</h1>
        <p style="color: red; font-size: 12px;">
            Увага: відновлення пароля скине ваші старі E2E ключі.
        </p>
    </div>
    """

    message = MessageSchema(
        subject="Відновлення пароля",
        recipients=[email_to],
        body=html_content,
        subtype=MessageType.html,
    )

    fm = FastMail(conf)
    await fm.send_message(message)


async def send_email_verification_email(email_to: str, otp: str):
    html_content = f"""
    <div style="font-family: Arial, sans-serif; padding: 20px;">
        <h2>Підтвердження пошти - Mess&Gags</h2>
        <p>Ваш код підтвердження:</p>
        <h1 style="color: #4CAF50; letter-spacing: 5px;">{otp}</h1>
        <p style="color: red; font-size: 12px;">
            Увага: ляляля.
        </p>
    </div>
    """

    message = MessageSchema(
        subject="Підтвердження пошти",
        recipients=[email_to],
        body=html_content,
        subtype=MessageType.html,
    )

    fm = FastMail(conf)
    await fm.send_message(message)


async def send_email_change_email(email_to: str, otp: str):
    html_content = f"""
    <div style="font-family: Arial, sans-serif; padding: 20px;">
        <h2>Confirm your new email address - Mess&amp;Gags</h2>
        <p>Your confirmation code:</p>
        <h1 style="color: #4CAF50; letter-spacing: 5px;">{otp}</h1>
        <p style="font-size: 12px;">
            The code is valid for 10 minutes. If you did not ask to use this address for a
            Mess&amp;Gags account, ignore this message and nothing will change.
        </p>
    </div>
    """

    message = MessageSchema(
        subject="Confirm your new email address",
        recipients=[email_to],
        body=html_content,
        subtype=MessageType.html,
    )

    fm = FastMail(conf)
    await fm.send_message(message)


class EmailTasks(enum.Enum):
    PASSWORD_RESET = "password_reset"
    EMAIL_VERIFICATION = "email_verification"
    EMAIL_CHANGE = "email_change"


def _smtp_code(error: BaseException) -> int | None:
    """The SMTP reply code carried by an error, if any (looking through wrapped causes)."""
    seen = set()
    while error is not None and id(error) not in seen:
        seen.add(id(error))
        code = getattr(error, "code", None)
        if isinstance(code, int):
            return code
        code = getattr(error, "smtp_code", None)
        if isinstance(code, int):
            return code
        error = error.__cause__ or error.__context__
    return None


def _is_transient_mail_error(error: BaseException) -> bool:
    """Connection-level failures and SMTP 4xx replies are worth retrying; 5xx never are."""
    code = _smtp_code(error)
    if code is not None:
        return 400 <= code < 500
    return True


# Transient delivery failures are retried with exponential backoff, then the task fails loudly.
# Without this a single SMTP hiccup silently dropped a verification or reset code. `expires` is the
# code's own lifetime: mail still queued after that would carry a code that no longer works.
@shared_task(
    autoretry_for=(SMTPException, OSError),
    max_retries=3,
    retry_backoff=True,
    expires=OTP_TTL_SECONDS,
)
def send_email(type_: str, payload: str, **legacy: object) -> bool:
    """Send one code email. `payload` is the sealed recipient and code (see `mail_payload`).

    `legacy` catches a job queued in the earlier `(type_, email_to, otp=...)` shape. Without it
    the call raises `TypeError`, and Celery logs a failed task together with its plaintext
    arguments. Such a job is dropped: the user can request a new code.
    """
    if legacy:
        logger.warning("Discarding an email task queued in the old format")
        return False

    try:
        email_to, otp = open_mail(payload)
    except InvalidMailPayload:
        logger.error(f"Discarding {type_} email task with an unreadable payload")
        return False

    # Only ever the masked address in a log line, and never the code.
    recipient = mask_email(email_to)

    if not settings.SMTP_USER or not settings.SMTP_PASSWORD:
        logger.warning(f"SMTP is not configured! Simulated {type_} email to {recipient}")
        return False

    try:
        match type_:
            case EmailTasks.PASSWORD_RESET.value:
                func = send_password_reset_email
            case EmailTasks.EMAIL_VERIFICATION.value:
                func = send_email_verification_email
            case EmailTasks.EMAIL_CHANGE.value:
                func = send_email_change_email
            case _:
                raise ValueError("Unknown email type")

        asyncio.run(func(email_to, otp))
        logger.info(f"Successfully sent {type_} HTML-email to {recipient}")
        return True
    except (aiosmtplib.SMTPException, ConnectionErrors, SMTPException, OSError) as e:
        # Only transient failures are retried. A permanent rejection (5xx such as 550 or 535 bad
        # credentials) will fail identically every time, so it is logged and not retried.
        description = describe_error(e)
        if _is_transient_mail_error(e):
            logger.warning(f"Transient failure sending to {recipient}, will retry: {description}")
            # Re-raised as a fresh smtplib.SMTPException for the autoretry policy (fastapi-mail and
            # aiosmtplib have their own hierarchies). Celery logs what is raised, so it carries the
            # masked text and no chain: the original message can quote the address.
            raise SMTPException(description) from None
        logger.error(f"Failed to send email to {recipient}: {description}")
        return False
    except Exception as e:
        logger.error(f"Failed to send email to {recipient}: {describe_error(e)}")
        return False


def enqueue_email(type_: EmailTasks, email_to: str, otp: str) -> None:
    """Queue a code email without putting the address or the code in the broker as plain text."""
    send_email.delay(type_.value, seal_mail(email_to, otp))


async def _prune_security_audit() -> int:
    """Drop audit records past their retention window.

    The log is personal data — who signed in, from where, who they were in a chat with — so it
    cannot simply accumulate. A year is long enough to investigate something noticed late and
    short enough that the log does not become a permanent social graph of its own.
    """
    client = AsyncIOMotorClient(settings.MONGO_URL, uuidRepresentation="standard")

    try:
        cutoff = datetime.now(timezone.utc) - timedelta(days=audit.RETENTION_DAYS)

        result = await client[settings.MONGO_DB_NAME][audit.COLLECTION].delete_many(
            {"created_at": {"$lt": cutoff}}
        )
        return result.deleted_count
    finally:
        client.close()


@shared_task
def prune_security_audit_task():
    count = asyncio.run(_prune_security_audit())
    logger.info(f"AUDIT RETENTION: pruned {count} records")
    return count


async def _purge_unverified_accounts() -> unverified_cleanup_service.PurgeResult:
    engine = create_async_engine(settings.DATABASE_URL, poolclass=NullPool, hide_parameters=True)
    mongo = AsyncIOMotorClient(settings.MONGO_URL, uuidRepresentation="standard")
    events = aioredis.from_url(settings.EVENTS_REDIS_URL, decode_responses=True)

    try:
        return await unverified_cleanup_service.purge_unverified_accounts(
            async_sessionmaker(bind=engine, expire_on_commit=False),
            mongo[settings.MONGO_DB_NAME],
            minio_manager,
            RedisEventPublisher(events),
            settings,
        )
    finally:
        await events.aclose()
        mongo.close()
        await engine.dispose()


@shared_task
def purge_unverified_accounts_task() -> None:
    result = asyncio.run(_purge_unverified_accounts())
    logger.info(
        f"UNVERIFIED ACCOUNTS: deleted {result.deleted}, tombstoned {result.tombstoned}, "
        f"skipped {result.skipped}, failed {result.failed}"
    )


async def _process_deletion_jobs(only: uuid.UUID | None) -> deletion_job_service.JobRunResult:
    engine = create_async_engine(settings.DATABASE_URL, poolclass=NullPool, hide_parameters=True)
    mongo = AsyncIOMotorClient(settings.MONGO_URL, uuidRepresentation="standard")
    events = aioredis.from_url(settings.EVENTS_REDIS_URL, decode_responses=True)

    try:
        return await deletion_job_service.run_pending(
            async_sessionmaker(bind=engine, expire_on_commit=False),
            mongo[settings.MONGO_DB_NAME],
            minio_manager,
            RedisEventPublisher(events),
            settings,
            only=only,
        )
    finally:
        await events.aclose()
        mongo.close()
        await engine.dispose()


# Acknowledged only after it has run, so a worker that dies half-way (deleting thousands of
# messages takes a while) hands the job to another one instead of losing it. The job itself is
# kept in MongoDB until every step succeeded, and the beat schedule re-runs whatever remains.
@shared_task(
    autoretry_for=(Exception,),
    max_retries=5,
    retry_backoff=True,
    acks_late=True,
)
def process_deletion_jobs_task(user_id: str | None = None) -> None:
    """Finish what account deletion left to do outside Postgres.

    With `user_id` it handles that account's job right away (the hand-off from the deletion
    request); without, every outstanding job (the recurring sweep). Logged by counts only, never by
    content or names.
    """
    only = uuid.UUID(user_id) if user_id else None
    result = asyncio.run(_process_deletion_jobs(only))
    logger.info(
        f"DELETION JOBS: finished {result.finished}, pending {result.pending}, "
        f"discarded {result.discarded}"
    )
    if only is not None and result.pending:
        # Raised so the retry policy above backs off and tries again; the sweep is the last resort.
        raise RuntimeError("deletion job incomplete")
