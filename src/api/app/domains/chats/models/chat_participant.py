import enum
import uuid

from sqlalchemy import Boolean, false, CHAR, CheckConstraint, UUID, ForeignKey, Enum, DateTime, func, Integer, UniqueConstraint
from sqlalchemy.orm import Mapped, mapped_column, relationship

from app.infrastructure.postgres import Base


class ParticipantRole(str, enum.Enum):
    OWNER = "owner"
    ADMIN = "admin"
    MEMBER = "member"


class ChatParticipant(Base):
    __tablename__ = 'chat_participants'

    id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4, nullable=False)

    chat_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("chats.id", ondelete="CASCADE"), nullable=False, index=True)
    user_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), nullable=False, index=True)

    role: Mapped[ParticipantRole] = mapped_column(Enum(ParticipantRole), default=ParticipantRole.MEMBER, nullable=False)

    muted_until: Mapped[DateTime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    joined_at: Mapped[DateTime] = mapped_column(DateTime(timezone=True), server_default=func.now())

    last_read_message_id = mapped_column(CHAR(24), nullable=True)

    # Per-user chat-list arrangement, never visible to other members. `pinned_at` doubles as the
    # pin order (newest pin first); `marked_unread` is a manual "come back to this" flag that does
    # not touch `last_read_message_id` and is cleared when the user next reads the chat.
    pinned_at: Mapped[DateTime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    marked_unread: Mapped[bool] = mapped_column(
        Boolean, nullable=False, default=False, server_default=false()
    )

    # 0-based order key among this user's pinned chats (NULL exactly when `pinned_at` is NULL, see
    # the CHECK below). A new pin takes max+1; unpin and reorder keep the keys contiguous. Display
    # order only - new messages never touch it.
    pin_position: Mapped[int | None] = mapped_column(Integer, nullable=True)
    # Per-user archive flag. Archived chats are still returned by the list (the client groups
    # them); a new incoming message does NOT unarchive. See docs/chat-list-state.md.
    is_archived: Mapped[bool] = mapped_column(
        Boolean, nullable=False, default=False, server_default=false()
    )

    # Epoch this participant joined at. Under HistoryVisibility.JOINED they receive grants only
    # from here onward.
    joined_at_epoch: Mapped[int | None] = mapped_column(Integer, nullable=True)
    # ObjectId of the newest message at join time, used to floor history reads.
    #
    # This is defence in depth, NOT the security boundary — the real boundary is that no grant
    # exists for earlier epochs. It matters because without it a joiner still receives every
    # historical ciphertext: unreadable, but leaking sender, timing, size and reply structure for
    # the entire history. Stored explicitly rather than derived from joined_at, which is only
    # second-granular and would include or exclude boundary messages arbitrarily.
    history_start_message_id: Mapped[str | None] = mapped_column(CHAR(24), nullable=True)

    chat = relationship("Chat", back_populates="participants")
    user = relationship("User", back_populates="chats")

    __table_args__ = (
        UniqueConstraint('chat_id', 'user_id', name='uq_chat_user'),
        CheckConstraint(
            "last_read_message_id IS NULL OR last_read_message_id ~ '^[0-9a-f]{24}$'",
            name='ck_participant_last_read_objectid',
        ),
        CheckConstraint(
            "(pinned_at IS NULL) = (pin_position IS NULL)",
            name='ck_participant_pin_position_matches_pin',
        ),
        CheckConstraint(
            "pin_position IS NULL OR pin_position >= 0",
            name='ck_participant_pin_position_nonneg',
        ),
        CheckConstraint(
            "history_start_message_id IS NULL OR history_start_message_id ~ '^[0-9a-f]{24}$'",
            name='ck_participant_history_start_objectid',
        ),
    )
