import uuid
from datetime import datetime

from sqlalchemy import CheckConstraint, DateTime, ForeignKey, Index, func
from sqlalchemy.dialects.postgresql import UUID
from sqlalchemy.orm import Mapped, mapped_column

from app.infrastructure.postgres import Base


class UserBlock(Base):
    """`blocker_id` has blocked `blocked_id`.

    Two effects and nothing else: the blocked user cannot open a private chat with the blocker, and
    the blocker's presence and typing are never delivered to them. Existing chats and messages are
    untouched. Both foreign keys cascade, but account deletion removes the rows explicitly in both
    directions because the users row stays behind as a tombstone.
    """

    __tablename__ = "user_blocks"

    blocker_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("users.id", ondelete="CASCADE"), primary_key=True
    )
    blocked_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("users.id", ondelete="CASCADE"), primary_key=True
    )
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), nullable=False
    )

    __table_args__ = (
        CheckConstraint("blocker_id <> blocked_id", name="ck_user_blocks_not_self"),
        # "Who has blocked me" is asked on every private-chat creation.
        Index("ix_user_blocks_blocked_id", "blocked_id"),
    )
