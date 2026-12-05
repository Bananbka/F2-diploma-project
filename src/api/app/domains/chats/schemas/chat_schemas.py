import uuid
from datetime import datetime, timezone
from typing import Any

from pydantic import BaseModel, ConfigDict, Field, computed_field, field_validator

from app.core.config import settings
from app.core.timeutil import UtcDatetime, make_utc_aware
from app.domains.chats.models import ChatType, ParticipantRole


def _validate_avatar_url(v: str | None) -> str | None:
    """Anchor an avatar url to the configured avatar bucket, the same way `Attachment.url` is
    anchored to the message bucket in `messages_schemas.py`.

    Not exploitable today — the CSP's `img-src 'self' data:` blocks any external image load — but
    an arbitrary string here is still an unvalidated field a future consumer (or a relaxed CSP)
    could turn into an open redirect or SSRF-adjacent surface. Anchoring costs nothing.
    """
    if v is None:
        return v

    # Avatars are a public-bucket image, so the stored url is built from MINIO_PUBLIC_URL (see
    # MinioClient.upload_file), not the internal MINIO_URL.
    prefix = f"{settings.MINIO_PUBLIC_URL}/{settings.MINIO_AVATAR_BUCKET}/"
    if not v.startswith(prefix):
        raise ValueError("avatar_url must point at the avatar bucket.")

    object_key = v[len(prefix):]
    if not object_key or "/" in object_key:
        raise ValueError("avatar_url must reference a single object key.")

    return v


class PrivateChatCreateRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    target_user_id: uuid.UUID


class GroupChatCreateRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    # Bounded like the channel request below. Unbounded, one request could store as much text as
    # the body allowed in a `Text` column, and add an unlimited number of participants.
    title: str = Field(..., min_length=1, max_length=255)
    description: str | None = Field(None, max_length=2000)
    avatar_url: str | None = Field(None, max_length=1024)
    participant_ids: list[uuid.UUID] = Field(default_factory=list, max_length=256)

    @field_validator("avatar_url")
    @classmethod
    def _v_avatar_url(cls, v: str | None) -> str | None:
        return _validate_avatar_url(v)


class ChatParticipantResponse(BaseModel):
    user_id: uuid.UUID
    role: ParticipantRole
    joined_at: UtcDatetime

    model_config = ConfigDict(from_attributes=True)


class ChatResponse(BaseModel):
    id: uuid.UUID
    chat_type: ChatType

    title: str | None = None
    avatar_url: str | None = None

    unread_count: int = 0
    last_message: Any = None

    # Per-user mute state for the calling user. Populated from their `ChatParticipant` row by
    # `get_user_chats`/`enrich_chats_with_mongo_data` for the list endpoint, and attached
    # explicitly by the single-chat `get_chat` route — it is not a property of the chat itself.
    muted_until: UtcDatetime | None = None

    # Per-user pin and manual-unread state, from the caller's own participant row. Same plumbing
    # as `muted_until`. `is_pinned` is derived from `pinned_at` so the two can never disagree.
    pinned_at: UtcDatetime | None = None
    # 0-based place among the caller's pinned chats; null when not pinned.
    pin_position: int | None = None
    # Per-user archive flag. Archived chats are still in the list; the client groups them.
    is_archived: bool = False
    marked_unread: bool = False
    # The caller's own role in this chat, so a client knows whether to offer Leave (non-owner) or
    # Delete (owner). Null only where no caller context exists (e.g. a broadcast chat payload).
    my_role: ParticipantRole | None = None

    # Private chats only: the other party deleted their account. The history stays readable but
    # sending is refused with 409 PEER_DELETED.
    peer_is_deleted: bool = False

    created_at: UtcDatetime
    updated_at: UtcDatetime | None = None

    participants: list[ChatParticipantResponse] = []

    model_config = ConfigDict(from_attributes=True)

    @field_validator("last_message")
    @classmethod
    def _last_message_is_utc(cls, v: Any) -> Any:
        """`last_message` is a raw Mongo document, whose datetimes come back naive but are UTC."""
        return make_utc_aware(v)

    @computed_field
    @property
    def is_muted(self) -> bool:
        return self.muted_until is not None and self.muted_until > datetime.now(timezone.utc)

    @computed_field
    @property
    def is_pinned(self) -> bool:
        return self.pinned_at is not None


class ChannelCreateRequest(BaseModel):
    """Create a broadcast channel.

    Channels are authenticated but not encrypted: posts carry an Ed25519 signature so subscribers
    can verify authorship, while the content itself is readable by the server. Confidentiality is
    unachievable for open-enrollment broadcast anyway, and sender-key distribution does not scale
    to channel-sized membership.
    """
    model_config = ConfigDict(extra="forbid")

    title: str = Field(..., min_length=1, max_length=255)
    description: str | None = Field(None, max_length=2000)
    avatar_url: str | None = Field(None, max_length=1024)
    subscriber_ids: list[uuid.UUID] = Field(default_factory=list, max_length=1024)

    @field_validator("avatar_url")
    @classmethod
    def _v_avatar_url(cls, v: str | None) -> str | None:
        return _validate_avatar_url(v)


class UserListRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    # Bounded at both ends. An empty list reached `insert().values([])`, which is a SQL syntax
    # error and surfaced as a 500 rather than a validation message.
    user_ids: list[uuid.UUID] = Field(..., min_length=1, max_length=256)


class ChangeRoleRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    user_id: uuid.UUID
    role: ParticipantRole


class TransferOwnershipRequest(BaseModel):
    """Hand OWNER to another member. The current owner is demoted to ADMIN."""
    model_config = ConfigDict(extra="forbid")

    user_id: uuid.UUID


class MuteChatRequest(BaseModel):
    """Mute or unmute this chat for the calling user only.

    There is a single nullable field rather than a separate `muted` bool plus a `muted_until`:
    `muted_until` set to a future timestamp mutes until then, and omitting it (or sending
    `null`) unmutes — no distinct "mute forever" flag exists. A client wanting an indefinite mute
    sends a timestamp far enough in the future; that keeps the server-side state to one column
    with no ambiguity between "not muted" and "muted with no expiry".
    """
    model_config = ConfigDict(extra="forbid")

    muted_until: UtcDatetime | None = None


class ParticipantReadState(BaseModel):
    """One participant's read high-water mark for a chat.

    `last_read_message_id` is the newest Mongo ObjectId this user has acknowledged, or `None` if
    they have never marked anything read. It is deliberately per-user rather than a single
    chat-level value or a per-message flag, so each member's progress is independent. The client derives
    "has user X read message Y" itself by comparing `last_read_message_id >= Y._id` — the same
    ObjectId-monotonicity comparison the unread count performs server-side — so one
    small per-chat payload is enough to compute read status for an entire rendered message list,
    for however many participants a private chat or group has.
    """

    user_id: uuid.UUID
    last_read_message_id: str | None = None

    model_config = ConfigDict(from_attributes=True)


class MuteChatResponse(BaseModel):
    chat_id: uuid.UUID
    muted_until: UtcDatetime | None = None

    model_config = ConfigDict(from_attributes=True)

    @computed_field
    @property
    def is_muted(self) -> bool:
        return self.muted_until is not None and self.muted_until > datetime.now(timezone.utc)


class PinChatRequest(BaseModel):
    """Pin or unpin this chat in the calling user's own list. Idempotent in both directions."""
    model_config = ConfigDict(extra="forbid")

    pinned: bool


class PinChatResponse(BaseModel):
    chat_id: uuid.UUID
    pinned_at: UtcDatetime | None = None
    pin_position: int | None = None

    model_config = ConfigDict(from_attributes=True)

    @computed_field
    @property
    def is_pinned(self) -> bool:
        return self.pinned_at is not None


class PinnedOrderRequest(BaseModel):
    """The complete pinned-chat order, first = top. Must be exactly the caller's pinned chats."""
    model_config = ConfigDict(extra="forbid")

    chat_ids: list[uuid.UUID] = Field(..., max_length=100)


class PinnedOrderResponse(BaseModel):
    chat_ids: list[uuid.UUID]


class ArchiveChatResponse(BaseModel):
    chat_id: uuid.UUID
    is_archived: bool


class MarkUnreadRequest(BaseModel):
    """Set or clear the caller's manual "unread" flag. Does not move any read position."""
    model_config = ConfigDict(extra="forbid")

    marked: bool


class MarkUnreadResponse(BaseModel):
    chat_id: uuid.UUID
    marked_unread: bool


class ClearHistoryRequest(BaseModel):
    """Takes no fields; the strict model only exists so a stray body is rejected, not ignored."""
    model_config = ConfigDict(extra="forbid")


class ClearHistoryResponse(BaseModel):
    chat_id: uuid.UUID
    # The caller's new history floor: the newest message id at the moment of clearing. `None` only
    # when the chat had no messages at all and nothing was cleared.
    history_start_message_id: str | None = None
