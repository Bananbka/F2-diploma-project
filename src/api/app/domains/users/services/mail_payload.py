"""What the mail task is handed, and how addresses may appear in logs.

Celery arguments sit in the broker, which is a Redis with an append-only file, so an address and a
one-time code passed as plain arguments were written to disk. They travel as one encrypted token
instead, under a subkey of `SECRET_KEY` (shared by the API and the worker).
"""

import base64
import hashlib
import hmac
import json
import re

from cryptography.fernet import Fernet, InvalidToken

from app.core.config import settings

_EMAIL_IN_TEXT = re.compile(r"[\w.!#$%&'*+/=?^`{|}~-]+@[\w-]+(?:\.[\w-]+)*")


class InvalidMailPayload(ValueError):
    """The token was not produced with this `SECRET_KEY`, or is damaged."""


def _fernet() -> Fernet:
    key = hmac.new(
        settings.SECRET_KEY.encode("utf-8"), b"celery-mail-v1", hashlib.sha256
    ).digest()
    return Fernet(base64.urlsafe_b64encode(key))


def seal_mail(email_to: str, otp: str) -> str:
    """Encrypt the recipient and code into one opaque task argument."""
    plaintext = json.dumps({"to": email_to, "otp": otp}).encode("utf-8")
    return _fernet().encrypt(plaintext).decode("ascii")


def open_mail(token: str) -> tuple[str, str]:
    """Return `(email_to, otp)` from a token made by `seal_mail`.

    Raises:
        InvalidMailPayload: The token cannot be decrypted or parsed.
    """
    try:
        data = json.loads(_fernet().decrypt(token.encode("ascii")))
        return data["to"], data["otp"]
    except (InvalidToken, ValueError, KeyError, TypeError) as exc:
        raise InvalidMailPayload("Unreadable mail payload.") from exc


def mask_email(address: str) -> str:
    """`name@example.com` becomes `n***@example.com`."""
    local, at, domain = address.partition("@")
    if not at:
        return "***"
    return f"{local[:1]}***@{domain}"


def redact_emails(text: str) -> str:
    """Mask every address inside free text, such as an SMTP server's rejection message."""
    return _EMAIL_IN_TEXT.sub(lambda match: mask_email(match.group()), text)


def describe_error(error: BaseException) -> str:
    """The error and its causes, with addresses masked.

    The chain matters: fastapi-mail sends inside `async with Connection(...)`, so after a rejection
    its exit still issues QUIT on the dead socket and raises "Server not connected", replacing the
    useful error. The cause is only visible further down the chain.
    """
    parts: list[str] = []
    seen: set[int] = set()
    current: BaseException | None = error
    while current is not None and id(current) not in seen:
        seen.add(id(current))
        parts.append(redact_emails(repr(current)))
        current = current.__cause__ or current.__context__
    return " <- ".join(parts)
