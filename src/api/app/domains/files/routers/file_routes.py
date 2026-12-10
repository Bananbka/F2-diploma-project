import base64
import uuid
from collections.abc import AsyncIterator
from contextlib import AsyncExitStack

import anyio
from fastapi import APIRouter, Depends, File, Form, UploadFile
from fastapi.responses import StreamingResponse
from redis.asyncio import Redis
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import settings
from app.core.exceptions import AppException
from app.core.rate_limit import enforce_rate_limit
from app.core.responses import SuccessResponse
from app.domains.files.schemas.file_schemas import (
    MAX_BATCH_ATTACHMENT_BYTES,
    AttachmentFetchStatus,
    BatchAttachmentRequest,
    BatchAttachmentResult,
    FileCategory,
)
from app.domains.files.services.avatar_image import validate_avatar_image
from app.domains.files.services.image_metadata import (
    ImageMetadataError,
    ImageTooLargeError,
    strip_metadata,
)
from app.domains.messages.services import messages_service
from app.domains.users.dependencies import get_current_user
from app.domains.users.models import User
from app.infrastructure.minio import minio_manager
from app.infrastructure.mongo import get_mongo_db
from app.infrastructure.postgres import get_db
from app.infrastructure.redis import get_redis

router = APIRouter(prefix="/files", tags=["Files"])

MAX_FILE_SIZE = 1024 * 1024 * 50
MAX_AVATAR_SIZE = 1024 * 1024 * 5

# Read in chunks so the limit is enforced *while* reading rather than after. `await file.read()`
# pulled the entire body into memory first and only then compared it against the cap, so a single
# oversized upload could exhaust the process before the check ever ran.
UPLOAD_CHUNK_BYTES = 1024 * 1024

# Avatars are served from a public-read bucket with the Content-Type the client supplied. Anything
# outside this list turns that bucket into arbitrary hosting on the deployment's own domain —
# an HTML or SVG "avatar" is a script, not a picture.
ALLOWED_AVATAR_TYPES = {"image/jpeg", "image/png", "image/webp", "image/gif"}

UPLOAD_WINDOW = 3600
UPLOAD_LIMIT = 100

# Looser than the upload limit by design: a batch call only reads existing objects, and opening
# several chats in a session can plausibly fire one batch call per chat, each covering up to
# MAX_BATCH_ATTACHMENT_KEYS objects. What one call may read is bounded separately, by
# MAX_BATCH_ATTACHMENT_BYTES.
BATCH_WINDOW = 3600
BATCH_LIMIT = 300


async def _read_bounded(file: UploadFile, limit: int) -> bytes:
    chunks: list[bytes] = []
    total = 0

    while chunk := await file.read(UPLOAD_CHUNK_BYTES):
        total += len(chunk)
        if total > limit:
            raise AppException(
                413,
                "FILE_SIZE_TOO_LARGE",
                f"File size exceeds the maximum limit of {limit // (1024 * 1024)} MB.",
            )
        chunks.append(chunk)

    return b"".join(chunks)


@router.post("/upload", response_model=SuccessResponse[dict])
async def upload_file(
    file: UploadFile = File(...),
    category: FileCategory = Form(FileCategory.MESSAGE),
    user: User = Depends(get_current_user),
    redis: Redis = Depends(get_redis),
):
    await enforce_rate_limit(
        redis,
        scope="upload",
        identifier=str(user.id),
        limit=UPLOAD_LIMIT,
        window_seconds=UPLOAD_WINDOW,
        message="Too many uploads. Please wait before uploading more.",
    )

    is_avatar = category == FileCategory.AVATAR
    is_sticker = category == FileCategory.STICKER
    # Stickers get the same validation treatment as avatars: both are public, directly
    # renderable images served inline, so both are checked against the same allowlist and cap.
    is_image_upload = is_avatar or is_sticker

    if is_avatar:
        target_bucket = settings.MINIO_AVATAR_BUCKET
    elif is_sticker:
        target_bucket = settings.MINIO_STICKER_BUCKET
    else:
        target_bucket = settings.MINIO_MESSAGE_BUCKET

    filename = file.filename or "encrypted_file.enc"
    content_type = file.content_type or "application/octet-stream"

    if is_image_upload and content_type not in ALLOWED_AVATAR_TYPES:
        raise AppException(
            415,
            "UNSUPPORTED_MEDIA_TYPE",
            "Avatars and stickers must be a JPEG, PNG, WebP or GIF image.",
        )

    file_bytes = await _read_bounded(
        file, MAX_AVATAR_SIZE if is_image_upload else MAX_FILE_SIZE
    )
    file_size = len(file_bytes)

    if file_size == 0:
        raise AppException(400, "EMPTY_FILE", "The uploaded file is empty.")

    if is_image_upload and not _looks_like_image(file_bytes):
        # The declared Content-Type is client-supplied. Checking the leading bytes stops a file
        # that merely claims to be a PNG from being served as one from a public bucket.
        raise AppException(
            415, "UNSUPPORTED_MEDIA_TYPE", "That file is not a recognised image."
        )

    if is_avatar:
        # Stickers are exempt: a small or sparse sticker is legitimate, an avatar is not.
        await validate_avatar_image(file_bytes)

    if is_image_upload:
        # These are stored in plaintext and served to others, so location and camera metadata must
        # not go with them. Message attachments are ciphertext and are never touched.
        file_bytes = await _without_metadata(file_bytes)
        file_size = len(file_bytes)

    file_url = await minio_manager.upload_file(
        file_bytes=file_bytes,
        original_filename=filename,
        content_type=content_type,
        bucket_name=target_bucket,
        # Message attachments are ciphertext and are served through this API, never inline.
        # Avatars and stickers are public, directly renderable images, so neither is forced.
        force_octet_stream=not is_image_upload,
        owner_id=str(user.id),
        public=is_image_upload,
    )

    attachment_data = {
        "url": file_url,
        "name": filename,
        "size": file_size,
        "content_type": content_type,
    }

    return SuccessResponse(data=attachment_data)


async def _without_metadata(data: bytes) -> bytes:
    try:
        return await anyio.to_thread.run_sync(strip_metadata, data, MAX_AVATAR_SIZE)
    except ImageTooLargeError:
        raise AppException(
            413, "FILE_SIZE_TOO_LARGE", "That image is too large. Use a smaller image."
        ) from None
    except ImageMetadataError:
        raise AppException(
            415, "UNSUPPORTED_MEDIA_TYPE", "That file is not a valid image."
        ) from None


def _looks_like_image(data: bytes) -> bool:
    """Magic-number check for the formats the avatar bucket accepts."""
    return (
        data.startswith(b"\xff\xd8\xff")  # JPEG
        or data.startswith(b"\x89PNG\r\n\x1a\n")  # PNG
        or data.startswith(b"GIF87a")
        or data.startswith(b"GIF89a")
        or (data[:4] == b"RIFF" and data[8:12] == b"WEBP")  # WebP
    )


@router.get("/attachments/{chat_id}/{object_key}")
async def download_attachment(
    chat_id: uuid.UUID,
    object_key: str,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
    mongo_db=Depends(get_mongo_db),
):
    """Serve an attachment, authorising against Postgres first.

    The message bucket has no public-read policy, so this is the only way to read one. Two checks,
    because either alone is insufficient: chat membership, and that the object is actually referenced
    by a message in *that* chat. Membership alone would let any member of any chat fetch any object
    key in the bucket, since keys are a flat UUID namespace shared across every conversation.

    The content is ciphertext — the server cannot read it and does not try. This endpoint decides who
    may fetch the bytes, not what they mean.
    """
    await messages_service.get_chat_or_403(db, chat_id, user.id)

    file_url = f"{settings.MINIO_URL}/{settings.MINIO_MESSAGE_BUCKET}/{object_key}"

    referenced = await mongo_db["messages"].find_one(
        {"chat_id": chat_id, "attachments.url": file_url}, {"_id": 1}
    )
    if referenced is None:
        raise AppException(
            404, "ATTACHMENT_NOT_FOUND", "No attachment with that key in this chat."
        )

    # Opened here, before the response starts, so a missing object is still a clean 410 rather
    # than a 200 that dies mid-body. Only the headers have arrived at this point; the body is
    # relayed chunk by chunk below and never held whole — reading it into memory first meant every
    # in-flight download cost its full size (up to 50 MB) in this process.
    stack = AsyncExitStack()
    try:
        obj = await stack.enter_async_context(
            minio_manager.open_object(object_key, settings.MINIO_MESSAGE_BUCKET)
        )
    except Exception:
        await stack.aclose()
        # The row survives but the object does not — most often the 24h GC reaped a blob whose
        # message was never sent, or an earlier delete removed it.
        raise AppException(
            410, "ATTACHMENT_GONE", "This attachment is no longer stored."
        )

    async def relay() -> AsyncIterator[bytes]:
        try:
            async for chunk in obj.iter_chunks():
                yield chunk
        finally:
            # Runs on completion, on a store error, and when the client disconnects part-way.
            # Shielded because a disconnect cancels this task, and an unshielded await during
            # cancellation would abandon the store connection instead of releasing it.
            with anyio.CancelScope(shield=True):
                await stack.aclose()

    return StreamingResponse(
        relay(),
        media_type=obj.content_type,
        headers={
            "Content-Length": str(obj.content_length),
            # Never inline: the payload is attacker-supplied ciphertext, and rendering it in the
            # origin would hand any content-sniffing bug a same-origin foothold.
            "Content-Disposition": f'attachment; filename="{object_key}"',
            "X-Content-Type-Options": "nosniff",
            "Cache-Control": "private, max-age=300",
        },
    )


@router.post(
    "/attachments/batch", response_model=SuccessResponse[list[BatchAttachmentResult]]
)
async def download_attachments_batch(
    body: BatchAttachmentRequest,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
    mongo_db=Depends(get_mongo_db),
    redis: Redis = Depends(get_redis),
):
    """Fetch several message-bucket attachments from one chat in a single round trip.

    Authorization is the same two checks as the single-object endpoint above, just run once for
    the whole batch instead of once per key: chat membership, then — per key — whether the object
    is actually referenced by a message in *this* chat. A key that fails the second check is never
    read from the object store at all, exactly like today; this must not become a looser gate just
    because it now serves several keys per call.

    The response is one JSON body, so everything it returns is in memory at once — twice, counting
    the base64. A call therefore reads at most `MAX_BATCH_ATTACHMENT_BYTES` in total. Each object's
    size is taken from the store's response headers *before* its body is read; one that would take
    the call over budget is reported as `too_large` (with its size) and not read at all, and the
    client fetches it through the streaming single-object endpoint instead. Later, smaller keys are
    still considered, so one large video does not starve the thumbnails behind it.

    One deliberate exception: the first object served is served whatever its size. Without it an
    object larger than the whole budget could never be returned by this endpoint, and a client that
    only knows the batch path would lose access to every large file. The per-call worst case is
    therefore one maximum-size upload (50 MB), not the budget — still a fixed bound, against the
    2.5 GB it was.
    """
    await enforce_rate_limit(
        redis,
        scope="attachments_batch",
        identifier=str(user.id),
        limit=BATCH_LIMIT,
        window_seconds=BATCH_WINDOW,
        message="Too many attachment batch requests. Please wait and try again.",
    )

    chat_id = body.chat_id
    await messages_service.get_chat_or_403(db, chat_id, user.id)

    key_to_url = {
        key: f"{settings.MINIO_URL}/{settings.MINIO_MESSAGE_BUCKET}/{key}"
        for key in body.object_keys
    }
    urls = list(key_to_url.values())

    # One Mongo query for the whole batch, mirroring the single-endpoint's authorization logic:
    # an object must be referenced by some message in *this* chat, or it is not served — keys are
    # a flat UUID namespace shared across every conversation, so chat membership alone is not
    # enough. `ix_chat_attachment_url` on (chat_id, attachments.url) covers this query.
    referenced_urls: set[str] = set()
    cursor = mongo_db["messages"].find(
        {"chat_id": chat_id, "attachments.url": {"$in": urls}},
        {"attachments.url": 1},
    )
    url_set = set(urls)
    async for doc in cursor:
        for attachment in doc.get("attachments") or []:
            attachment_url = attachment.get("url")
            if attachment_url in url_set:
                referenced_urls.add(attachment_url)

    results: list[BatchAttachmentResult] = []
    remaining = MAX_BATCH_ATTACHMENT_BYTES
    served_any = False
    for key, url in key_to_url.items():
        if url not in referenced_urls:
            results.append(
                BatchAttachmentResult(
                    object_key=key, status=AttachmentFetchStatus.NOT_FOUND
                )
            )
            continue

        try:
            async with minio_manager.open_object(
                key, settings.MINIO_MESSAGE_BUCKET
            ) as obj:
                length = obj.content_length
                if served_any and length > remaining:
                    # Leaving the block without reading drops the connection; the body never
                    # enters this process.
                    results.append(
                        BatchAttachmentResult(
                            object_key=key,
                            status=AttachmentFetchStatus.TOO_LARGE,
                            content_length=length,
                        )
                    )
                    continue

                content_type = obj.content_type
                file_bytes = await obj.read()
        except Exception:
            # Mirrors the single-endpoint's ATTACHMENT_GONE: the row survives but the object does
            # not, most often because the 24h GC reaped a blob whose message was never sent.
            results.append(
                BatchAttachmentResult(object_key=key, status=AttachmentFetchStatus.GONE)
            )
            continue

        served_any = True
        remaining = max(0, remaining - len(file_bytes))

        results.append(
            BatchAttachmentResult(
                object_key=key,
                status=AttachmentFetchStatus.OK,
                content_type=content_type,
                content_base64=base64.b64encode(file_bytes).decode("ascii"),
                content_length=len(file_bytes),
            )
        )

    return SuccessResponse(data=results)
