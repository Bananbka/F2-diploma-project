from motor.motor_asyncio import AsyncIOMotorClient

from app.core.config import settings


class MongoClient:
    client: AsyncIOMotorClient = None
    db = None


mongo_client = MongoClient()


async def connect_to_mongo():
    mongo_client.client = AsyncIOMotorClient(
        settings.MONGO_URL, uuidRepresentation="standard"
    )
    mongo_client.db = mongo_client.client[settings.MONGO_DB_NAME]
    print("Connected to MongoDB via Motor (Pure).")

    await ensure_indexes()


async def ensure_indexes():
    """Create the indexes the message read paths depend on. create_index is idempotent."""
    messages = mongo_client.db["messages"]

    # get_chat_messages (find by chat_id, sort _id desc) and the chat-list aggregation.
    await messages.create_index([("chat_id", 1), ("_id", -1)], name="ix_chat_id_id")

    # delete_message and the account-deletion purge check whether a blob is still referenced by
    # any other message (across all chats) before reaping it from the object store.
    await messages.create_index(
        [("attachments.url", 1)], name="ix_attachment_url", sparse=True
    )

    # _authorize_attachments asks whether an object is already referenced by a message in any of
    # the sender's chats, which is what allows forwarding without allowing replay.
    await messages.create_index(
        [("chat_id", 1), ("attachments.url", 1)],
        name="ix_chat_attachment_url",
        sparse=True,
    )

    # Send idempotency. Partial, because most documents (and every legacy one) carry no
    # client_message_id and must not collide on a missing value; `binData` is how a standard-
    # representation UUID is stored.
    await messages.create_index(
        [("chat_id", 1), ("sender_id", 1), ("client_message_id", 1)],
        name="ux_chat_sender_client_msg",
        unique=True,
        partialFilterExpression={"client_message_id": {"$type": "binData"}},
    )

    # get_poll_votes: control messages of one poll, newest first. Partial, since control messages
    # are a small fraction of the collection.
    await messages.create_index(
        [("chat_id", 1), ("poll_message_id", 1), ("_id", -1)],
        name="ix_chat_poll_id",
        partialFilterExpression={"is_control": True},
    )

    # Account deletion removes a user's reactions and pin attributions in every chat, including
    # ones they left long ago, so both are looked up by user rather than by chat.
    await messages.create_index([("reactions.user_id", 1)], name="ix_reaction_user", sparse=True)
    await messages.create_index(
        [("pinned_by", 1)],
        name="ix_pinned_by",
        partialFilterExpression={"pinned_by": {"$type": "binData"}},
    )
    # The purge of a deleted account's messages finds them by sender.
    await messages.create_index([("sender_id", 1), ("chat_id", 1)], name="ix_sender_chat")

    audit_log = mongo_client.db["security_audit"]

    # The two ways an audit log is ever read: everything about one account, and everything in a
    # window. Both are investigation-time queries, so they only need to be possible, not fast.
    await audit_log.create_index(
        [("user_id", 1), ("created_at", -1)], name="ix_audit_user_time"
    )
    await audit_log.create_index([("created_at", -1)], name="ix_audit_time")
    await audit_log.create_index(
        [("event", 1), ("created_at", -1)], name="ix_audit_event_time"
    )

    print("MongoDB indexes ensured.")


async def close_mongo_connection():
    if mongo_client.client:
        mongo_client.client.close()
    print("MongoDB connection closed.")


def get_mongo_db():
    return mongo_client.db
