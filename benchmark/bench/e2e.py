"""Client-side E2E state for one virtual user, built on the reference implementation.

Everything in here is pure (no network): callers fetch JSON from the API and hand it in, and get
back JSON payloads to send. That keeps the protocol logic unit-testable without a server and lets
the in-container seeder and the Locust users share it.

What a virtual user does is what the Angular client does (docs/crypto-spec-v1.md):

* publish one device identity (X25519 + Ed25519, bundle sealed under Argon2id);
* per chat and epoch, mint a sender chain, verify the roster (member-set commitment + every
  member's identity binding), wrap the chain key for every member device and sign the
  distribution;
* seal each message from the next chain index (AAD-bound, Ed25519-signed);
* on receipt, unwrap the grant addressed to its device, verify the distribution signature, and
  open the envelope with the sender's chain at the envelope's index.

Attachments follow spec section 4.5: AES-256-GCM with a random per-file key, `nonce || ct`
uploaded as an opaque blob, and the key carried inside the sealed message plaintext. There is no
Python reference for that part (the spec says so), so it is the only crypto implemented here.
"""

from __future__ import annotations

import json
import os
import time
import uuid
from dataclasses import dataclass, field
from typing import Any

from cryptography.hazmat.primitives.ciphers.aead import AESGCM

from bench import refcrypto as ref

WRAP_ALGORITHM = "x25519_hkdf_sha256_aes256gcm_v1"
CHAIN_ALGORITHM = "hkdf_sha256_aes256gcm_v1"
# MessageEnvelope.ct is capped at 256_000 base64url chars: about 191 KB of plaintext.
MAX_PLAINTEXT_BYTES = 190_000
# files/routers/file_routes.py MAX_FILE_SIZE. The uploaded blob is nonce(12) || ct || tag(16), so
# the largest attachment that still uploads is 28 bytes short of it.
MAX_UPLOAD_BYTES = 50 * 1024 * 1024
ATTACHMENT_OVERHEAD = 12 + 16


class RosterVerificationError(Exception):
    """The roster does not match its stored commitment, or a binding signature is invalid."""


class KeyUnavailable(Exception):
    """No usable grant for this envelope's sender key (yet)."""


@dataclass
class DeviceKeys:
    """One account's device identity, with private halves kept client-side."""

    user_id: uuid.UUID
    device_id: uuid.UUID
    bundle: ref.IdentityBundle

    @classmethod
    def generate(cls, user_id: uuid.UUID) -> DeviceKeys:
        device_id = uuid.uuid4()
        # No prekey: the test helpers and the shipped client wrap grants to the identity key
        # (see CLAUDE.md "Known broken areas"), so the roster must not advertise one.
        bundle = ref.generate_identity(user_id, device_id, with_prekey=False)
        return cls(user_id=user_id, device_id=device_id, bundle=bundle)

    def to_json(self) -> dict[str, str]:
        b = self.bundle
        return {
            "user_id": str(self.user_id),
            "device_id": str(self.device_id),
            "signing_private": ref.b64u_encode(b.signing_private),
            "signing_public": ref.b64u_encode(b.signing_public),
            "identity_private": ref.b64u_encode(b.identity_private),
            "identity_public": ref.b64u_encode(b.identity_public),
            "identity_key_signature": ref.b64u_encode(b.identity_key_signature),
        }

    @classmethod
    def from_json(cls, data: dict[str, str]) -> DeviceKeys:
        bundle = ref.IdentityBundle(
            signing_private=ref.b64u_decode(data["signing_private"]),
            signing_public=ref.b64u_decode(data["signing_public"]),
            identity_private=ref.b64u_decode(data["identity_private"]),
            identity_public=ref.b64u_decode(data["identity_public"]),
            identity_key_signature=ref.b64u_decode(data["identity_key_signature"]),
        )
        return cls(
            user_id=uuid.UUID(data["user_id"]),
            device_id=uuid.UUID(data["device_id"]),
            bundle=bundle,
        )


def identity_publish_payload(keys: DeviceKeys, password: str) -> dict[str, Any]:
    """Body for `POST /crypto/identity`. Costs one Argon2id derivation (64 MiB, t=3)."""
    wrapped, kdf = ref.wrap_private_bundle(keys.bundle, password)
    return {
        "device_id": str(keys.device_id),
        "display_name": "bench",
        "identity_public_key": ref.b64u_encode(keys.bundle.identity_public),
        "signing_public_key": ref.b64u_encode(keys.bundle.signing_public),
        "identity_key_signature": ref.b64u_encode(keys.bundle.identity_key_signature),
        "encrypted_private_bundle": wrapped,
        "kdf_params": kdf,
    }


def verify_roster(roster: dict[str, Any]) -> None:
    """What the client checks before wrapping anything (crypto-spec "member-set verification")."""
    members = roster["members"]
    if ref.compute_member_set_hash(members) != roster["member_set_hash"]:
        raise RosterVerificationError("member_set_hash does not match the roster")
    for m in members:
        ok = ref.verify_identity_binding(
            uuid.UUID(m["user_id"]),
            uuid.UUID(m["device_id"]),
            ref.b64u_decode(m["identity_public_key"]),
            ref.b64u_decode(m["signing_public_key"]),
            ref.b64u_decode(m["identity_key_signature"]),
        )
        if not ok:
            raise RosterVerificationError(f"identity binding invalid for device {m['device_id']}")


@dataclass
class OutboundChain:
    chat_id: uuid.UUID
    epoch: int
    sender_key_id: uuid.UUID
    chain: ref.SenderChain
    chain_identity: ref.IdentityBundle


def build_sender_key_upload(
    keys: DeviceKeys,
    chat_id: uuid.UUID,
    roster: dict[str, Any],
    *,
    verify: bool = True,
) -> tuple[OutboundChain, dict[str, Any]]:
    """Mint a chain for the roster's epoch and the body for `POST .../epochs/{e}/sender-keys`."""
    if verify:
        verify_roster(roster)
    epoch = int(roster["current_epoch"])
    chain_key = ref.generate_chain_key()
    sender_key_id = uuid.uuid4()
    chain_identity = ref.generate_identity(keys.user_id, keys.device_id, with_prekey=False)

    grants = []
    for member in roster["members"]:
        recipient_pub = ref.b64u_decode(
            member.get("signed_prekey_public") or member["identity_public_key"]
        )
        eph, wrapped = ref.wrap_chain_key(
            chain_key=chain_key,
            chain_start_index=0,
            recipient_public=recipient_pub,
            chat_id=chat_id,
            epoch=epoch,
            sender_key_id=sender_key_id,
            sender_device_id=keys.device_id,
            recipient_device_id=uuid.UUID(member["device_id"]),
        )
        grants.append(
            {
                "recipient_device_id": member["device_id"],
                "wrap_algorithm": WRAP_ALGORITHM,
                "ephemeral_public_key": eph,
                "wrapped_chain_key": wrapped,
            }
        )

    signature = ref.sign_distribution(
        identity_signing_private=keys.bundle.signing_private,
        chat_id=chat_id,
        epoch=epoch,
        sender_key_id=sender_key_id,
        chain_signing_public=chain_identity.signing_public,
        chain_start_index=0,
    )
    payload = {
        "sender_device_id": str(keys.device_id),
        "sender_key_id": str(sender_key_id),
        "algorithm": CHAIN_ALGORITHM,
        "signing_public_key": ref.b64u_encode(chain_identity.signing_public),
        "chain_start_index": 0,
        "signature": ref.b64u_encode(signature),
        "grants": grants,
    }
    outbound = OutboundChain(
        chat_id=chat_id,
        epoch=epoch,
        sender_key_id=sender_key_id,
        chain=ref.SenderChain(chain_key),
        chain_identity=chain_identity,
    )
    return outbound, payload


def seal(outbound: OutboundChain, sender_id: uuid.UUID, plaintext: bytes) -> dict[str, Any]:
    """One envelope from the next chain index. Never re-seal at an old index."""
    mk, nonce, idx = outbound.chain.next_message_key()
    return ref.seal_message(
        message_key=mk,
        nonce=nonce,
        signing_private=outbound.chain_identity.signing_private,
        chat_id=outbound.chat_id,
        epoch=outbound.epoch,
        sender_id=sender_id,
        sender_key_id=outbound.sender_key_id,
        chain_index=idx,
        plaintext=plaintext,
    )


@dataclass
class _Inbound:
    chain: ref.ReceiverChain
    signing_public: bytes
    sender_user_id: uuid.UUID


@dataclass
class InboundKeys:
    """Receiver chains this device has unwrapped, keyed by (chat_id, sender_key_id)."""

    keys: DeviceKeys
    chains: dict[tuple[uuid.UUID, uuid.UUID], _Inbound] = field(default_factory=dict)

    def has(self, chat_id: uuid.UUID, sender_key_id: uuid.UUID) -> bool:
        return (chat_id, sender_key_id) in self.chains

    def ingest(
        self,
        chat_id: uuid.UUID,
        keys_response: dict[str, Any],
        identity_signing_publics: dict[uuid.UUID, bytes] | None = None,
    ) -> int:
        """Unwrap every new grant in a `GET /crypto/chats/{id}/keys` response. Returns how many.

        `identity_signing_publics` maps sender device id to its long-term signing key (from the
        roster); when given, each distribution signature is verified before the chain is trusted,
        as the client does.
        """
        added = 0
        for dist in keys_response.get("distributions", []):
            grant = dist.get("grant")
            skid = uuid.UUID(dist["sender_key_id"])
            if grant is None or (chat_id, skid) in self.chains:
                continue
            sender_device = uuid.UUID(dist["sender_device_id"])
            chain_signing_public = ref.b64u_decode(dist["signing_public_key"])
            if identity_signing_publics is not None:
                identity_pub = identity_signing_publics.get(sender_device)
                if identity_pub is None or not ref.verify_distribution(
                    identity_signing_public=identity_pub,
                    signature=ref.b64u_decode(dist["signature"]),
                    chat_id=chat_id,
                    epoch=dist["epoch"],
                    sender_key_id=skid,
                    chain_signing_public=chain_signing_public,
                    chain_start_index=dist["chain_start_index"],
                ):
                    continue
            chain_key, start = ref.unwrap_chain_key(
                wrapped=grant["wrapped_chain_key"],
                ephemeral_public=grant["ephemeral_public_key"],
                recipient_private=self.keys.bundle.identity_private,
                chat_id=chat_id,
                epoch=dist["epoch"],
                sender_key_id=skid,
                sender_device_id=sender_device,
                recipient_device_id=self.keys.device_id,
            )
            self.chains[(chat_id, skid)] = _Inbound(
                chain=ref.ReceiverChain(chain_key, start),
                signing_public=chain_signing_public,
                sender_user_id=uuid.UUID(dist["sender_user_id"]),
            )
            added += 1
        return added

    def open(self, chat_id: uuid.UUID, sender_id: uuid.UUID, envelope: dict[str, Any]) -> bytes:
        entry = self.chains.get((chat_id, uuid.UUID(str(envelope["skid"]))))
        if entry is None:
            raise KeyUnavailable(f"no grant for skid {envelope['skid']}")
        try:
            mk, _nonce = entry.chain.message_key_for(int(envelope["idx"]))
        except ValueError as exc:  # consumed index (duplicate delivery) or too far ahead
            raise KeyUnavailable(str(exc)) from exc
        return ref.open_message(
            message_key=mk,
            envelope=envelope,
            chat_id=chat_id,
            sender_id=sender_id,
            signing_public=entry.signing_public,
        )


def roster_signing_publics(roster: dict[str, Any]) -> dict[uuid.UUID, bytes]:
    return {
        uuid.UUID(m["device_id"]): ref.b64u_decode(m["signing_public_key"])
        for m in roster["members"]
    }


# --- plaintext ----------------------------------------------------------------------------------

def make_plaintext(
    size: int,
    *,
    sent_at: float | None = None,
    attachment_keys: list[dict[str, str]] | None = None,
) -> bytes:
    """A client-shaped plaintext (`{"text", "attachmentKeys"}`) padded to about `size` bytes.

    The send timestamp travels *inside* the sealed plaintext, so the recipient's delivery latency
    is measured after a real decrypt, and works across Locust worker processes on one machine.
    """
    size = max(0, min(size, MAX_PLAINTEXT_BYTES))
    doc: dict[str, Any] = {"text": "", "bench": {"t": sent_at if sent_at is not None else time.time()}}
    if attachment_keys:
        doc["attachmentKeys"] = attachment_keys
    base = len(json.dumps(doc, separators=(",", ":")).encode())
    doc["text"] = "x" * max(0, size - base)
    return json.dumps(doc, separators=(",", ":")).encode()


def parse_plaintext(raw: bytes) -> dict[str, Any]:
    return json.loads(raw.decode("utf-8"))


# --- attachments (crypto-spec 4.5) --------------------------------------------------------------

def encrypt_attachment(data: bytes) -> tuple[bytes, str]:
    key = AESGCM.generate_key(bit_length=256)
    nonce = os.urandom(12)
    return nonce + AESGCM(key).encrypt(nonce, data, None), ref.b64u_encode(key)


def decrypt_attachment(blob: bytes, key_b64: str) -> bytes:
    return AESGCM(ref.b64u_decode(key_b64)).decrypt(blob[:12], blob[12:], None)
