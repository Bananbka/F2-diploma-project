"""Uploads that are stored in plaintext lose their metadata; attachments are left alone.

Needs the running stack, like the `*_api.py` suites in tests/crypto.
"""

import hashlib
import io

import pytest
from PIL import Image

from app.core.config import settings
from app.infrastructure.minio import minio_manager

from tests.crypto.test_identity_api import _register_user

SECRET = "SECRET-OWNER-NAME"


def _photo() -> bytes:
    exif = Image.Exif()
    exif[0x013B] = SECRET
    buffer = io.BytesIO()
    Image.new("RGB", (64, 64), "red").save(buffer, format="JPEG", exif=exif.tobytes())
    return buffer.getvalue()


async def _stored(url: str, bucket: str) -> bytes:
    async with minio_manager.open_object(url.rsplit("/", 1)[-1], bucket) as obj:
        return await obj.read()


@pytest.mark.parametrize(
    "category,bucket",
    [("avatar", "MINIO_AVATAR_BUCKET"), ("sticker", "MINIO_STICKER_BUCKET")],
)
async def test_public_images_are_stored_without_metadata(category, bucket):
    alice, _ = await _register_user()
    try:
        r = await alice.post(
            "/files/upload",
            files={"file": ("photo.jpg", _photo(), "image/jpeg")},
            data={"category": category},
        )
        assert r.status_code == 200, r.text
        data = r.json()["data"]

        stored = await _stored(data["url"], getattr(settings, bucket))
        assert SECRET.encode() not in stored
        assert data["size"] == len(stored)
    finally:
        await alice.aclose()


async def test_background_is_stored_without_metadata_and_versioned_from_stored_bytes():
    alice, _ = await _register_user()
    try:
        url = "/profile/me/appearance/background-image"
        r = await alice.put(url, files={"file": ("bg.jpg", _photo(), "image/jpeg")})
        assert r.status_code == 200, r.text

        served = (await alice.get(url)).content
        assert SECRET.encode() not in served
        assert r.json()["data"]["background_image_version"] == hashlib.sha256(served).hexdigest()[:16]
    finally:
        await alice.aclose()


async def test_message_attachments_are_not_modified():
    alice, _ = await _register_user()
    try:
        payload = _photo()
        r = await alice.post(
            "/files/upload",
            files={"file": ("a.enc", payload, "application/octet-stream")},
            data={"category": "message"},
        )
        assert r.status_code == 200, r.text
        assert await _stored(r.json()["data"]["url"], settings.MINIO_MESSAGE_BUCKET) == payload
    finally:
        await alice.aclose()
