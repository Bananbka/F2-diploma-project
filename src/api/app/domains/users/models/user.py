import uuid

from sqlalchemy.dialects.postgresql import JSONB, UUID
from sqlalchemy import String, Text, Boolean, DateTime, func
from sqlalchemy.orm import Mapped, mapped_column, relationship

from app.infrastructure.postgres import Base


class User(Base):
    __tablename__ = 'users'

    id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), primary_key=True, default=uuid.uuid4
    )

    full_name: Mapped[str] = mapped_column(Text, nullable=False)
    username: Mapped[str] = mapped_column(String(50), unique=True, index=True, nullable=False)
    # Optional: a phone number is only needed for being found by it, so an account can have none.
    # Unique, and several NULLs are fine. Everything that reads it must tolerate None.
    phone_number: Mapped[str | None] = mapped_column(String(20), unique=True, nullable=True)
    hashed_password: Mapped[str] = mapped_column(String(255), nullable=False)

    email: Mapped[str] = mapped_column(String(255), unique=True, index=True, nullable=False)
    is_verified: Mapped[bool] = mapped_column(Boolean, default=False)

    public_key: Mapped[str] = mapped_column(Text, nullable=False)
    encrypted_private_key: Mapped[str] = mapped_column(Text, nullable=False)

    bio: Mapped[str | None] = mapped_column(Text, nullable=True)
    avatar_url: Mapped[str | None] = mapped_column(Text, nullable=True)

    # Per-user chat appearance (see appearance_schemas.Appearance). NULL means all defaults.
    chat_appearance: Mapped[dict | None] = mapped_column(JSONB, nullable=True)

    # Consent record. NULL on accounts that predate the privacy notice until they accept it.
    terms_version: Mapped[str | None] = mapped_column(String(16), nullable=True)
    terms_accepted_at: Mapped[DateTime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    age_confirmed_at: Mapped[DateTime | None] = mapped_column(DateTime(timezone=True), nullable=True)

    # Who may see what (see privacy_service.DEFAULT_PRIVACY). NULL means the defaults.
    privacy_settings: Mapped[dict | None] = mapped_column(JSONB, nullable=True)

    is_active: Mapped[bool] = mapped_column(Boolean, default=True)
    # Set when the account is deleted. The row stays as a tombstone, so keys, distributions and
    # grants that other members still need to open and verify old messages keep their parent.
    deleted_at: Mapped[DateTime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    created_at: Mapped[DateTime] = mapped_column(DateTime(timezone=True), server_default=func.now())
    updated_at: Mapped[DateTime] = mapped_column(DateTime(timezone=True), onupdate=func.now(), nullable=True)

    chats = relationship("ChatParticipant", back_populates="user")
    folders = relationship("ChatFolder", cascade="all, delete-orphan")

    @property
    def is_deleted(self) -> bool:
        return self.deleted_at is not None

    def __repr__(self) -> str:
        return f'<User {self.username}>'
