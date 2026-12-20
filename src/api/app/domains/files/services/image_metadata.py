"""Removal of metadata from images that are stored in plaintext.

Avatars, public stickers and chat backgrounds are served back byte for byte, so a camera's EXIF
block (GPS position, time, device) or an editor's XMP would be published with them. Message
attachments are ciphertext and never come here.

The metadata is cut out of the container (JPEG segments, PNG and WebP chunks, GIF extensions)
without decoding, so pixels, animation and colour profile are untouched, the file never grows, and
no decompression bomb is expanded. Only what is needed to render is kept, and anything appended
after the end of the image is dropped. The one case that decodes is a non-default EXIF orientation:
the tag is about to be removed, so the rotation is applied to the pixels first.
"""

import io
import struct

from PIL import Image, ImageSequence

# Upper bound on width x height x frames for an image that has to be decoded to be rotated.
MAX_REENCODE_PIXELS = 40_000_000

_EXIF_ORIENTATION = 0x0112
_TRANSPOSE = {
    2: Image.Transpose.FLIP_LEFT_RIGHT,
    3: Image.Transpose.ROTATE_180,
    4: Image.Transpose.FLIP_TOP_BOTTOM,
    5: Image.Transpose.TRANSPOSE,
    6: Image.Transpose.ROTATE_270,
    7: Image.Transpose.TRANSVERSE,
    8: Image.Transpose.ROTATE_90,
}

_PNG_SIGNATURE = b"\x89PNG\r\n\x1a\n"
# Critical chunks, colour and transparency information, and APNG animation. Everything else,
# including eXIf, the text chunks, tIME and private chunks, is dropped.
_PNG_KEEP = frozenset(
    b"IHDR PLTE IDAT IEND tRNS cHRM gAMA iCCP sBIT sRGB bKGD pHYs sPLT hIST cICP mDCv cLLi "
    b"acTL fcTL fdAT".split()
)
# Frame headers and tables (0xC0-0xCF), scan, quantisation, line count, restart interval and the
# hierarchical markers. Reserved and extension segments could carry anything and are dropped.
_JPEG_KEEP = frozenset(range(0xC0, 0xD0)) | frozenset(range(0xDA, 0xE0))
_WEBP_KEEP = frozenset({b"VP8X", b"VP8 ", b"VP8L", b"ALPH", b"ICCP", b"ANIM", b"ANMF"})
_WEBP_FRAME_KEEP = frozenset({b"VP8 ", b"VP8L", b"ALPH"})
_WEBP_EXIF_AND_XMP_FLAGS = 0x08 | 0x04
# Application extensions that control looping or colour; XMP and vendor blocks are dropped.
_GIF_KEEP_APPLICATIONS = frozenset({b"NETSCAPE2.0", b"ANIMEXTS1.0", b"ICCRGBG1012"})


class ImageMetadataError(ValueError):
    """The bytes cannot be parsed, so they cannot be shown to be free of metadata."""


class ImageTooLargeError(ImageMetadataError):
    """Applying the orientation would exceed the pixel or byte limit."""


def _strip_jpeg(data: bytes) -> tuple[bytes, bytes | None]:
    out = bytearray(b"\xff\xd8")
    exif: bytes | None = None
    i, n = 2, len(data)

    while i + 1 < n:
        if data[i] != 0xFF:
            # Stray bytes between segments: skipped to the next marker, as libjpeg does, and not
            # copied.
            i = data.find(b"\xff", i)
            if i < 0:
                break
            continue
        marker = data[i + 1]
        if marker == 0xFF:  # fill byte
            i += 1
            continue
        if marker == 0x00:  # a stuffed byte outside a scan is stray too
            i += 2
            continue
        if marker == 0xD9:  # end of image: anything after it (extra pictures, video) is dropped
            out += b"\xff\xd9"
            return bytes(out), exif
        if marker == 0x01 or 0xD0 <= marker <= 0xD8:  # standalone markers
            out += data[i : i + 2]
            i += 2
            continue

        length = int.from_bytes(data[i + 2 : i + 4], "big")
        end = i + 2 + length
        if length < 2 or end > n:
            raise ImageMetadataError("Malformed JPEG.")
        payload = data[i + 4 : end]

        if marker == 0xE0 and payload.startswith(b"JFIF\x00") and len(payload) >= 14:
            # Rewritten without the optional embedded thumbnail.
            out += b"\xff\xe0\x00\x10" + payload[:12] + b"\x00\x00"
        elif 0xE0 <= marker <= 0xEF or marker == 0xFE:  # application segments and comments
            if marker == 0xE1 and payload.startswith(b"Exif\x00\x00"):
                exif = exif or payload
            if (marker == 0xE2 and payload.startswith(b"ICC_PROFILE\x00")) or (
                marker == 0xEE and payload.startswith(b"Adobe")
            ):
                out += data[i:end]
        elif marker in _JPEG_KEEP:
            out += data[i:end]
        i = end

        if marker == 0xDA:  # entropy-coded data runs until the next real marker
            j = i
            while True:
                j = data.find(b"\xff", j)
                if j < 0 or j + 1 >= n:  # no end marker; every segment was already filtered
                    out += data[i:]
                    return bytes(out), exif
                following = data[j + 1]
                if following == 0x00 or 0xD0 <= following <= 0xD7:
                    j += 2
                elif following == 0xFF:
                    j += 1
                else:
                    break
            out += data[i:j]
            i = j

    raise ImageMetadataError("Malformed JPEG.")


def _strip_png(data: bytes) -> tuple[bytes, bytes | None]:
    out = bytearray(_PNG_SIGNATURE)
    exif: bytes | None = None
    i = len(_PNG_SIGNATURE)

    while i + 12 <= len(data):
        length = int.from_bytes(data[i : i + 4], "big")
        kind = data[i + 4 : i + 8]
        end = i + 12 + length
        if end > len(data):
            break
        if kind == b"eXIf":
            exif = data[i + 8 : i + 8 + length]
        if kind in _PNG_KEEP:
            out += data[i:end]
        if kind == b"IEND":
            return bytes(out), exif
        i = end

    raise ImageMetadataError("Malformed PNG.")


def _riff_chunk(kind: bytes, body: bytes) -> bytes:
    return kind + struct.pack("<I", len(body)) + body + b"\x00" * (len(body) % 2)


def _riff_chunks(data: bytes) -> list[tuple[bytes, bytes]]:
    chunks: list[tuple[bytes, bytes]] = []
    i = 0
    while i + 8 <= len(data):
        kind = data[i : i + 4]
        (length,) = struct.unpack("<I", data[i + 4 : i + 8])
        if i + 8 + length > len(data):
            raise ImageMetadataError("Malformed WebP.")
        chunks.append((kind, data[i + 8 : i + 8 + length]))
        i += 8 + length + length % 2
    return chunks


def _strip_webp(data: bytes) -> tuple[bytes, bytes | None]:
    (riff_size,) = struct.unpack("<I", data[4:8])
    out = bytearray()
    exif: bytes | None = None

    for kind, body in _riff_chunks(data[12 : 8 + riff_size]):
        if kind == b"EXIF":
            exif = body
        if kind not in _WEBP_KEEP:
            continue
        if kind == b"VP8X" and body:
            body = bytes([body[0] & ~_WEBP_EXIF_AND_XMP_FLAGS]) + body[1:]
        elif kind == b"ANMF":
            frames = b"".join(
                _riff_chunk(sub, sub_body)
                for sub, sub_body in _riff_chunks(body[16:])
                if sub in _WEBP_FRAME_KEEP
            )
            body = body[:16] + frames
        out += _riff_chunk(kind, body)

    if not out:
        raise ImageMetadataError("Malformed WebP.")
    return b"RIFF" + struct.pack("<I", len(out) + 4) + b"WEBP" + bytes(out), exif


def _gif_sub_blocks(data: bytes, i: int) -> tuple[int, bytes]:
    """Walk a sub-block chain. Returns the index after its terminator and the first block."""
    first = b""
    index = 0
    while True:
        if i >= len(data):
            raise ImageMetadataError("Malformed GIF.")
        size = data[i]
        if size == 0:
            return i + 1, first
        if index == 0:
            first = data[i + 1 : i + 1 + size]
        i += 1 + size
        index += 1


def _gif_table_size(packed: int) -> int:
    return 3 * 2 ** ((packed & 0x07) + 1) if packed & 0x80 else 0


def _strip_gif(data: bytes) -> tuple[bytes, None]:
    if len(data) < 13:
        raise ImageMetadataError("Malformed GIF.")
    i = 13 + _gif_table_size(data[10])
    out = bytearray(data[:i])

    while i < len(data):
        block = data[i]
        if block == 0x3B:  # trailer
            break
        if block == 0x2C:  # image
            if i + 10 > len(data):
                raise ImageMetadataError("Malformed GIF.")
            start_of_data = i + 10 + _gif_table_size(data[i + 9]) + 1  # + LZW code size
            end, _ = _gif_sub_blocks(data, start_of_data)
            out += data[i:end]
        elif block == 0x21 and i + 1 < len(data):  # extension
            label = data[i + 1]
            end, first = _gif_sub_blocks(data, i + 2)
            # 0xF9 graphic control (timing, transparency) and 0x01 plain text are rendered.
            if label in (0xF9, 0x01) or (label == 0xFF and first in _GIF_KEEP_APPLICATIONS):
                out += data[i:end]
        else:
            raise ImageMetadataError("Malformed GIF.")
        i = end

    out += b"\x3b"
    return bytes(out), None


def _split(data: bytes) -> tuple[bytes, bytes | None]:
    """Return the image without its metadata, and the EXIF block it carried, if any."""
    if data.startswith(b"\xff\xd8\xff"):
        return _strip_jpeg(data)
    if data.startswith(_PNG_SIGNATURE):
        return _strip_png(data)
    if data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return _strip_webp(data)
    if data.startswith((b"GIF87a", b"GIF89a")):
        return _strip_gif(data)
    raise ImageMetadataError("Unsupported image format.")


def _orientation(exif: bytes | None) -> int:
    if not exif:
        return 1
    try:
        parsed = Image.Exif()
        parsed.load(exif)
        value = parsed.get(_EXIF_ORIENTATION, 1)
    except Exception:
        # An EXIF block nothing can read carries no orientation a viewer would honour either.
        return 1
    return value if value in _TRANSPOSE else 1


def _rotate(data: bytes, orientation: int, max_bytes: int) -> bytes:
    """Re-encode `data` (already stripped) with `orientation` applied to its pixels."""
    with Image.open(io.BytesIO(data)) as img:
        fmt = img.format
        n_frames = getattr(img, "n_frames", 1)
        if img.width * img.height * n_frames > MAX_REENCODE_PIXELS:
            raise ImageTooLargeError("Image is too large to rotate.")

        icc_profile = img.info.get("icc_profile")
        loop = img.info.get("loop", 0)
        frames: list[Image.Image] = []
        durations: list[float] = []
        for frame in ImageSequence.Iterator(img):
            frames.append(frame.transpose(_TRANSPOSE[orientation]))
            durations.append(frame.info.get("duration", 0))

    options: dict = {"format": fmt}
    if icc_profile:
        options["icc_profile"] = icc_profile
    if len(frames) > 1:
        options |= {"save_all": True, "append_images": frames[1:], "duration": durations}
        options["loop"] = loop
    if fmt == "WEBP" and b"VP8L" in data:
        options["lossless"] = True

    lossy = fmt == "JPEG" or (fmt == "WEBP" and "lossless" not in options)
    for quality in (92, 80, 65) if lossy else (None,):
        buffer = io.BytesIO()
        frames[0].save(buffer, **options, **({"quality": quality} if quality else {}))
        # Stripped again: encoders copy some metadata over from the source image.
        encoded, _ = _split(buffer.getvalue())
        if len(encoded) <= max_bytes:
            return encoded

    raise ImageTooLargeError("Image is too large once rotated.")


def strip_metadata(data: bytes, max_bytes: int) -> bytes:
    """Return `data` without personal metadata, preserving how it looks.

    CPU-bound when a rotation has to be applied; call it from a worker thread.

    Args:
        data: A JPEG, PNG, WebP or GIF file.
        max_bytes: The upload limit the result must still satisfy.

    Raises:
        ImageTooLargeError: Applying the orientation would exceed a limit.
        ImageMetadataError: The file cannot be parsed.
    """
    try:
        stripped, exif = _split(data)
        orientation = _orientation(exif)
        if orientation == 1:
            return stripped
        return _rotate(stripped, orientation, max_bytes)
    except ImageMetadataError:
        raise
    except Image.DecompressionBombError as exc:
        raise ImageTooLargeError("Image is too large to rotate.") from exc
    # RuntimeError and EOFError come from Pillow's encoders on frames they cannot write.
    except (
        OSError,
        ValueError,
        SyntaxError,
        IndexError,
        RuntimeError,
        EOFError,
        struct.error,
    ) as exc:
        raise ImageMetadataError("The image could not be processed.") from exc
