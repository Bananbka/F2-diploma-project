"""Real, decodable images for the avatar upload tests.

The upload endpoint decodes avatars (minimum size, not blank), so a header-only fake no longer
passes. Pillow is a runtime dependency of the API, so the tests use it directly.
"""

import io

from PIL import Image


def make_image(
    width: int = 64,
    height: int = 64,
    *,
    fmt: str = "PNG",
    mode: str = "RGBA",
    color: tuple = (200, 40, 40, 255),
) -> bytes:
    buf = io.BytesIO()
    Image.new(mode, (width, height), color).save(buf, format=fmt)
    return buf.getvalue()


def avatar_png() -> bytes:
    """A small but valid, fully opaque avatar."""
    return make_image()
