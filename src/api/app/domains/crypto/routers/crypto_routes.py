import uuid

from fastapi import APIRouter, Depends, Path, Query
from redis.asyncio import Redis
from sqlalchemy.ext.asyncio import AsyncSession

from app.core import audit
from app.core.audit import AuditEvent
from app.core.exceptions import AppException
from app.core.rate_limit import enforce_rate_limit
from app.core.responses import SuccessResponse
from app.domains.chats.models import ChatType, ParticipantRole
from app.domains.chats.services import chat_services
from app.domains.crypto.models import EpochReason
from app.domains.crypto.schemas.crypto_schemas import (
    IdentityPublishRequest,
    OwnIdentityResponse,
    PrekeyRotateRequest,
    PublicKeyResponse,
    SafetyNumberResponse,
    UserKeysRequest,
)
from app.domains.crypto.schemas.epoch_schemas import (
    ChatKeysResponse,
    EpochResponse,
    RosterEntry,
    RosterResponse,
    SenderKeyPublishedResponse,
    SenderKeyUpload,
)
from app.domains.crypto.services import epoch_service, identity_service
from app.domains.messages.services import messages_service
from app.domains.users.dependencies import get_current_user
from app.domains.users.models import User
from app.infrastructure.mongo import get_mongo_db
from app.infrastructure.postgres import get_db
from app.infrastructure.redis import get_redis
from app.infrastructure.services.event_publisher import (
    EventPublisher,
    get_event_publisher,
)
from app.infrastructure.services import redis_service

router = APIRouter(prefix="/crypto", tags=["Crypto"])

# Publishing an identity re-keys every encrypted chat the caller is in, so the cost of a request
# is borne by every other member. Honest clients publish once at registration and rarely after.
IDENTITY_PUBLISH_WINDOW = 3600
IDENTITY_PUBLISH_LIMIT = 5

# Lighter than identity publication: publishing a chain is routine (once per epoch per sender,
# lazily on first send) rather than something that re-keys other members, but it is still one
# grant-wrapping-and-verification pass per member device, so it is not left unbounded either.
SENDER_KEY_PUBLISH_WINDOW = 300
SENDER_KEY_PUBLISH_LIMIT = 60

# Rotation opens a new epoch per chat only to refresh the member-set commitment (no member loses
# access), so it amplifies less than identity publication does. Still bounded: each rotation
# rewrites the stored private bundle and opens an epoch in every encrypted chat of the caller, so a
# compromised session must not be able to use it to churn epochs. Honest clients rotate rarely.
PREKEY_ROTATE_WINDOW = 3600
PREKEY_ROTATE_LIMIT = 3


@router.post("/identity", response_model=SuccessResponse[PublicKeyResponse])
async def publish_identity(
    data: IdentityPublishRequest,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
    redis: Redis = Depends(get_redis),
    publisher: EventPublisher = Depends(get_event_publisher),
    mongo_db=Depends(get_mongo_db),
):
    """Publish or rotate this device's identity keys.

    Publishing enlarges the member set of every encrypted chat this user belongs to, so each of those
    chats is rotated in the same transaction. Skipping the rotation strands the new device: grants are
    wrapped per device, chains already published in the open epoch have none for it, and
    `uq_skd_epoch_sender_device` prevents senders from adding one later.
    """
    # That rotation is exactly why this needs a limit. One request re-keys every encrypted chat
    # the caller belongs to and obliges every other member to re-wrap a grant per device on their
    # next send — so an unlimited publish endpoint is a cheap amplification lever against the
    # whole group, not just against the caller.
    await enforce_rate_limit(
        redis,
        scope="publish-identity",
        identifier=str(user.id),
        limit=IDENTITY_PUBLISH_LIMIT,
        window_seconds=IDENTITY_PUBLISH_WINDOW,
        message="Identity keys were published very recently. Please wait before rotating again.",
    )

    key = await identity_service.publish_identity(db, user.id, data)

    epochs = await epoch_service.rotate_chats_for_new_device(
        db, user.id, mongo_db=mongo_db
    )
    await db.commit()

    # Best-effort, like every other epoch announcement: anyone offline reconciles on reconnect.
    for chat_id, epoch in epochs:
        participant_ids = await chat_services.get_chat_participants_ids(db, chat_id)
        await redis_service.send_key_epoch_started(
            publisher,
            chat_id=chat_id,
            epoch=epoch.epoch,
            member_set_hash=epoch.member_set_hash,
            reason=epoch.reason.value
            if hasattr(epoch.reason, "value")
            else str(epoch.reason),
            recipient_ids=list(participant_ids),
        )

    # A key change is what a successful server-side substitution looks like from the outside, so
    # it has to leave a trace here as well as showing up in the peer's safety number.
    await audit.record(
        mongo_db,
        AuditEvent.IDENTITY_PUBLISHED,
        user_id=user.id,
        details={
            "device_id": str(data.device_id),
            "version": key.version,
            "rotated_chats": len(epochs),
        },
    )

    return SuccessResponse(data=key, meta={"rotated_chats": len(epochs)})


@router.get("/identity/me", response_model=SuccessResponse[list[OwnIdentityResponse]])
async def get_my_identities(
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    """Own key material including the wrapped private bundle, for unlocking after login."""
    keys = await identity_service.get_own_identities(db, user.id)
    return SuccessResponse(data=keys)


@router.put("/identity/prekey", response_model=SuccessResponse[PublicKeyResponse])
async def rotate_prekey(
    data: PrekeyRotateRequest,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
    redis: Redis = Depends(get_redis),
    publisher: EventPublisher = Depends(get_event_publisher),
    mongo_db=Depends(get_mongo_db),
):
    """Rotate this device's medium-term signed prekey.

    Re-enabled now that the sealed private bundle can carry `prekey_private` (generated at
    registration, alongside the identity keypair — see crypto-spec-v1.md §2.2). Previously this
    endpoint accepted only the new public prekey and its signature, which rotated the ECDH
    recipient grants wrap to without anywhere for the matching private half to live; every grant
    addressed to the device became permanently unopenable. That shipped once, was reverted, and
    the prekey columns were cleared.

    The fix is atomicity, not just storage: the client re-seals its *entire* bundle (now including
    the freshly generated prekey's private half) under the still-in-memory session key and submits
    the new public prekey, its binding signature, and the re-sealed bundle together.
    The router commits both, together with the epoch rotation, in one transaction, so there is no
    window in which the public prekey has rotated but the stored bundle (or any chat's epoch) does
    not yet match it. Resubmitting the stored prekey is an idempotent no-op.

    Does not touch the identity keypair, its version, or any existing grant — role and key-medium
    changes are not confidentiality boundaries (§5.2), so no member loses access — but the
    member-set hash covers the prekey, so each of the caller's encrypted chats opens a new epoch
    (reason `manual`) to commit to the rotated roster.
    """
    # Validate first, count second: a request for an unknown device or with a bad signature changes
    # nothing, so it must not burn one of the few slots honest rotations need. (Other scopes count
    # first because they guard guessable secrets; here validation is a cheap authenticated
    # signature check with nothing to brute-force.)
    key = await identity_service.load_key_for_prekey_rotation(db, user.id, data)

    # Resubmitting the prekey already stored is a retry, not a rotation: no write, no epoch churn,
    # and no rate-limit slot.
    if key.signed_prekey_public == data.signed_prekey_public:
        return SuccessResponse(data=key)

    await enforce_rate_limit(
        redis,
        scope="rotate-prekey",
        identifier=str(user.id),
        limit=PREKEY_ROTATE_LIMIT,
        window_seconds=PREKEY_ROTATE_WINDOW,
        message="The signed prekey was rotated very recently. Please wait before rotating again.",
    )

    # One transaction: the new prekey and the epochs committing to it land together or not at all.
    # The member-set commitment (§5) hashes `signed_prekey_public`, so every open epoch of the
    # caller's chats would otherwise commit to a roster that no longer exists and clients would
    # refuse to wrap or send ("Epoch Mismatch"). Re-opening the epoch commits to the rotated key.
    # This is not a confidentiality boundary - nobody loses access - it only keeps the commitment
    # true.
    try:
        key = identity_service.rotate_prekey(key, data)
        epochs = await epoch_service.rotate_chats_for_member_change(
            db, user.id, EpochReason.MANUAL, mongo_db=mongo_db
        )
        await db.commit()
    except BaseException:
        await db.rollback()
        raise
    await db.refresh(key)

    for chat_id, epoch in epochs:
        participant_ids = await chat_services.get_chat_participants_ids(db, chat_id)
        await redis_service.send_key_epoch_started(
            publisher,
            chat_id=chat_id,
            epoch=epoch.epoch,
            member_set_hash=epoch.member_set_hash,
            reason=epoch.reason.value
            if hasattr(epoch.reason, "value")
            else str(epoch.reason),
            recipient_ids=list(participant_ids),
        )

    # A rotated prekey is a routine key-lifecycle event, not an incident, but it still changes what
    # future grants to this device are wrapped under — worth being able to reconstruct later.
    await audit.record(
        mongo_db,
        AuditEvent.PREKEY_ROTATED,
        user_id=user.id,
        details={"device_id": str(data.device_id)},
    )

    return SuccessResponse(data=key)


@router.post("/identity/{device_id}/revoke", response_model=SuccessResponse[dict])
async def revoke_device(
    device_id: uuid.UUID = Path(..., description="Device to revoke"),
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
    publisher: EventPublisher = Depends(get_event_publisher),
    mongo_db=Depends(get_mongo_db),
):
    """Revoke one of your own devices — a lost phone, a borrowed laptop.

    Previously the only way to disown a device was `POST /auth/reset-password`, which destroys the
    identity entirely and makes all history unreadable. That is a wildly disproportionate response
    to losing one of two devices, so in practice nobody would do it and the device stayed trusted.

    Revoking removes the device from every chat roster, then re-keys each of the caller's
    encrypted chats so the revoked device receives no grant for anything sent afterwards. It keeps
    everything it already held — that is unavoidable — which is precisely why the re-key has to be
    part of the same transaction.
    """
    await identity_service.revoke_device(db, user.id, device_id)

    epochs = await epoch_service.rotate_chats_for_member_change(
        db,
        user.id,
        EpochReason.MEMBER_REMOVED,
        mongo_db=mongo_db,
    )
    await db.commit()

    for chat_id, epoch in epochs:
        participant_ids = await chat_services.get_chat_participants_ids(db, chat_id)
        await redis_service.send_key_epoch_started(
            publisher,
            chat_id=chat_id,
            epoch=epoch.epoch,
            member_set_hash=epoch.member_set_hash,
            reason=epoch.reason.value
            if hasattr(epoch.reason, "value")
            else str(epoch.reason),
            recipient_ids=list(participant_ids),
        )

    await audit.record(
        mongo_db,
        AuditEvent.DEVICE_REVOKED,
        user_id=user.id,
        details={"device_id": str(device_id), "rotated_chats": len(epochs)},
    )

    return SuccessResponse(
        data={"message": "Device revoked."},
        meta={"rotated_chats": len(epochs)},
    )


@router.post("/keys/batch", response_model=SuccessResponse[list[PublicKeyResponse]])
async def get_keys_batch(
    data: UserKeysRequest,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    """Batch-fetch public keys. Called before wrapping group keys for a chat's members."""
    keys = await identity_service.get_keys_for_verification(db, data.user_ids)
    return SuccessResponse(data=keys, meta={"count": len(keys)})


@router.post("/chats/{chat_id}/enable", response_model=SuccessResponse[EpochResponse])
async def enable_chat_encryption(
    chat_id: uuid.UUID = Path(..., description="Chat ID"),
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
    publisher: EventPublisher = Depends(get_event_publisher),
):
    """Enable end-to-end encryption and open the chat's first epoch.

    Group chats are owner-only: turning encryption on commits every member to a key epoch, which is
    a decision for whoever administers the group.

    Private chats are the exception, and must be, because `get_or_create_private_chat` gives both
    participants MEMBER and no OWNER at all. An owner-only rule therefore made private chats
    permanently unencryptable — the exact opposite of the design, where PRIVATE is the one chat type
    that is genuinely end-to-end. There is no hierarchy in a two-party chat, so either side may
    enable it, and either side doing so is the outcome both want.
    """
    participant = await messages_service.is_user_in_chat(db, user.id, chat_id)
    if participant is None:
        raise AppException(
            403, "ACCESS_DENIED", "You are not a participant of this chat."
        )

    chat = await chat_services.get_chat_by_id(db, chat_id)
    if chat is None:
        raise AppException(404, "NOT_FOUND", "Chat doesn't exist.")

    if (
        chat.chat_type is not ChatType.PRIVATE
        and participant.role is not ParticipantRole.OWNER
    ):
        raise AppException(
            403, "ACCESS_DENIED", "Only the owner can enable encryption."
        )

    epoch = await epoch_service.enable_encryption(db, chat, user.id)

    # Announce it, like every other rotation path does. Without this the other members learn the
    # chat became encrypted only when they happen to refetch — until then their clients keep
    # sending plaintext into a chat that now refuses it, which surfaces as a failed send rather
    # than as "this conversation is now encrypted".
    participant_ids = await chat_services.get_chat_participants_ids(db, chat_id)
    await redis_service.send_key_epoch_started(
        publisher,
        chat_id=chat_id,
        epoch=epoch.epoch,
        member_set_hash=epoch.member_set_hash,
        reason=epoch.reason.value
        if hasattr(epoch.reason, "value")
        else str(epoch.reason),
        recipient_ids=list(participant_ids),
    )

    return SuccessResponse(data=epoch)


@router.get("/chats/{chat_id}/roster", response_model=SuccessResponse[RosterResponse])
async def get_chat_roster(
    chat_id: uuid.UUID = Path(..., description="Chat ID"),
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    """Member devices and their public keys, plus the current epoch's stored member set hash.

    Two client-side checks depend on what this returns, and both used to be defeatable:

    1. `member_set_hash` is read from the epoch row, **not** recomputed from the roster below.
       Recomputing it made the comparison tautological — the client hashed the same list the
       server had just hashed, so it matched for any list at all, ghost devices included.
    2. Each entry carries its binding signatures, so the client can verify that the X25519 key it
       is about to wrap for is vouched for by the Ed25519 key a peer pins out of band. Without
       them the roster is only an assertion by the server.
    """
    await messages_service.get_chat_or_403(db, chat_id, user.id)

    settings = await epoch_service.get_settings_or_404(db, chat_id)
    roster = await epoch_service.get_roster(db, chat_id)

    epoch = await epoch_service.get_epoch(db, chat_id, settings.current_epoch)
    if epoch is None:
        raise AppException(
            409,
            "EPOCH_MISSING",
            "This chat has no open epoch; it must be re-keyed before keys can be distributed.",
        )

    return SuccessResponse(
        data=RosterResponse(
            chat_id=chat_id,
            current_epoch=settings.current_epoch,
            member_set_hash=epoch.member_set_hash,
            members=[RosterEntry(**r) for r in roster],
        )
    )


@router.get("/chats/{chat_id}/keys", response_model=SuccessResponse[ChatKeysResponse])
async def get_chat_keys(
    chat_id: uuid.UUID = Path(..., description="Chat ID"),
    since_epoch: int = Query(0, ge=0, description="Only return epochs after this one"),
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    """Epochs and the key grants addressed to the caller's devices."""
    await messages_service.get_chat_or_403(db, chat_id, user.id)

    keys = await epoch_service.get_chat_keys(db, chat_id, user.id, since_epoch)
    return SuccessResponse(data=keys)


@router.post(
    "/chats/{chat_id}/epochs/{epoch}/sender-keys",
    response_model=SuccessResponse[SenderKeyPublishedResponse],
    status_code=201,
)
async def publish_sender_key(
    data: SenderKeyUpload,
    chat_id: uuid.UUID = Path(..., description="Chat ID"),
    epoch: int = Path(..., ge=1, description="Epoch to publish into"),
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
    redis: Redis = Depends(get_redis),
):
    """Publish a chain for this epoch, with one wrapped copy per member device.

    Done lazily on first send rather than at rotation time, so a member who never sends never pays
    the wrapping cost and rotation never waits for anyone to be online.
    """
    await enforce_rate_limit(
        redis,
        scope="publish-sender-key",
        identifier=str(user.id),
        limit=SENDER_KEY_PUBLISH_LIMIT,
        window_seconds=SENDER_KEY_PUBLISH_WINDOW,
        message="Too many sender-key publications. Please slow down.",
    )

    await messages_service.get_chat_or_403(db, chat_id, user.id)

    distribution = await epoch_service.publish_sender_key(
        db, chat_id, user.id, epoch, data
    )

    return SuccessResponse(
        data=SenderKeyPublishedResponse(
            distribution_id=distribution.id,
            epoch=epoch,
            sender_key_id=distribution.sender_key_id,
            grant_count=len(data.grants),
        )
    )


@router.get(
    "/safety-number/{peer_user_id}",
    response_model=SuccessResponse[SafetyNumberResponse],
)
async def get_safety_number(
    peer_user_id: uuid.UUID = Path(..., description="The user to verify against"),
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    """Fingerprint for out-of-band verification.

    Users compare this through a channel the server does not control (in person, by voice). It is
    the only defence against the server substituting a public key, and it must visibly change if
    a peer's key ever changes.
    """
    number = await identity_service.compute_safety_number(db, user.id, peer_user_id)

    return SuccessResponse(
        data=SafetyNumberResponse(
            user_id=user.id,
            peer_user_id=peer_user_id,
            safety_number=number,
        )
    )
