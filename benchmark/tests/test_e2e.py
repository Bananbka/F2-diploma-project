"""The virtual users' crypto, checked against the reference implementation with no network.

Every envelope is verified with `verify_envelope_signature`, the exact function the server's
`_validate_envelope` calls, and every distribution with `verify_distribution`; recipients unwrap
their grants and open the envelopes as the Angular client would.
"""

import json
import uuid

import pytest

from bench import e2e
from bench import refcrypto as ref


def _roster(members: list[e2e.DeviceKeys], epoch: int = 1) -> dict:
    entries = [
        {
            "user_id": str(m.user_id),
            "device_id": str(m.device_id),
            "identity_key_id": str(uuid.uuid4()),
            "identity_public_key": ref.b64u_encode(m.bundle.identity_public),
            "signing_public_key": ref.b64u_encode(m.bundle.signing_public),
            "identity_key_signature": ref.b64u_encode(m.bundle.identity_key_signature),
            "signed_prekey_public": None,
            "signed_prekey_signature": None,
        }
        for m in members
    ]
    return {"chat_id": str(uuid.uuid4()), "current_epoch": epoch,
            "member_set_hash": ref.compute_member_set_hash(entries), "members": entries}


def _keys_response(sender: e2e.DeviceKeys, upload: dict, epoch: int, recipient: e2e.DeviceKeys) -> dict:
    """What GET /crypto/chats/{id}/keys returns to `recipient` after `sender` published `upload`."""
    grant = next(g for g in upload["grants"] if g["recipient_device_id"] == str(recipient.device_id))
    return {"current_epoch": epoch, "distributions": [{
        "distribution_id": str(uuid.uuid4()), "epoch": epoch,
        "sender_user_id": str(sender.user_id), "sender_device_id": str(sender.device_id),
        "sender_key_id": upload["sender_key_id"], "algorithm": upload["algorithm"],
        "signing_public_key": upload["signing_public_key"],
        "chain_start_index": upload["chain_start_index"], "signature": upload["signature"],
        "grant": {"recipient_device_id": grant["recipient_device_id"], "recipient_identity_key_id": str(uuid.uuid4()),
                  "wrap_algorithm": grant["wrap_algorithm"], "ephemeral_public_key": grant["ephemeral_public_key"],
                  "wrapped_chain_key": grant["wrapped_chain_key"]},
    }]}


@pytest.fixture
def group():
    return [e2e.DeviceKeys.generate(uuid.uuid4()) for _ in range(4)]


def test_group_round_trip_passes_server_checks(group):
    sender, recipients = group[0], group[1:]
    chat_id = uuid.uuid4()
    roster = _roster(group, epoch=3)
    outbound, upload = e2e.build_sender_key_upload(sender, chat_id, roster)

    assert outbound.epoch == 3
    assert len(upload["grants"]) == len(group)  # one per member device, the sender included
    assert upload["algorithm"] == "hkdf_sha256_aes256gcm_v1"
    # What publish_sender_key checks: the chain key is vouched for by the sender's identity key.
    assert ref.verify_distribution(
        identity_signing_public=sender.bundle.signing_public,
        signature=ref.b64u_decode(upload["signature"]), chat_id=chat_id, epoch=3,
        sender_key_id=uuid.UUID(upload["sender_key_id"]),
        chain_signing_public=ref.b64u_decode(upload["signing_public_key"]), chain_start_index=0,
    )

    envelopes = []
    for i in range(5):
        pt = e2e.make_plaintext(100, sent_at=1000.0 + i)
        env = e2e.seal(outbound, sender.user_id, pt)
        # The server's only integrity check on send (messages_service._validate_envelope).
        assert ref.verify_envelope_signature(
            envelope=env, signing_public=ref.b64u_decode(upload["signing_public_key"]),
            chat_id=chat_id, sender_id=sender.user_id,
        )
        assert env["epoch"] == 3 and env["idx"] == i and env["skid"] == upload["sender_key_id"]
        envelopes.append(env)

    signing = e2e.roster_signing_publics(roster)
    for r in recipients:
        inbound = e2e.InboundKeys(r)
        assert inbound.ingest(chat_id, _keys_response(sender, upload, 3, r), signing) == 1
        # Out of order delivery still opens (skipped keys are retained by ReceiverChain).
        for env in (envelopes[1], envelopes[0], *envelopes[2:]):
            doc = e2e.parse_plaintext(inbound.open(chat_id, sender.user_id, env))
            assert doc["bench"]["t"] == 1000.0 + env["idx"]


def test_server_rejects_what_it_should(group):
    sender = group[0]
    chat_id = uuid.uuid4()
    outbound, upload = e2e.build_sender_key_upload(sender, chat_id, _roster(group))
    env = e2e.seal(outbound, sender.user_id, b"x")
    pub = ref.b64u_decode(upload["signing_public_key"])
    # Sender relabelled, chat swapped, index shifted: all must fail the AAD-bound signature.
    assert not ref.verify_envelope_signature(envelope=env, signing_public=pub, chat_id=chat_id, sender_id=group[1].user_id)
    assert not ref.verify_envelope_signature(envelope=env, signing_public=pub, chat_id=uuid.uuid4(), sender_id=sender.user_id)
    assert not ref.verify_envelope_signature(envelope={**env, "idx": env["idx"] + 1}, signing_public=pub,
                                             chat_id=chat_id, sender_id=sender.user_id)


def test_roster_tampering_is_refused(group):
    roster = _roster(group)
    ghost = e2e.DeviceKeys.generate(uuid.uuid4())
    tampered = json.loads(json.dumps(roster))
    tampered["members"][1]["identity_public_key"] = ref.b64u_encode(ghost.bundle.identity_public)
    with pytest.raises(e2e.RosterVerificationError):
        e2e.build_sender_key_upload(group[0], uuid.uuid4(), tampered)
    # Same substitution with the commitment recomputed: the binding signature still catches it.
    tampered["member_set_hash"] = ref.compute_member_set_hash(tampered["members"])
    with pytest.raises(e2e.RosterVerificationError):
        e2e.build_sender_key_upload(group[0], uuid.uuid4(), tampered)


def test_distribution_with_forged_signature_is_not_trusted(group):
    sender, recipient = group[0], group[1]
    chat_id = uuid.uuid4()
    roster = _roster(group)
    _, upload = e2e.build_sender_key_upload(sender, chat_id, roster)
    keys = _keys_response(sender, upload, 1, recipient)
    keys["distributions"][0]["signature"] = upload["signature"][:-4] + "AAAA"
    inbound = e2e.InboundKeys(recipient)
    assert inbound.ingest(chat_id, keys, e2e.roster_signing_publics(roster)) == 0


def test_duplicate_delivery_is_reported_not_crashing(group):
    sender, recipient = group[0], group[1]
    chat_id = uuid.uuid4()
    roster = _roster(group)
    outbound, upload = e2e.build_sender_key_upload(sender, chat_id, roster)
    env = e2e.seal(outbound, sender.user_id, b"hi")
    inbound = e2e.InboundKeys(recipient)
    inbound.ingest(chat_id, _keys_response(sender, upload, 1, recipient))
    assert inbound.open(chat_id, sender.user_id, env) == b"hi"
    with pytest.raises(e2e.KeyUnavailable):
        inbound.open(chat_id, sender.user_id, env)


@pytest.mark.parametrize("size", [100, 4096, 65536])
def test_payload_sizes_fit_the_envelope_schema(group, size):
    outbound, _ = e2e.build_sender_key_upload(group[0], uuid.uuid4(), _roster(group))
    pt = e2e.make_plaintext(size, sent_at=1.0)
    assert abs(len(pt) - size) <= 64 or size < 64
    env = e2e.seal(outbound, group[0].user_id, pt)
    # MessageEnvelope limits in messages_schemas.py
    assert len(env["ct"]) <= 256_000 and len(env["n"]) <= 32 and len(env["sig"]) <= 128
    assert env["alg"] == "A256GCM-SK1" and env["v"] == 1


def test_identity_payload_and_key_serialisation(group):
    keys = group[0]
    restored = e2e.DeviceKeys.from_json(json.loads(json.dumps(keys.to_json())))
    assert restored.bundle.signing_private == keys.bundle.signing_private
    assert restored.bundle.identity_private == keys.bundle.identity_private
    payload = e2e.identity_publish_payload(keys, "BenchPassw0rd!")
    assert payload["kdf_params"]["kdf"] == "argon2id"
    assert payload["kdf_params"]["m"] >= 19456 and payload["kdf_params"]["t"] >= 2  # server minimums
    assert ref.verify_identity_binding(
        keys.user_id, keys.device_id, ref.b64u_decode(payload["identity_public_key"]),
        ref.b64u_decode(payload["signing_public_key"]), ref.b64u_decode(payload["identity_key_signature"]),
    )


def test_attachment_round_trip():
    data = b"\x00\x01" * 50_000
    blob, key = e2e.encrypt_attachment(data)
    assert blob != data and len(blob) == len(data) + 12 + 16
    assert e2e.decrypt_attachment(blob, key) == data
    pt = e2e.parse_plaintext(e2e.make_plaintext(200, sent_at=5.0, attachment_keys=[{"url": "u", "key": key}]))
    assert pt["attachmentKeys"][0]["key"] == key


def test_reference_is_imported_not_copied():
    import app.domains.crypto.reference.envelope as real

    assert ref.seal_message is real.seal_message
    assert "src" in real.__file__ and "api" in real.__file__
