"""Metadata stripping for plaintext images. No services needed."""

import io

import pytest
from PIL import Image, ImageSequence

from app.domains.files.services import image_metadata
from app.domains.files.services.image_metadata import (
    ImageMetadataError,
    ImageTooLargeError,
    strip_metadata,
)

LIMIT = 5 * 1024 * 1024
SECRET = b"SECRET-OWNER-NAME"
ORIENTATION = 0x0112
ARTIST = 0x013B
GPS_IFD = 0x8825


def _exif(orientation: int | None = None) -> bytes:
    exif = Image.Exif()
    exif[ARTIST] = SECRET.decode()
    exif.get_ifd(GPS_IFD)[1] = "N"
    exif.get_ifd(GPS_IFD)[2] = (50.0, 27.0, 0.0)
    if orientation is not None:
        exif[ORIENTATION] = orientation
    return exif.tobytes()


def _two_tone(width: int = 40, height: int = 20) -> Image.Image:
    """Left half red, right half blue, so a rotation is visible."""
    img = Image.new("RGB", (width, height), (255, 0, 0))
    img.paste((0, 0, 255), (width // 2, 0, width, height))
    return img


def _save(img: Image.Image, fmt: str, **options) -> bytes:
    buffer = io.BytesIO()
    img.save(buffer, format=fmt, **options)
    return buffer.getvalue()


def _open(data: bytes) -> Image.Image:
    img = Image.open(io.BytesIO(data))
    img.load()
    return img


@pytest.mark.parametrize("fmt", ["JPEG", "PNG", "WEBP"])
def test_exif_and_gps_are_removed_without_touching_pixels(fmt):
    original = _save(_two_tone(), fmt, exif=_exif())
    assert SECRET in original

    stripped = strip_metadata(original, LIMIT)

    assert SECRET not in stripped
    result = _open(stripped)
    assert not result.getexif()
    assert result.tobytes() == _open(original).tobytes()
    assert len(stripped) < len(original)


@pytest.mark.parametrize("fmt", ["JPEG", "PNG", "WEBP"])
def test_orientation_is_applied_to_the_pixels(fmt):
    # 6 = rotate 90 degrees clockwise to display: the red left half ends up on top.
    original = _save(_two_tone(), fmt, exif=_exif(orientation=6))

    stripped = strip_metadata(original, LIMIT)

    assert SECRET not in stripped
    result = _open(stripped).convert("RGB")
    assert result.size == (20, 40)
    top, bottom = result.getpixel((10, 5)), result.getpixel((10, 35))
    assert top[0] > 200 and top[2] < 60
    assert bottom[2] > 200 and bottom[0] < 60


def test_jpeg_comment_xmp_and_appended_data_are_removed_and_icc_is_kept():
    icc = b"fake-icc-profile-bytes"
    original = _save(
        _two_tone(),
        "JPEG",
        icc_profile=icc,
        comment=SECRET,
        xmp=b"<x:xmpmeta>" + SECRET + b"</x:xmpmeta>",
        progressive=True,
    )
    # A second picture with its own EXIF after the end marker, as multi-picture cameras write.
    original += _save(_two_tone(), "JPEG", exif=_exif())

    stripped = strip_metadata(original, LIMIT)

    assert SECRET not in stripped
    assert stripped.endswith(b"\xff\xd9")
    result = _open(stripped)
    assert result.info.get("icc_profile") == icc
    assert result.tobytes() == _open(original).tobytes()


def _segment(marker: int, payload: bytes) -> bytes:
    return bytes([0xFF, marker]) + (len(payload) + 2).to_bytes(2, "big") + payload


def test_stray_bytes_between_jpeg_segments_are_tolerated_and_not_kept():
    clean = _save(_two_tone(), "JPEG")
    app0_end = 4 + int.from_bytes(clean[4:6], "big")
    noisy = (
        clean[:app0_end]
        + b"stray-" + SECRET + b"\xff\x00more-stray"
        + _segment(0xE1, b"Exif\x00\x00" + SECRET)
        + b"\x00\x00"
        + clean[app0_end:]
    )
    assert _open(noisy).size == (40, 20), "libjpeg accepts it, so the upload must too"

    stripped = strip_metadata(noisy, LIMIT)

    assert SECRET not in stripped and b"stray" not in stripped
    assert _open(stripped).tobytes() == _open(clean).tobytes()


@pytest.mark.parametrize("marker", [0x02, 0xBF, 0xF0, 0xFD])
def test_reserved_jpeg_segments_are_dropped(marker):
    clean = _save(_two_tone(), "JPEG")

    stripped = strip_metadata(clean[:2] + _segment(marker, SECRET) + clean[2:], LIMIT)

    assert SECRET not in stripped
    assert _open(stripped).tobytes() == _open(clean).tobytes()


@pytest.mark.parametrize("error", [RuntimeError, EOFError])
def test_an_encoder_failure_is_reported_as_a_bad_image(monkeypatch, error):
    rotated = _save(_two_tone(), "JPEG", exif=_exif(6))

    def failing_save(*args, **kwargs):
        raise error("encoder error")

    monkeypatch.setattr(Image.Image, "save", failing_save)

    with pytest.raises(ImageMetadataError):
        strip_metadata(rotated, LIMIT)


def test_png_text_chunks_and_trailing_bytes_are_removed():
    from PIL.PngImagePlugin import PngInfo

    info = PngInfo()
    info.add_text("Author", SECRET.decode())
    info.add_itxt("XML:com.adobe.xmp", SECRET.decode(), zip=True)
    original = _save(_two_tone(), "PNG", pnginfo=info) + SECRET

    stripped = strip_metadata(original, LIMIT)

    assert SECRET not in stripped
    assert not _open(stripped).text


@pytest.mark.parametrize("fmt", ["GIF", "WEBP", "PNG"])
def test_animation_survives(fmt):
    frames = [Image.new("RGB", (32, 32), colour) for colour in ("red", "green", "blue")]
    options = {"save_all": True, "append_images": frames[1:], "duration": 120, "loop": 0}
    if fmt == "GIF":
        options["comment"] = SECRET
    else:
        options["exif"] = _exif()
    original = _save(frames[0], fmt, **options)
    assert SECRET in original

    stripped = strip_metadata(original, LIMIT)

    assert SECRET not in stripped
    result = _open(stripped)
    assert result.n_frames == 3
    assert result.info.get("loop") == 0
    colours = []
    for frame in ImageSequence.Iterator(result):
        frame.load()
        assert frame.info["duration"] == 120
        colours.append(frame.convert("RGB").getpixel((5, 5)))
    expected = [(255, 0, 0), (0, 128, 0), (0, 0, 255)]
    assert all(
        abs(a - b) < 16 for got, want in zip(colours, expected, strict=True) for a, b in zip(got, want, strict=True)
    )


def test_rotated_animation_keeps_its_frames():
    frames = [_two_tone(), Image.new("RGB", (40, 20), "green")]
    original = _save(
        frames[0], "WEBP", save_all=True, append_images=frames[1:], duration=90, exif=_exif(6)
    )

    result = _open(strip_metadata(original, LIMIT))

    assert result.n_frames == 2
    assert result.size == (20, 40)


def test_stripping_twice_changes_nothing():
    once = strip_metadata(_save(_two_tone(), "JPEG", exif=_exif()), LIMIT)
    assert strip_metadata(once, LIMIT) == once


def test_a_rotation_that_cannot_fit_the_limit_is_refused():
    with pytest.raises(ImageTooLargeError):
        strip_metadata(_save(_two_tone(), "JPEG", exif=_exif(6)), 10)


def test_a_rotation_of_too_many_pixels_is_refused(monkeypatch):
    monkeypatch.setattr(image_metadata, "MAX_REENCODE_PIXELS", 100)
    with pytest.raises(ImageTooLargeError):
        strip_metadata(_save(_two_tone(), "JPEG", exif=_exif(6)), LIMIT)


@pytest.mark.parametrize(
    "data",
    [
        b"<script>alert(1)</script>",
        b"\x89PNG\r\n\x1a\ngarbage",
        b"\xff\xd8\xffgarbage",
        b"GIF89a\x01\x00",
        b"RIFF\x04\x00\x00\x00WEBP",
    ],
)
def test_unparseable_input_is_refused(data):
    with pytest.raises(ImageMetadataError):
        strip_metadata(data, LIMIT)
