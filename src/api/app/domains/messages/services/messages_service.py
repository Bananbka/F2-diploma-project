import hashlib
import json
import uuid
from datetime import datetime, timezone

from bson import ObjectId
from bson.errors import InvalidId
from pymongo.errors import DuplicateKeyError
from motor.motor_asyncio import AsyncIOMotorDatabase
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import settings
from app.core.exceptions import AppException
from app.domains.chats.models import Chat, ChatParticipant, ChatType, ParticipantRole
from app.domains.chats.services import chat_services
from app.domains.crypto.models import CryptoMode
from app.domains.crypto.reference.channel import verify_channel_post
from app.domains.crypto.reference.envelope import verify_envelope_signature
from app.domains.crypto.reference.primitives import b64u_decode
from app.domains.crypto.services import epoch_service, identity_service
from app.domains.messages.schemas.messages_schemas import (
    ContentFormat,
    MessageCreateRequest,
    MessageDocument,
    MessageEnvelope,
    MessageResponse,
    MessageUpdateRequest,
)
from app.domains.stickers.models import Sticker, StickerPack, StickerPackSubscription
from app.domains.users.models import User
from app.infrastructure.minio import minio_manager

# Many messengers cap simultaneous pins (Telegram allows unlimited but most others bound it); a
# small cap keeps the pinned list actually skimmable and bounds the size of the listing query.
MAX_PINNED_MESSAGES_PER_CHAT = 5

# Reactions live inline on the message document, so their number has to be bounded or the document
# itself is the thing that grows: without a cap, one member could add reactions until the document
# reached MongoDB's 16 MB limit, after which every `update_one` on it — edits, pins, read state,
# anyone else's reaction — fails for the whole chat. Two caps, because either alone leaves a hole:
# per user (so the array is at most members x MAX_REACTIONS_PER_USER entries) and distinct emoji
# per message (so the rendered row of chips, and the set a client has to draw, stays small no
# matter how many members coordinate).
MAX_REACTIONS_PER_USER = 3
MAX_DISTINCT_REACTIONS_PER_MESSAGE = 20

# Poll control messages. A real vote is well under 1 KB sealed; the cap only has to stop the
# envelope's 256 KB ceiling being used as free storage through a flag the server cannot look behind.
CONTROL_MAX_CT_CHARS = 4096
# Per (chat, poll, sender). Votes replace each other and a close is one message, so this is generous.
# The count-then-insert is not atomic; a concurrent burst can overshoot by a few, which is fine.
CONTROL_MAX_PER_POLL_PER_SENDER = 50


async def is_user_in_chat(
    db: AsyncSession,
    user_id: uuid.UUID,
    chat_id: uuid.UUID,
) -> ChatParticipant | None:
    stmt = select(ChatParticipant).where(
        ChatParticipant.user_id == user_id, ChatParticipant.chat_id == chat_id
    )
    res = await db.execute(stmt)
    return res.scalar_one_or_none()


async def is_user_in_all_chats(
    db: AsyncSession, user_id: uuid.UUID, chat_ids: list[uuid.UUID]
):
    stmt = (
        select(func.count())
        .select_from(ChatParticipant)
        .where(
            ChatParticipant.user_id == user_id, ChatParticipant.chat_id.in_(chat_ids)
        )
    )

    res = await db.execute(stmt)
    cp = res.scalar_one()

    return cp == len(chat_ids)


async def get_chat_and_participant_or_403(
    db: AsyncSession, chat_id: uuid.UUID, user_id: uuid.UUID
) -> tuple[Chat, ChatParticipant]:
    stmt = (
        select(ChatParticipant, Chat)
        .join(Chat, Chat.id == ChatParticipant.chat_id)
        .where(ChatParticipant.user_id == user_id, ChatParticipant.chat_id == chat_id)
    )
    result = await db.execute(stmt)
    row = result.first()

    if not row:
        raise AppException(403, "FORBIDDEN", "You are not a participant of this chat.")

    return row.Chat, row.ChatParticipant


async def get_chat_or_403(
    db: AsyncSession, chat_id: uuid.UUID, user_id: uuid.UUID
) -> Chat:
    chat, _ = await get_chat_and_participant_or_403(db, chat_id, user_id)
    return chat


async def ensure_peer_not_deleted(db: AsyncSession, chat: Chat, user_id: uuid.UUID) -> None:
    """Refuse writes into a private chat whose other party deleted their account.

    The history stays readable. Only new content is refused: the peer has no devices left, so
    nothing sealed for them could ever be opened.
    """
    if chat.chat_type is not ChatType.PRIVATE:
        return

    peer_deleted = await db.scalar(
        select(User.deleted_at.is_not(None))
        .join(ChatParticipant, ChatParticipant.user_id == User.id)
        .where(ChatParticipant.chat_id == chat.id, ChatParticipant.user_id != user_id)
        .limit(1)
    )
    if peer_deleted:
        raise AppException(
            409,
            "PEER_DELETED",
            "The other person deleted their account. This conversation is now read-only.",
        )


def objectify_id(id_: str) -> ObjectId:
    try:
        return ObjectId(id_)
    except InvalidId:
        raise AppException(400, "INVALID_ID", "Message id is invalid.")


async def get_message_by_id(collection, id_: ObjectId) -> dict:
    msg = await collection.find_one({"_id": id_})
    if not msg:
        raise AppException(404, "NOT_FOUND", "Message not found.")
    return msg


async def get_and_validate_message(
    db: AsyncSession, collection, msg_id: str, user_id: uuid.UUID
):
    obj_id = objectify_id(msg_id)

    msg = await get_message_by_id(collection, obj_id)

    if msg.get("sender_id") != user_id:
        raise AppException(403, "FORBIDDEN", "You are not sender of this message.")

    return msg


async def get_message_for_participant(
    db: AsyncSession, collection, msg_id: str, user_id: uuid.UUID
) -> tuple[dict, Chat]:
    """Look up a message and authorise the caller as a chat participant, not necessarily its sender.

    Reactions and pins are actions any member may take on any message in a chat they belong to,
    unlike edit/delete which `get_and_validate_message` restricts to the sender. This still goes
    through the mandatory `get_chat_or_403` chokepoint before anything in Mongo is written.
    """
    obj_id = objectify_id(msg_id)
    msg = await get_message_by_id(collection, obj_id)

    chat = await get_chat_or_403(db, msg["chat_id"], user_id)
    if msg.get("is_control"):
        raise AppException(
            409,
            "CONTROL_MESSAGE_NOT_ALLOWED",
            "Poll control messages cannot be reacted to or pinned.",
        )
    return msg, chat


async def _authorize_pin_action(db: AsyncSession, chat: Chat, user_id: uuid.UUID) -> None:
    """Gate pin/unpin on role, except in private chats.

    A private chat has exactly two participants, both stored with role MEMBER — there is no admin
    to defer to, and both sides are equal parties to the conversation, so either may pin. In groups
    and channels, pinning is a moderation action visible to everyone in a shared space, so it is
    restricted to admins and the owner, matching the convention most messengers use.
    """
    if chat.chat_type == ChatType.PRIVATE:
        return

    participant = await is_user_in_chat(db, user_id, chat.id)
    if participant is None or chat_services.role_rank(
        participant.role
    ) < chat_services.role_rank(ParticipantRole.ADMIN):
        raise AppException(
            403,
            "PIN_FORBIDDEN",
            "Only admins and the owner can pin messages in this chat.",
        )


def resolve_content_format(doc: dict, chat: Chat) -> ContentFormat:
    """Classify a stored document.

    Documents written before the envelope existed have no content_format, so it is inferred once
    here rather than recomputed inconsistently at each call site.
    """
    stored = doc.get("content_format")
    if stored:
        return ContentFormat(stored)

    if doc.get("envelope"):
        return ContentFormat.SENDER_KEYS_V1

    return (
        ContentFormat.LEGACY_RSA
        if chat.chat_type == ChatType.PRIVATE
        else ContentFormat.LEGACY_PLAINTEXT
    )


def _require_encrypted_chat(is_encrypted_chat: bool, envelope: MessageEnvelope | None) -> None:
    """Refuse any private/group write that is not a sealed envelope in an encrypted chat.

    Checked before the chat's crypto state on purpose: plaintext is refused as ENVELOPE_REQUIRED
    whether or not encryption has been enabled yet, so "this chat has no settings" can never be
    read as "this chat accepts plaintext". An envelope for a chat with no epoch cannot be verified
    against anything, so it is refused too, telling the client to enable encryption first.
    """
    if envelope is None:
        raise AppException(
            400,
            "ENVELOPE_REQUIRED",
            "Messages must be end-to-end encrypted; send an envelope rather than plaintext.",
        )
    if not is_encrypted_chat:
        raise AppException(
            409,
            "CRYPTO_NOT_ENABLED",
            "Encryption has not been enabled for this chat yet; "
            "call POST /crypto/chats/{id}/enable before sending.",
        )


async def _validate_envelope(db, chat, user_id, settings, envelope) -> None:
    """Gate the send path on the chat's current epoch.

    The server cannot read the message, but it can refuse to store one that is not keyed to the
    live epoch or that claims a chain nobody published. Both matter after a member is removed: a
    message accepted under the previous epoch would still be readable by them.
    """
    if envelope is None:
        raise AppException(
            400,
            "ENVELOPE_REQUIRED",
            "This chat is end-to-end encrypted; send an envelope rather than plaintext.",
        )

    # Strict equality, not a grace window. A window is exactly the hole that lets an in-flight
    # message from before a removal land after it.
    if envelope.epoch != settings.current_epoch:
        raise AppException(
            409,
            "EPOCH_STALE",
            "This chat has re-keyed. Fetch the current epoch, re-encrypt and retry.",
            details={
                "current_epoch": settings.current_epoch,
                "sent_epoch": envelope.epoch,
            },
        )

    distribution = await epoch_service.get_distribution(
        db, chat.id, settings.current_epoch, envelope.skid
    )
    if distribution is None:
        raise AppException(
            409,
            "SENDER_KEY_MISSING",
            "Publish a sender key for the current epoch before sending.",
            details={"current_epoch": settings.current_epoch},
        )

    if distribution.sender_user_id != user_id:
        raise AppException(
            403,
            "SENDER_KEY_NOT_YOURS",
            "That sender key belongs to another member.",
        )

    # The only integrity check available to a server that cannot read the message: prove the
    # sender is who the envelope claims. Blocks forged-attribution injection at the source.
    if not verify_envelope_signature(
        envelope=envelope.model_dump(mode="json"),
        signing_public=b64u_decode(distribution.signing_public_key),
        chat_id=chat.id,
        sender_id=user_id,
    ):
        raise AppException(
            400,
            "INVALID_MESSAGE_SIGNATURE",
            "The message signature does not verify against your published sender key.",
        )


async def _validate_channel_post(db, chat, user_id, post) -> None:
    """Gate channel posting on role, and verify the post signature.

    Channels are broadcast: only the owner and admins may post. Verifying the signature server-side
    means a stored post is always one the claimed author actually signed, which is the property
    subscribers rely on given the content itself is not confidential.
    """
    participant = await is_user_in_chat(db, user_id, chat.id)
    if participant is None or participant.role == ParticipantRole.MEMBER:
        raise AppException(
            403,
            "CHANNEL_POST_FORBIDDEN",
            "Only the channel owner and admins can post.",
        )

    if post is None:
        raise AppException(
            400,
            "CHANNEL_POST_REQUIRED",
            "Channel messages must be sent as a signed channel_post.",
        )

    identities = await identity_service.get_active_signing_keys(db, user_id)
    if not identities:
        raise AppException(
            400,
            "NO_IDENTITY_KEY",
            "Publish an identity key before posting; channel posts must be signed.",
        )

    # Any active device of this user may have signed it. Checking against one arbitrarily chosen
    # key rejected genuine posts from a user's second device.
    signed_by_this_user = any(
        verify_channel_post(
            signing_public=b64u_decode(identity.signing_public_key),
            signature=post.sig,
            chat_id=chat.id,
            sender_id=user_id,
            post_id=post.post_id,
            content=post.content,
        )
        for identity in identities
    )

    if not signed_by_this_user:
        raise AppException(
            400,
            "INVALID_POST_SIGNATURE",
            "The post signature does not verify against any of your identity keys.",
        )


async def _authorize_sticker_attachment(
    db: AsyncSession, user_id: uuid.UUID, url: str
) -> None:
    """Verify a sticker-bucket attachment url names a real sticker in a pack the sender may see.

    The server trusts that a URL pointing at the sticker bucket needs no secrecy check, but it
    must not trust that the URL names anything real: without this, any sticker-shaped URL (one
    the client simply made up, or one copied from a pack the sender cannot see) would be accepted
    on the strength of its prefix alone.
    """
    stmt = (
        select(StickerPack)
        .join(Sticker, Sticker.pack_id == StickerPack.id)
        .where(Sticker.image_url == url)
    )
    pack = (await db.execute(stmt)).scalars().first()

    if pack is None:
        raise AppException(
            400, "ATTACHMENT_UNKNOWN", "That sticker does not exist."
        )

    if pack.owner_id == user_id or pack.is_public:
        return

    subscribed = await db.execute(
        select(StickerPackSubscription.pack_id).where(
            StickerPackSubscription.pack_id == pack.id,
            StickerPackSubscription.user_id == user_id,
        )
    )
    if subscribed.scalar_one_or_none() is None:
        raise AppException(
            403,
            "ATTACHMENT_FORBIDDEN",
            "You cannot attach a sticker from a pack you cannot see.",
        )


async def _authorize_attachments(
    db: AsyncSession,
    mongo_db: AsyncIOMotorDatabase,
    user_id: uuid.UUID,
    attachments,
) -> None:
    """Check the sender is entitled to reference each attachment url.

    The url on a message is client-supplied, and `download_attachment` authorises a read by asking
    whether the object is referenced by a message in a chat you belong to. Those two facts
    combined were a hole: name an object key you happen to know — one from a group you were
    removed from, say — in a message in your own chat, and you had just re-authorised yourself to
    fetch it.

    An attachment is acceptable on exactly two grounds:

      * you uploaded it, or
      * it is already referenced by a message in a chat you are currently in, which is what makes
        forwarding a message with attachments work — a forward is a re-send of the same object.

    A user removed from a chat satisfies neither, which is the case that mattered.

    Attachments actually pointing at the STICKER bucket skip this check entirely: a sticker is a
    public asset once its pack exists, never something "uploaded" by the sender in the
    message-bucket sense, so there is no secrecy requirement to enforce and the
    ownership/visibility question this check answers does not apply to it. Which bucket an
    attachment points at is derived from its `url` here, never trusted from the client-supplied
    `kind` field — `kind == 'sticker'` used to be the only gate, which let a sender claim that
    kind on a URL that actually named a MESSAGE-bucket object and skip the check entirely,
    reopening the cross-chat attachment leak this function exists to close. `Attachment`'s own
    model validator also now rejects a `kind`/bucket mismatch at the schema layer, so the two
    checks are redundant on purpose.

    Even once a URL is confirmed to point at the sticker bucket, it must name a real row in the
    `stickers` table whose pack is visible to the sender (owned, public, or subscribed) — a
    sticker-shaped URL with no backing row, or one belonging to a pack the sender cannot see,
    is rejected rather than silently allowed through.
    """
    if not attachments:
        return

    message_prefix = f"{settings.MINIO_URL}/{settings.MINIO_MESSAGE_BUCKET}/"
    # Stickers are a public bucket, so stored urls are built from MINIO_PUBLIC_URL (see
    # MinioClient.upload_file), not the internal MINIO_URL used for the message bucket above.
    sticker_prefix = f"{settings.MINIO_PUBLIC_URL}/{settings.MINIO_STICKER_BUCKET}/"
    collection = mongo_db["messages"]

    # Resolved at most once, and only if some attachment is not the caller's own upload. Fetching
    # it per attachment repeated the same query for every file on the message.
    my_chat_ids: list[uuid.UUID] | None = None

    for attachment in attachments:
        url = attachment.url

        if url.startswith(sticker_prefix):
            await _authorize_sticker_attachment(db, user_id, url)
            continue

        # Schema validation (`Attachment.validate_url`) already guarantees every url starts with
        # one of these two prefixes, so falling through here means the message-bucket prefix.
        object_key = url[len(message_prefix) :]

        exists, owner = await minio_manager.get_object_owner(
            object_key, settings.MINIO_MESSAGE_BUCKET
        )
        if not exists:
            raise AppException(
                400, "ATTACHMENT_UNKNOWN", "That attachment no longer exists."
            )

        if owner == str(user_id):
            continue

        # `owner is None` means the object predates ownership being recorded. Those fall through
        # to the visibility check below rather than being rejected outright — it is the same
        # question, just answered from the message history instead of from object metadata.
        if my_chat_ids is None:
            my_chat_ids = list(
                (
                    await db.execute(
                        select(ChatParticipant.chat_id).where(
                            ChatParticipant.user_id == user_id
                        )
                    )
                )
                .scalars()
                .all()
            )

        visible = await collection.find_one(
            {"chat_id": {"$in": my_chat_ids}, "attachments.url": url}, {"_id": 1}
        )
        if visible is None:
            raise AppException(
                403,
                "ATTACHMENT_FORBIDDEN",
                "You cannot attach a file you did not upload and cannot currently see.",
            )


async def _validate_control_target(
    collection,
    chat: Chat,
    user_id: uuid.UUID,
    message_in: MessageCreateRequest,
    is_encrypted_chat: bool,
) -> None:
    """Gate a control message on where it may live, how big it is and what it may point at.

    Error codes: `CONTROL_MESSAGE_NOT_ALLOWED` is 422 here (this chat or this shape can never carry
    a control message) and 409 where an operation is attempted on an existing one (react, pin,
    delete). `CONTROL_MESSAGE_TOO_LARGE` is 422; `CONTROL_MESSAGE_LIMIT` is 409.

    Called after `get_chat_or_403`, so the caller is already known to be a member of `chat`. A poll
    id that does not exist and one that belongs to another chat answer identically (404), so the
    response never confirms that a message exists in a chat the caller is not in.
    """
    if chat.chat_type == ChatType.CHANNEL or not is_encrypted_chat:
        raise AppException(
            422,
            "CONTROL_MESSAGE_NOT_ALLOWED",
            "Poll control messages are only allowed in end-to-end encrypted private and group chats.",
        )

    if message_in.envelope is not None and len(message_in.envelope.ct) > CONTROL_MAX_CT_CHARS:
        raise AppException(
            422,
            "CONTROL_MESSAGE_TOO_LARGE",
            f"A poll control message may not exceed {CONTROL_MAX_CT_CHARS} characters of ciphertext.",
        )

    poll_message_id = message_in.poll_message_id
    target = await collection.find_one({"_id": objectify_id(poll_message_id)})
    if target is None or target.get("chat_id") != chat.id:
        raise AppException(404, "POLL_NOT_FOUND", "That poll does not exist in this chat.")

    if target.get("is_control"):
        raise AppException(
            422,
            "POLL_TARGET_IS_CONTROL",
            "A control message cannot refer to another control message.",
        )

    sent = await collection.count_documents(
        {
            "chat_id": chat.id,
            "is_control": True,
            "poll_message_id": poll_message_id,
            "sender_id": user_id,
        }
    )
    if sent >= CONTROL_MAX_PER_POLL_PER_SENDER:
        raise AppException(
            409,
            "CONTROL_MESSAGE_LIMIT",
            f"You have already sent {CONTROL_MAX_PER_POLL_PER_SENDER} votes for this poll.",
        )


async def _find_by_client_message_id(
    collection, chat_id: uuid.UUID, sender_id: uuid.UUID, client_message_id: uuid.UUID
) -> dict | None:
    return await collection.find_one(
        {
            "chat_id": chat_id,
            "sender_id": sender_id,
            "client_message_id": client_message_id,
        }
    )


def _request_fingerprint(message_in: MessageCreateRequest) -> str:
    """Digest of the request fields that must not change between retries of one send.

    Deliberately excludes the ciphertext: a manual retry legitimately re-seals the message under a
    fresh chain index, so the envelope bytes differ even though it is the same send. What is
    compared instead is the shape of the request, which catches an id being reused for a
    genuinely different message.
    """
    if message_in.envelope is not None:
        kind = "envelope"
    elif message_in.channel_post is not None:
        kind = "channel_post"
    else:
        kind = "plain"

    forwarded = (
        message_in.forwarded_from.model_dump(mode="json")
        if message_in.forwarded_from is not None
        else None
    )
    canonical = {
        "kind": kind,
        "reply_to_message_id": message_in.reply_to_message_id,
        "attachments": sorted(a.url for a in message_in.attachments or []),
        "forwarded_from": forwarded,
    }
    if message_in.is_control:
        # Added only for control messages so fingerprints stored before polls still compare equal.
        canonical["is_control"] = True
        canonical["poll_message_id"] = message_in.poll_message_id
    return hashlib.sha256(
        json.dumps(canonical, sort_keys=True, separators=(",", ":")).encode("utf-8")
    ).hexdigest()


async def _replay(
    db: AsyncSession, existing: dict, chat: Chat, message_in: MessageCreateRequest
) -> tuple[MessageResponse, bool]:
    stored = existing.get("request_fingerprint")
    if stored is not None and stored != _request_fingerprint(message_in):
        raise AppException(
            409,
            "IDEMPOTENCY_KEY_REUSED",
            "This client_message_id was already used for a different message.",
        )

    # Touched again so a crash between the original insert and its commit or broadcast cannot
    # leave the chat unmoved; the route re-broadcasts too, and clients dedup by message id.
    if not existing.get("is_control"):
        await chat_services.touch_chat(db, message_in.chat_id)
    await db.commit()

    return _to_response(existing, chat), False


def _to_response(doc: dict, chat: Chat) -> MessageResponse:
    doc = dict(doc)
    doc["_id"] = str(doc["_id"])
    doc["content_format"] = resolve_content_format(doc, chat)
    return MessageResponse(**doc)


async def send_message(
    db: AsyncSession,
    mongo_db: AsyncIOMotorDatabase,
    user_id: uuid.UUID,
    message_in: MessageCreateRequest,
) -> tuple[MessageResponse, bool]:
    """Store a message. Returns `(message, created)`; `created` is False for an idempotent replay.

    A replay is answered straight after the membership check and before any envelope or epoch
    validation: it stores nothing new, and the original already passed validation when it was
    stored (a replay after a rotation would otherwise fail as stale for a message that was
    delivered). A replay with a different request shape is refused with IDEMPOTENCY_KEY_REUSED.
    """
    chat = await get_chat_or_403(db, message_in.chat_id, user_id)

    collection = mongo_db["messages"]

    if message_in.client_message_id is not None:
        existing = await _find_by_client_message_id(
            collection, message_in.chat_id, user_id, message_in.client_message_id
        )
        if existing is not None:
            return await _replay(db, existing, chat, message_in)

    await ensure_peer_not_deleted(db, chat, user_id)

    await _authorize_attachments(db, mongo_db, user_id, message_in.attachments)

    settings = await epoch_service.get_settings(db, message_in.chat_id)
    is_encrypted_chat = (
        settings is not None and settings.crypto_mode is CryptoMode.SENDER_KEYS_V1
    )

    if message_in.is_control:
        await _validate_control_target(
            collection, chat, user_id, message_in, is_encrypted_chat
        )

    # The server never writes a LEGACY_* document. Private and group chats accept only a sealed
    # envelope, and only once the chat has crypto settings — a chat nobody has enabled encryption
    # for is not a plaintext chat, it is a chat that cannot be written to yet. Without this, a
    # modified client could post readable content into a fresh chat before the honest client's
    # first-open `POST /crypto/chats/{id}/enable`, and a group whose owner never enabled encryption
    # stayed readable to the server forever. Legacy history remains readable; nothing adds to it.
    if chat.chat_type == ChatType.CHANNEL:
        await _validate_channel_post(db, chat, user_id, message_in.channel_post)
        content_format = ContentFormat.CHANNEL_SIGNED_V1
    else:
        _require_encrypted_chat(is_encrypted_chat, message_in.envelope)
        await _validate_envelope(db, chat, user_id, settings, message_in.envelope)
        content_format = ContentFormat.SENDER_KEYS_V1

    new_message = MessageDocument(
        **message_in.model_dump(),
        sender_id=user_id,
        content_format=content_format,
        created_at=datetime.now(timezone.utc),
    )

    # mode="json" so the envelope's UUID and enum members serialise to BSON-safe primitives.
    message_dict = new_message.model_dump(mode="json")
    message_dict["chat_id"] = new_message.chat_id
    message_dict["sender_id"] = new_message.sender_id
    message_dict["created_at"] = new_message.created_at

    # Stored as a native BSON UUID (never a string) so the partial unique index can see it.
    if new_message.client_message_id is None:
        message_dict.pop("client_message_id", None)
    else:
        message_dict["client_message_id"] = new_message.client_message_id
        message_dict["request_fingerprint"] = _request_fingerprint(message_in)

    try:
        res = await collection.insert_one(dict(message_dict))
    except DuplicateKeyError:
        # Lost a race against a concurrent send of the same client_message_id.
        existing = await _find_by_client_message_id(
            collection, message_in.chat_id, user_id, message_in.client_message_id
        )
        if existing is None:
            raise
        return await _replay(db, existing, chat, message_in)

    # Move the chat to the top of the sender's and every recipient's list. `get_user_chats` has
    # always ordered by this column and nothing ever wrote to it. A control message (a poll vote)
    # is not conversation activity, so it must not reorder the list.
    if not message_in.is_control:
        await chat_services.touch_chat(db, message_in.chat_id)
    await db.commit()

    message_dict["_id"] = str(res.inserted_id)
    return MessageResponse(**message_dict), True


async def get_chat_messages(
    db: AsyncSession,
    mongo_db: AsyncIOMotorDatabase,
    user_id: uuid.UUID,
    chat_id: uuid.UUID,
    limit: int = 50,
    before_id: str | None = None,
) -> list[MessageResponse]:
    chat, participant = await get_chat_and_participant_or_403(db, chat_id, user_id)

    collection = mongo_db["messages"]
    # Control messages (poll votes) are not part of the conversation; they have their own listing.
    query = {"chat_id": chat_id, "is_control": {"$ne": True}}

    if before_id:
        message_id = objectify_id(before_id)
        query["_id"] = {"$lt": message_id}

    # Floor history at the point this member joined. They hold no keys for earlier epochs, so this
    # is not the confidentiality boundary — but without it they still receive every historical
    # ciphertext, which leaks sender, timing, size and reply structure for the whole history.
    if participant.history_start_message_id:
        floor = objectify_id(participant.history_start_message_id)
        query["_id"] = {**query.get("_id", {}), "$gt": floor}

    crs = collection.find(query).sort("_id", -1).limit(limit)
    messages = await crs.to_list(length=limit)

    res = []
    for msg in messages:
        msg["_id"] = str(msg["_id"])
        msg["content_format"] = resolve_content_format(msg, chat)
        res.append(MessageResponse(**msg))

    return res


async def get_messages_around(
    db: AsyncSession,
    mongo_db: AsyncIOMotorDatabase,
    user_id: uuid.UUID,
    chat_id: uuid.UUID,
    message_id: str,
    limit: int = 50,
) -> list[MessageResponse]:
    """A window of history centred on `message_id`, newest first like `get_chat_messages`.

    The target is always included. Up to `limit // 2` newer messages are taken, the rest of the
    budget goes to older ones (so near the newest end the window is simply older-heavy). Same
    history floor and control-message exclusion as the plain listing; a target that does not
    exist, is in another chat, is a control message or sits below the caller's floor is a 404 —
    the same answer for all of them, so the endpoint cannot probe other chats.
    """
    chat, participant = await get_chat_and_participant_or_403(db, chat_id, user_id)
    target_id = objectify_id(message_id)
    collection = mongo_db["messages"]
    base = {"chat_id": chat_id, "is_control": {"$ne": True}}

    floor = None
    if participant.history_start_message_id:
        floor = objectify_id(participant.history_start_message_id)

    missing = AppException(404, "MESSAGE_NOT_FOUND", "Message not found.")
    if floor is not None and target_id <= floor:
        raise missing
    target = await collection.find_one({**base, "_id": target_id})
    if target is None:
        raise missing

    newer_cap = limit // 2
    newer = (
        await collection.find({**base, "_id": {"$gt": target_id}})
        .sort("_id", 1)
        .limit(newer_cap)
        .to_list(length=newer_cap)
        if newer_cap
        else []
    )
    older_cap = limit - 1 - len(newer)
    older: list[dict] = []
    if older_cap > 0:
        older_id: dict = {"$lt": target_id}
        if floor is not None:
            older_id["$gt"] = floor
        older = (
            await collection.find({**base, "_id": older_id})
            .sort("_id", -1)
            .limit(older_cap)
            .to_list(length=older_cap)
        )

    docs = [*reversed(newer), target, *older]
    res = []
    for msg in docs:
        msg["_id"] = str(msg["_id"])
        msg["content_format"] = resolve_content_format(msg, chat)
        res.append(MessageResponse(**msg))
    return res


async def get_poll_votes(
    db: AsyncSession,
    mongo_db: AsyncIOMotorDatabase,
    user_id: uuid.UUID,
    chat_id: uuid.UUID,
    poll_message_id: str,
    limit: int = 100,
    before_id: str | None = None,
) -> list[MessageResponse]:
    """Control messages (votes, close) of one poll, newest first, with the same history floor."""
    # One query for both the authorisation and the history floor.
    row = (
        await db.execute(
            select(ChatParticipant, Chat)
            .join(Chat, Chat.id == ChatParticipant.chat_id)
            .where(ChatParticipant.user_id == user_id, ChatParticipant.chat_id == chat_id)
        )
    ).first()
    if not row:
        raise AppException(403, "FORBIDDEN", "You are not a participant of this chat.")
    participant, chat = row.ChatParticipant, row.Chat
    objectify_id(poll_message_id)

    id_filter: dict = {}
    if before_id:
        id_filter["$lt"] = objectify_id(before_id)

    if participant.history_start_message_id:
        id_filter["$gt"] = objectify_id(participant.history_start_message_id)

    query: dict = {
        "chat_id": chat_id,
        "is_control": True,
        "poll_message_id": poll_message_id,
    }
    if id_filter:
        query["_id"] = id_filter

    docs = await (
        mongo_db["messages"].find(query).sort("_id", -1).limit(limit).to_list(length=limit)
    )
    return [_to_response(doc, chat) for doc in docs]


async def update_message(
    db: AsyncSession,
    mongo_db: AsyncIOMotorDatabase,
    user_id: uuid.UUID,
    msg_id: str,
    message_in: MessageUpdateRequest,
) -> MessageResponse:
    collection = mongo_db["messages"]

    msg = await get_and_validate_message(db, collection, msg_id, user_id)
    obj_id = msg["_id"]

    chat_id = msg.get("chat_id")
    chat = await get_chat_or_403(db, chat_id, user_id)
    await ensure_peer_not_deleted(db, chat, user_id)

    # A vote is replaced by sending a newer one, never by editing; is_control / poll_message_id
    # are immutable because the update below touches neither.
    if msg.get("is_control"):
        raise AppException(
            409, "CONTROL_MESSAGE_NOT_EDITABLE", "Poll control messages cannot be edited."
        )

    # A channel post is signed over its own content, so replacing that content through the edit
    # path would leave a document whose stored signature covers something else entirely — an
    # "authenticated" post nobody actually authored. Editing a broadcast post is not supported.
    # Checked before anything else in this function (including attachment authorization below):
    # a channel post can never be edited regardless of what else the request changes, so there is
    # no reason to do authorization or DB work for a request that was always going to be rejected
    # on chat-type grounds alone, and the error reported should be about the chat type, not
    # incidentally about attachments.
    if chat.chat_type == ChatType.CHANNEL:
        raise AppException(
            400,
            "CHANNEL_POST_NOT_EDITABLE",
            "Channel posts cannot be edited; delete the post and publish a new one.",
        )

    # `attachments` distinguishes "field omitted" (leave the existing list untouched) from
    # "field explicitly set, even to [] or null" (replace it wholesale, with both meaning "no
    # attachments") — the same PATCH convention CLAUDE.md documents for `PATCH /chat-folder/{id}`.
    # `model_fields_set` is what makes that distinction resolvable; `message_in.attachments` alone
    # cannot tell "omitted" apart from "explicitly cleared", since both read as `None`.
    attachments_supplied = "attachments" in message_in.model_fields_set

    if attachments_supplied:
        await _authorize_attachments(db, mongo_db, user_id, message_in.attachments)

    chat_settings = await epoch_service.get_settings(db, chat_id)
    is_encrypted_chat = (
        chat_settings is not None
        and chat_settings.crypto_mode is CryptoMode.SENDER_KEYS_V1
    )

    # The send path gates every envelope on the live epoch, on owning the sender key it names, and
    # on the signature verifying. None of that ran here, so an edit was a complete bypass: a member
    # could re-seal under a superseded epoch — readable by whoever was just removed — claim another
    # member's chain, or attach a signature that verifies against nothing.
    #
    # Same rule as the send path: an edit is new content, so it must be a sealed envelope in an
    # encrypted chat. A legacy document can still be read, and can be edited only by replacing it
    # with an envelope once the chat is encrypted — never by writing fresh plaintext over it.
    _require_encrypted_chat(is_encrypted_chat, message_in.envelope)
    await _validate_envelope(db, chat, user_id, chat_settings, message_in.envelope)

    existing = msg.get("envelope")

    # An index only means anything within one chain. A message key is derived from its chain key,
    # and every sender_key_id has its own random chain key, so index 0 of a new chain is a
    # different key from index 0 of the old one — no (key, nonce) pair is repeated.
    #
    # Scoping the check to a matching chain is not a relaxation, it is what makes it correct.
    # Comparing bare indices used to work only because a device could publish one chain per epoch;
    # since that constraint was lifted, a client whose in-memory chain is gone mints a fresh one
    # starting at 0, and every edit after a reload was rejected out of hand.
    same_chain = (
        existing
        and str(existing.get("skid")) == str(message_in.envelope.skid)
        and existing.get("epoch") == message_in.envelope.epoch
    )

    if same_chain and message_in.envelope.idx <= existing.get("idx", -1):
        raise AppException(
            400,
            "CHAIN_INDEX_REUSED",
            "An edit must use a fresh chain index; reusing one would repeat a message key.",
        )

    update = {
        "envelope": message_in.envelope.model_dump(mode="json"),
        "encrypted_content": None,
        "content_format": ContentFormat.SENDER_KEYS_V1.value,
        "is_edited": True,
        "edited_at": datetime.now(timezone.utc),
    }

    if attachments_supplied:
        # Whole-list replacement, not a merge — mirrors `PATCH /chat-folder/{id}` replacing
        # `chat_ids` wholesale. `[]` is a legitimate "remove every attachment" edit.
        update["attachments"] = (
            [a.model_dump(mode="json") for a in message_in.attachments]
            if message_in.attachments
            else []
        )

    await collection.update_one({"_id": obj_id}, {"$set": update})

    upd_msg = await collection.find_one({"_id": obj_id})
    upd_msg["_id"] = str(obj_id)
    upd_msg["content_format"] = resolve_content_format(upd_msg, chat)

    return MessageResponse(**upd_msg)


async def delete_message(
    db: AsyncSession,
    mongo_db: AsyncIOMotorDatabase,
    user_id: uuid.UUID,
    msg_id: str,
) -> uuid.UUID:
    collection = mongo_db["messages"]
    msg = await get_and_validate_message(db, collection, msg_id, user_id)

    # A voter retracts by voting again; deleting a close marker would reopen a poll. The poll's own
    # cascade below deletes control messages directly and is unaffected.
    if msg.get("is_control"):
        raise AppException(
            409,
            "CONTROL_MESSAGE_NOT_ALLOWED",
            "Poll control messages cannot be deleted; vote again to change a vote.",
        )

    await collection.delete_one({"_id": msg["_id"]})

    # Votes and the close marker are meaningless without their poll.
    if not msg.get("is_control"):
        await collection.delete_many(
            {
                "chat_id": msg["chat_id"],
                "is_control": True,
                "poll_message_id": str(msg["_id"]),
            }
        )

    # Only reap a blob once no surviving message references it. A user can name any url in their
    # own message's attachments, so deleting purely on the strength of this document would let
    # them destroy other users' files.
    for attachment in msg.get("attachments") or []:
        file_url = attachment.get("url")
        if not file_url:
            continue

        still_referenced = await collection.find_one(
            {"attachments.url": file_url}, {"_id": 1}
        )
        if still_referenced:
            continue

        await minio_manager.delete_file(file_url, settings.MINIO_MESSAGE_BUCKET)

    return msg["chat_id"]


async def toggle_reaction(
    db: AsyncSession,
    mongo_db: AsyncIOMotorDatabase,
    user_id: uuid.UUID,
    msg_id: str,
    emoji: str,
) -> tuple[MessageResponse, bool]:
    """Add or remove the caller's reaction with this emoji on a message.

    One reaction per (user, message, emoji): reacting with an emoji you already placed on that
    message removes it again — a toggle, the behaviour Telegram and Discord both use — while
    reacting with a *different* emoji adds an additional, independent reaction rather than
    replacing the first. Returns whether the reaction was added (True) or removed (False), so the
    caller can pick the right WS event.

    Atomic by construction rather than read-then-decide-then-write: a `$pull` is attempted first,
    and only if it removed nothing (`modified_count == 0`, meaning the caller had not reacted with
    this emoji) does a `$push` follow — and that `$push`'s own filter re-checks, in the same round
    trip, everything the add depends on: that the same `(user_id, emoji)` pair is still absent, and
    that both caps (`MAX_REACTIONS_PER_USER`, `MAX_DISTINCT_REACTIONS_PER_MESSAGE`) still have
    room. MongoDB evaluates an `update_one` filter and applies its update atomically per document,
    so no interleaving of concurrent toggles can land a duplicate or push the array past a cap —
    a count-then-push in Python could, since every concurrent request would read the same
    under-the-cap count.

    Removal is the unconditional `$pull` and never consults a cap, so a user at the limit (or on a
    message at the distinct-emoji limit) can always take a reaction back.
    """
    collection = mongo_db["messages"]
    msg, chat = await get_message_for_participant(db, collection, msg_id, user_id)
    await ensure_peer_not_deleted(db, chat, user_id)

    pull_result = await collection.update_one(
        {"_id": msg["_id"]},
        {"$pull": {"reactions": {"user_id": user_id, "emoji": emoji}}},
    )

    if pull_result.modified_count > 0:
        added = False
    else:
        push_result = await collection.update_one(
            {"_id": msg["_id"], "$expr": _reaction_add_allowed(user_id, emoji)},
            {
                "$push": {
                    "reactions": {
                        "user_id": user_id,
                        "emoji": emoji,
                        "created_at": datetime.now(timezone.utc),
                    }
                }
            },
        )
        if push_result.modified_count == 0:
            # The conditional push matched nothing. Re-read only to say *why* — the decision was
            # already made atomically above, this just picks the right answer for the caller.
            current = await collection.find_one({"_id": msg["_id"]}, {"reactions": 1})
            if current is None:
                raise AppException(404, "MESSAGE_NOT_FOUND", "Message not found.")

            reactions = current.get("reactions") or []
            mine = [r for r in reactions if r.get("user_id") == user_id]

            if not any(r.get("emoji") == emoji for r in mine):
                if len(mine) >= MAX_REACTIONS_PER_USER:
                    raise AppException(
                        409,
                        "REACTION_LIMIT_REACHED",
                        f"You can add at most {MAX_REACTIONS_PER_USER} reactions to a message; "
                        f"remove one before adding another.",
                    )
                raise AppException(
                    409,
                    "REACTION_EMOJI_LIMIT_REACHED",
                    f"This message already has {MAX_DISTINCT_REACTIONS_PER_MESSAGE} different "
                    f"reactions; pick one of the existing ones.",
                )
            # Otherwise a concurrent request already added this exact (user_id, emoji) pair
            # between our `$pull` and this `$push` — the reaction is present either way, so this
            # call still reports it as added rather than erroring or no-op'ing into a stale
            # "removed" state.
        added = True

    updated = await collection.find_one({"_id": msg["_id"]})
    updated["_id"] = str(updated["_id"])
    updated["content_format"] = resolve_content_format(updated, chat)

    return MessageResponse(**updated), added


def _reaction_add_allowed(user_id: uuid.UUID, emoji: str) -> dict:
    """The `$expr` under which `(user_id, emoji)` may be appended to a message's reactions.

    True only when all three hold for the document as it is at the moment of the update: the
    caller has not already placed this emoji, the caller holds fewer than
    `MAX_REACTIONS_PER_USER` reactions here, and the emoji is either already on the message (a
    "+1" on an existing chip never widens the set) or the message has fewer than
    `MAX_DISTINCT_REACTIONS_PER_MESSAGE` distinct emoji.

    `$literal` around the emoji keeps a client-supplied string from ever being read as a field
    path or operator inside the expression.
    """
    reactions = {"$ifNull": ["$reactions", []]}
    literal_emoji = {"$literal": emoji}
    my_emoji = {
        "$map": {
            "input": {
                "$filter": {
                    "input": reactions,
                    "as": "r",
                    "cond": {"$eq": ["$$r.user_id", user_id]},
                }
            },
            "as": "r",
            "in": "$$r.emoji",
        }
    }
    distinct_emoji = {
        "$setUnion": [{"$map": {"input": reactions, "as": "r", "in": "$$r.emoji"}}, []]
    }

    return {
        "$and": [
            {"$not": [{"$in": [literal_emoji, my_emoji]}]},
            {"$lt": [{"$size": my_emoji}, MAX_REACTIONS_PER_USER]},
            {
                "$or": [
                    {"$in": [literal_emoji, distinct_emoji]},
                    {"$lt": [{"$size": distinct_emoji}, MAX_DISTINCT_REACTIONS_PER_MESSAGE]},
                ]
            },
        ]
    }


async def remove_reaction(
    db: AsyncSession,
    mongo_db: AsyncIOMotorDatabase,
    user_id: uuid.UUID,
    msg_id: str,
    emoji: str,
) -> MessageResponse:
    """Explicit removal, distinct from the toggle above. Idempotent: a no-op if the caller had not
    reacted with that emoji, so a client retrying a request that already succeeded is not punished
    with an error."""
    collection = mongo_db["messages"]
    msg, chat = await get_message_for_participant(db, collection, msg_id, user_id)
    await ensure_peer_not_deleted(db, chat, user_id)

    await collection.update_one(
        {"_id": msg["_id"]},
        {"$pull": {"reactions": {"user_id": user_id, "emoji": emoji}}},
    )

    updated = await collection.find_one({"_id": msg["_id"]})
    updated["_id"] = str(updated["_id"])
    updated["content_format"] = resolve_content_format(updated, chat)

    return MessageResponse(**updated)


async def pin_message(
    db: AsyncSession,
    mongo_db: AsyncIOMotorDatabase,
    user_id: uuid.UUID,
    msg_id: str,
) -> MessageResponse:
    """Pin a message, subject to role (see `_authorize_pin_action`) and the per-chat pin cap.

    Idempotent if already pinned — pinning an already-pinned message does not touch `pinned_at` or
    `pinned_by` again and does not count against the cap a second time.
    """
    collection = mongo_db["messages"]
    msg, chat = await get_message_for_participant(db, collection, msg_id, user_id)
    await ensure_peer_not_deleted(db, chat, user_id)
    await _authorize_pin_action(db, chat, user_id)

    if not msg.get("is_pinned"):
        pinned_count = await collection.count_documents(
            {"chat_id": chat.id, "is_pinned": True}
        )
        if pinned_count >= MAX_PINNED_MESSAGES_PER_CHAT:
            raise AppException(
                400,
                "PIN_LIMIT_REACHED",
                f"At most {MAX_PINNED_MESSAGES_PER_CHAT} messages may be pinned in a chat at "
                f"once; unpin one before pinning another.",
            )

        await collection.update_one(
            {"_id": msg["_id"]},
            {
                "$set": {
                    "is_pinned": True,
                    "pinned_at": datetime.now(timezone.utc),
                    "pinned_by": user_id,
                }
            },
        )

    updated = await collection.find_one({"_id": msg["_id"]})
    updated["_id"] = str(updated["_id"])
    updated["content_format"] = resolve_content_format(updated, chat)

    return MessageResponse(**updated)


async def unpin_message(
    db: AsyncSession,
    mongo_db: AsyncIOMotorDatabase,
    user_id: uuid.UUID,
    msg_id: str,
) -> MessageResponse:
    """Unpin a message. Idempotent: unpinning an unpinned message is a no-op, not an error."""
    collection = mongo_db["messages"]
    msg, chat = await get_message_for_participant(db, collection, msg_id, user_id)
    await ensure_peer_not_deleted(db, chat, user_id)
    await _authorize_pin_action(db, chat, user_id)

    await collection.update_one(
        {"_id": msg["_id"]},
        {"$set": {"is_pinned": False, "pinned_at": None, "pinned_by": None}},
    )

    updated = await collection.find_one({"_id": msg["_id"]})
    updated["_id"] = str(updated["_id"])
    updated["content_format"] = resolve_content_format(updated, chat)

    return MessageResponse(**updated)


async def get_pinned_messages(
    db: AsyncSession,
    mongo_db: AsyncIOMotorDatabase,
    user_id: uuid.UUID,
    chat_id: uuid.UUID,
) -> list[MessageResponse]:
    chat = await get_chat_or_403(db, chat_id, user_id)

    collection = mongo_db["messages"]
    query: dict = {"chat_id": chat_id, "is_pinned": True}

    # Same history floor as `get_chat_messages`: a member holds no keys for messages pinned before
    # they joined, so those must not surface even as an unreadable pinned entry.
    participant = await is_user_in_chat(db, user_id, chat_id)
    if participant is not None and participant.history_start_message_id:
        query["_id"] = {"$gt": objectify_id(participant.history_start_message_id)}

    crs = collection.find(query).sort("_id", -1).limit(MAX_PINNED_MESSAGES_PER_CHAT)
    messages = await crs.to_list(length=MAX_PINNED_MESSAGES_PER_CHAT)

    res = []
    for msg in messages:
        msg["_id"] = str(msg["_id"])
        msg["content_format"] = resolve_content_format(msg, chat)
        res.append(MessageResponse(**msg))

    return res
