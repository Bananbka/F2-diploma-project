"""Server-side content checks for avatar uploads.

The magic-number sniff in `file_routes` only proves the bytes *start* like an image. An avatar
that is a 1x1 pixel, or a fully transparent PNG, passes it and leaves the user effectively
invisible in every chat list, so the content is decoded and judged here. The client runs its own
check for a friendlier message, but this one does not rely on it.
"""

import io

import anyio
from PIL import Image, UnidentifiedImageError

from app.core.exceptions import AppException

MIN_AVATAR_SIDE = 32

# Decompression-bomb guard. A few KB of PNG can declare a canvas of billions of pixels; the header
# is read first and anything past this is refused before a single pixel is decoded.
MAX_AVATAR_PIXELS = 16_000_000

# A pixel counts as transparent below this alpha (0-255), and an image is "empty" once this share
# of its pixels is transparent.
TRANSPARENT_ALPHA_BELOW = 10
EMPTY_TRANSPARENT_SHARE = 0.98

_ALLOWED_FORMATS = {"JPEG", "PNG", "WEBP", "GIF"}


def _validate(data: bytes) -> None:
    try:
        # Image.open reads the header only; nothing is decoded until load()/convert().
        with Image.open(io.BytesIO(data)) as img:
            if img.format not in _ALLOWED_FORMATS:
                raise AppException(
                    415, "UNSUPPORTED_MEDIA_TYPE", "That file is not a recognised image."
                )

            width, height = img.size
            if width * height > MAX_AVATAR_PIXELS:
                raise AppException(
                    413,
                    "AVATAR_IMAGE_TOO_LARGE",
                    "That image has too many pixels. Use a smaller image.",
                )
            if min(width, height) < MIN_AVATAR_SIDE:
                raise AppException(
                    422,
                    "AVATAR_IMAGE_TOO_SMALL",
                    f"Avatar must be at least {MIN_AVATAR_SIDE}x{MIN_AVATAR_SIDE} pixels.",
                )

            has_alpha = img.mode in {"RGBA", "LA", "PA", "RGBa", "La"} or (
                "transparency" in img.info
            )
            if not has_alpha:
                # JPEG and opaque PNG/WebP cannot be transparent; decoding would only confirm
                # truncation, which is not this check's job.
                img.load()
                return

            alpha = img.convert("RGBA").getchannel("A")
            histogram = alpha.histogram()
            transparent = sum(histogram[:TRANSPARENT_ALPHA_BELOW])
            if transparent >= EMPTY_TRANSPARENT_SHARE * (width * height):
                raise AppException(
                    422,
                    "AVATAR_IMAGE_EMPTY",
                    "That image is (almost) entirely transparent. Choose a visible picture.",
                )
    except AppException:
        raise
    except Image.DecompressionBombError:
        # Pillow's own guard fires inside Image.open for canvases far beyond our cap.
        raise AppException(
            413,
            "AVATAR_IMAGE_TOO_LARGE",
            "That image has too many pixels. Use a smaller image.",
        ) from None
    except (UnidentifiedImageError, OSError, ValueError, SyntaxError):
        raise AppException(
            415, "UNSUPPORTED_MEDIA_TYPE", "That file is not a valid image."
        ) from None


async def validate_avatar_image(data: bytes) -> None:
    """Reject avatars that are undecodable, too many pixels, too small, or effectively blank.

    Decoding is CPU-bound, so it runs in a worker thread rather than on the event loop.
    """
    await anyio.to_thread.run_sync(_validate, data)
