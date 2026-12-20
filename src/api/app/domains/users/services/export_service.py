"""The account half of "download my data" (GDPR art. 15 and 20).

Everything the server holds about the account that the client cannot already read for itself. It is
deliberately *not* the messages: they are end-to-end encrypted, so the client reads its own history
through the ordinary message endpoints and decrypts it locally; a server-side export of them would
be ciphertext the user cannot use, or would need the server to hold a key it must never have.

What is left out on purpose: password hashes, key material of any kind (public keys included, they
are not personal data about the owner that the client lacks), tokens, OTPs, other people's profile
data beyond the username of someone the user saved as a contact or blocked, and the audit records of
anyone else.
"""

import uuid
from datetime import datetime, timedelta, timezone

from motor.motor_asyncio import AsyncIOMotorDatabase
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core import audit
from app.core.audit import AuditEvent
from app.domains.chats.models import Chat, ChatFolder, ChatParticipant, Contact, FolderItem
from app.domains.crypto.models import UserDevice
from app.domains.users.models import User, UserBlock
from app.domains.users.services import privacy_service

FORMAT_VERSION = 1

# What an account holder would call their sign-in history. Other audit events (membership changes,
# key lifecycle) are about chats and other people as much as about the account.
SIGN_IN_EVENTS = (
    AuditEvent.LOGIN_SUCCEEDED,
    AuditEvent.LOGIN_FAILED,
    AuditEvent.LOGOUT,
    AuditEvent.PASSWORD_CHANGED,
    AuditEvent.PASSWORD_RESET,
    AuditEvent.EMAIL_VERIFIED,
    AuditEvent.EMAIL_CHANGED,
    AuditEvent.PHONE_CHANGED,
)
SIGN_IN_HISTORY_DAYS = 365
SIGN_IN_HISTORY_MAX = 5000


def _iso(value: datetime | None) -> str | None:
    if value is None:
        return None
    if value.tzinfo is None:
        value = value.replace(tzinfo=timezone.utc)
    return value.astimezone(timezone.utc).isoformat()


async def build_export(
    db: AsyncSession, mongo_db: AsyncIOMotorDatabase | None, user: User, appearance: dict | None
) -> dict:
    user_id = user.id

    contacts = (
        await db.execute(
            select(Contact.contact_id, User.username, Contact.alias_name)
            .join(User, User.id == Contact.contact_id)
            .where(Contact.owner_id == user_id)
            .order_by(Contact.created_at)
        )
    ).all()

    folders = (
        await db.execute(
            select(ChatFolder).where(ChatFolder.user_id == user_id).order_by(ChatFolder.created_at)
        )
    ).scalars().all()
    folder_chats: dict[uuid.UUID, list[str]] = {}
    if folders:
        for folder_id, chat_id in (
            await db.execute(
                select(FolderItem.folder_id, FolderItem.chat_id).where(
                    FolderItem.folder_id.in_([f.id for f in folders])
                )
            )
        ).all():
            folder_chats.setdefault(folder_id, []).append(str(chat_id))

    blocked = (
        await db.execute(
            select(User.id, User.username)
            .join(UserBlock, UserBlock.blocked_id == User.id)
            .where(UserBlock.blocker_id == user_id)
            .order_by(UserBlock.created_at)
        )
    ).all()

    devices = (
        await db.execute(
            select(UserDevice).where(UserDevice.user_id == user_id).order_by(UserDevice.created_at)
        )
    ).scalars().all()

    memberships = (
        await db.execute(
            select(
                ChatParticipant.chat_id,
                Chat.chat_type,
                Chat.title,
                ChatParticipant.role,
                ChatParticipant.joined_at,
            )
            .join(Chat, Chat.id == ChatParticipant.chat_id)
            .where(ChatParticipant.user_id == user_id)
            .order_by(ChatParticipant.joined_at)
        )
    ).all()

    return {
        "exported_at": _iso(datetime.now(timezone.utc)),
        "format_version": FORMAT_VERSION,
        "account": {
            "id": str(user.id),
            "full_name": user.full_name,
            "username": user.username,
            "email": user.email,
            "phone_number": user.phone_number,
            "bio": user.bio,
            "avatar_url": user.avatar_url,
            "created_at": _iso(user.created_at),
            "terms_version": user.terms_version,
            "terms_accepted_at": _iso(user.terms_accepted_at),
            "age_confirmed_at": _iso(user.age_confirmed_at),
        },
        "privacy_settings": privacy_service.effective_settings(user.privacy_settings),
        "appearance": appearance,
        "contacts": [
            {"user_id": str(c.contact_id), "username": c.username, "alias": c.alias_name}
            for c in contacts
        ],
        "folders": [
            {
                "name": f.title,
                "icon": f.icon,
                "chat_ids": sorted(folder_chats.get(f.id, [])),
            }
            for f in folders
        ],
        "blocked": [{"id": str(b.id), "username": b.username} for b in blocked],
        "devices": [
            {
                "device_id": str(d.id),
                "display_name": d.display_name,
                "is_active": d.is_active,
                "created_at": _iso(d.created_at),
                "last_seen_at": _iso(d.last_seen_at),
                "revoked_at": _iso(d.revoked_at),
            }
            for d in devices
        ],
        "memberships": [
            {
                "chat_id": str(m.chat_id),
                "type": m.chat_type.value,
                "title": m.title,
                "role": m.role.value,
                "joined_at": _iso(m.joined_at),
            }
            for m in memberships
        ],
        "sign_in_history": await _sign_in_history(mongo_db, user_id),
    }


async def _sign_in_history(
    mongo_db: AsyncIOMotorDatabase | None, user_id: uuid.UUID
) -> list[dict]:
    if mongo_db is None:
        return []
    since = datetime.now(timezone.utc) - timedelta(days=SIGN_IN_HISTORY_DAYS)
    cursor = (
        mongo_db[audit.COLLECTION]
        .find(
            {
                "user_id": user_id,
                "event": {"$in": [e.value for e in SIGN_IN_EVENTS]},
                "created_at": {"$gte": since},
            },
            {"event": 1, "client_ip": 1, "created_at": 1},
        )
        .sort("created_at", -1)
        .limit(SIGN_IN_HISTORY_MAX)
    )
    return [
        {"at": _iso(row["created_at"]), "event": row["event"], "ip": row.get("client_ip")}
        async for row in cursor
    ]
