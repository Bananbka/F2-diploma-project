"""Every datetime the API serialises must carry an explicit UTC offset.

Mongo hands back naive datetimes (they are UTC). Serialised as-is they have no offset, so a browser
reads them as local time and a message loaded from the server shows shifted by the user's UTC
offset while a freshly sent one does not.
"""
import datetime
import uuid

from bson import ObjectId

from app.core.timeutil import ensure_utc, make_utc_aware
from app.domains.chats.schemas.chat_schemas import ChatResponse
from app.domains.messages.schemas.messages_schemas import MessageResponse

NAIVE = datetime.datetime(2026, 11, 21, 10, 30, 0)


def _mongo_doc() -> dict:
    return {
        "_id": str(ObjectId()),
        "chat_id": uuid.uuid4(),
        "sender_id": uuid.uuid4(),
        "created_at": NAIVE,
        "edited_at": NAIVE,
        "pinned_at": NAIVE,
        "reactions": [{"user_id": uuid.uuid4(), "emoji": "x", "created_at": NAIVE}],
        "forwarded_from": {"user_id": uuid.uuid4(), "created_at": NAIVE},
    }


def test_ensure_utc_treats_naive_as_utc_and_converts_aware():
    assert ensure_utc(NAIVE) == NAIVE.replace(tzinfo=datetime.timezone.utc)
    plus2 = datetime.timezone(datetime.timedelta(hours=2))
    assert ensure_utc(NAIVE.replace(tzinfo=plus2)).hour == 8
    assert ensure_utc(None) is None


def test_message_response_serialises_every_datetime_with_an_offset():
    dumped = MessageResponse(**_mongo_doc()).model_dump(mode="json", by_alias=True)
    assert dumped["created_at"] == "2026-11-21T10:30:00Z"
    assert dumped["edited_at"] == "2026-11-21T10:30:00Z"
    assert dumped["pinned_at"] == "2026-11-21T10:30:00Z"
    assert dumped["reactions"][0]["created_at"] == "2026-11-21T10:30:00Z"
    assert dumped["forwarded_from"]["created_at"] == "2026-11-21T10:30:00Z"


def test_chat_response_last_message_is_utc():
    raw = _mongo_doc()
    chat = ChatResponse(
        id=uuid.uuid4(), chat_type="group", created_at=NAIVE, last_message=raw
    )
    dumped = chat.model_dump(mode="json")
    assert dumped["created_at"] == "2026-11-21T10:30:00Z"
    last = dumped["last_message"]
    assert last["created_at"].endswith(("Z", "+00:00"))
    assert last["reactions"][0]["created_at"].endswith(("Z", "+00:00"))


def test_make_utc_aware_leaves_other_values_alone():
    assert make_utc_aware({"a": 1, "b": [NAIVE, "s"]})["b"][1] == "s"
    assert make_utc_aware(None) is None
