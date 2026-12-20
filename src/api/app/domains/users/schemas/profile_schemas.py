import re

from pydantic import BaseModel, ConfigDict, EmailStr, Field, StrictBool, field_validator

from app.core.config import settings
from app.domains.users.schemas.user_schemas import normalize_phone


class ProfileRequestSchema(BaseModel):
    """Partial profile update.

    Every field is optional, including `full_name` — it was required on a PATCH, so a client
    changing only a bio had to resend the name it was not touching, and forgetting to would blank
    nothing but fail validation instead.
    """
    model_config = ConfigDict(extra="forbid")

    full_name: str | None = Field(None, min_length=1, max_length=30)
    username: str | None = Field(None, min_length=6, max_length=50)
    # Bounded because the columns are unbounded `Text`: without a limit one PATCH can store as
    # much as the request body allows.
    bio: str | None = Field(None, max_length=500)
    avatar_url: str | None = Field(None, max_length=1024)

    @field_validator("avatar_url")
    @classmethod
    def validate_avatar_url(cls, v: str | None) -> str | None:
        """Anchor to the avatar bucket, the same way `Attachment.url` is anchored in
        `messages_schemas.py`. Not exploitable today under the current CSP, but an unvalidated
        client-controlled url is worth closing regardless.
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

    @field_validator("username")
    @classmethod
    def validate_username(cls, v: str | None):
        # An explicit `"username": null` used to reach `re.fullmatch(pattern, None)` and raise a
        # TypeError, which surfaced as a 500 rather than a validation error.
        if v is None:
            return v

        if not re.fullmatch(r"^[a-zA-Z][a-zA-Z0-9_]*$", v):
            raise ValueError(
                "Username must start with a letter and contain only letters, numbers, and underscore (_)"
            )
        if v.lower().startswith("deleted"):
            raise ValueError("Usernames starting with 'deleted' are reserved.")
        return v


class TermsAcceptRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    version: str = Field(..., min_length=1, max_length=16)


class PrivacySettings(BaseModel):
    """What the account shows and allows. Every switch is explicit, so a client never has to know
    the defaults."""

    show_online: bool = True
    show_typing: bool = True
    send_read_receipts: bool = True
    # Being found by phone number is opt-in: a number is only ever meant for people who already
    # have it, and discoverability is what turns that into a reverse-lookup directory.
    find_by_phone: bool = False


class PrivacySettingsPatch(BaseModel):
    model_config = ConfigDict(extra="forbid")

    show_online: StrictBool | None = None
    show_typing: StrictBool | None = None
    send_read_receipts: StrictBool | None = None
    find_by_phone: StrictBool | None = None


class EmailChangeRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    new_email: EmailStr
    password: str = Field(..., min_length=1, max_length=72)


class EmailChangeConfirm(BaseModel):
    model_config = ConfigDict(extra="forbid")

    code: str = Field(..., min_length=6, max_length=6, pattern=r"^[0-9]{6}$")


class PhoneChangeRequest(BaseModel):
    """`phone_number: null` removes the number."""

    model_config = ConfigDict(extra="forbid")

    phone_number: str | None
    password: str = Field(..., min_length=1, max_length=72)

    @field_validator("phone_number")
    @classmethod
    def validate_phone(cls, v: str | None) -> str | None:
        if v is None or not v.strip():
            return None
        return normalize_phone(v)


class ExportRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    password: str = Field(..., min_length=1, max_length=72)
