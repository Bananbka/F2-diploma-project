"""Retention for chat data nobody needs any more.

Follows the pattern in app/domains/files/tasks.py: a sync @shared_task wrapping asyncio.run with its
own engine, since Celery workers do not share the app's event loop.
"""
import asyncio
from datetime import datetime, timedelta, timezone

from celery import shared_task
from loguru import logger
from sqlalchemy import delete
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine
from sqlalchemy.pool import NullPool

from app.core.config import settings
# Imported for their side effect on the SQLAlchemy registry (relationships are declared by name and
# a worker never goes through app.main).
from app.domains.chats.models import Chat, ChatInviteLink  # noqa: F401
from app.domains.users.models import User  # noqa: F401


async def _purge_expired_invite_links() -> int:
    """Delete invite links that expired more than `INVITE_LINK_RETENTION_DAYS` ago.

    An expired link cannot be used any more. It is kept for a grace period only so the creator can
    still see that it existed, and then it is just a stored token and a creator id.
    """
    engine = create_async_engine(settings.DATABASE_URL, poolclass=NullPool, hide_parameters=True)
    cutoff = datetime.now(timezone.utc) - timedelta(days=settings.INVITE_LINK_RETENTION_DAYS)
    try:
        async with async_sessionmaker(bind=engine, expire_on_commit=False)() as db:
            result = await db.execute(
                delete(ChatInviteLink).where(
                    ChatInviteLink.expires_at.is_not(None), ChatInviteLink.expires_at < cutoff
                )
            )
            await db.commit()
            return result.rowcount or 0
    finally:
        await engine.dispose()


@shared_task
def purge_expired_invite_links_task() -> int:
    count = asyncio.run(_purge_expired_invite_links())
    logger.info(f"INVITE LINK RETENTION: deleted {count} expired links")
    return count
