# Per-user chat list state: archive and pin order

Both live on `chat_participants` (Postgres), never on `chats`: they are one member's private
arrangement of their own list and no other member ever sees them. Migration `d2b8f4a6c1e9`.

## Archive

- `chat_participants.is_archived bool not null default false`.
- `POST /chats/{chat_id}/archive` and `DELETE /chats/{chat_id}/archive`: idempotent, 403
  `ACCESS_DENIED` for a non-member. Response `{chat_id, is_archived}`.
- `is_archived` is on `ChatResponse` (list, detail, create/reopen). Archived chats are **still
  returned** by `GET /chats/`; the client groups them. Unread counts and `last_message` keep working.
- **A new incoming message does not unarchive the chat.** This is the WhatsApp "keep archived"
  behaviour, chosen deliberately. Telegram's rule (a muted archived chat stays archived, an unmuted
  one pops out) needs a per-chat mute policy the product does not have, so the simplest predictable
  rule applies: archived until the user says otherwise. The chat's unread count still grows, so the
  client should count archived unread somewhere visible (the "Archived" row) or messages go unseen.
- Archiving touches only the flag: pin, read position and unread state are preserved, so unarchiving
  restores the chat exactly as it was.
- WS event `chat_archive_changed` `{chat_id, is_archived}` goes to the acting user's own channel
  only, and only when the value actually changed.

## Pin order

Pinning is server-side (`pinned_at`, `PATCH /chats/{id}/pin`, limit 5, `409 PINNED_CHAT_LIMIT`). The
new column is `pin_position`, a 0-based order key, NULL exactly when `pinned_at` is NULL (a CHECK
enforces the pairing).

- A new pin goes to the **end** of the pinned block (Telegram behaviour; it used to be "newest on
  top"). The migration backfilled existing pins in their old display order, so nothing reshuffled.
- Unpin closes the gap behind it; reorder rewrites positions 0..n-1. Leaving or being removed from a
  pinned chat can leave a gap: positions are an ordering key, so clients must not assume
  contiguity, only sort by it.
- `GET /chats/` orders pinned chats first by `pin_position`, then the rest by activity. Messages never
  change a pinned chat's place.
- `PUT /chats/pinned-order` `{chat_ids: [...]}` replaces the whole order in one transaction under a
  per-user advisory lock (the same one pin/unpin take, so two devices cannot interleave). The list
  must be exactly the caller's pinned chats: duplicates are `400 PINNED_ORDER_INVALID`; any
  missing, extra, unknown or someone else's id is `409 PINNED_ORDER_MISMATCH` (stale view: reload and
  retry). It cannot be used to exceed the limit. Returns `{chat_ids}` in stored order.
- WS event `pinned_order_changed` `{chat_ids: [...]}` (full order, top first) goes to the acting
  user's own channel after a reorder and after any pin/unpin that changed state.
- Pinned chats that are archived keep their pin and position and still count toward the limit of 5;
  the client simply does not show them while archived, and they reappear in place on unarchive.
