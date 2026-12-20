# GDPR implementation plan (contract between backend and client)

Branch `feat/gdpr-full`. Follows `docs/gdpr-audit.md`. Approved design: the Design canvas
"Mess&Gags – GDPR: screen design" (source files in the session scratchpad, see the task briefs).
All user-facing text is English.

Out of scope for this branch (needs deployment or protocol decisions, stays in `tech-debt.md`):
TLS, replacing password-on-the-wire with PAKE, encryption at rest and backups, moving attachment
metadata into the encrypted payload, message retention periods, the legal texts that need real
names ([CONTROLLER], [CONTACT EMAIL], [AUTHORITY]) which stay visible placeholders.

## Constants

- `TERMS_VERSION = "1.0"` – `Settings.TERMS_VERSION` on the server, `LEGAL_VERSION` in
  `front/core/legal/legal-version.ts`. They must be equal. Effective date shown to users: 20 Dec 2026.
- Minimum age confirmed at registration: 16.

## Database (one Alembic migration, full upgrade/downgrade cycle tested)

`users`:

- `phone_number` becomes nullable (unique stays; several NULLs are fine). Everything that reads it
  must tolerate `None` (public projection, contact lookup, deletion tombstone, export).
- `terms_version` `String(16)` null, `terms_accepted_at` timestamptz null, `age_confirmed_at` timestamptz null.
- `privacy_settings` JSONB null. NULL means defaults:
  `{"show_online": true, "show_typing": true, "send_read_receipts": true, "find_by_phone": false}`.

New table `user_blocks`: `blocker_id` UUID FK users, `blocked_id` UUID FK users, `created_at`,
primary key `(blocker_id, blocked_id)`, check `blocker_id <> blocked_id`, index on `blocked_id`.
Import the model in `alembic/env.py` through the existing wildcard.

## HTTP API (all responses `SuccessResponse[T]`, errors `AppException`)

### Registration (`POST /auth/register`)

Body gains `confirm_age: bool` (must be `true`) and `accepted_terms_version: str` (must equal
`TERMS_VERSION`, else 400 `TERMS_VERSION_MISMATCH`; missing/false age is 400 `AGE_NOT_CONFIRMED`).
`phone_number` becomes optional (null/absent allowed). Stores `terms_version`, `terms_accepted_at`,
`age_confirmed_at`. Writes an audit event `terms_accepted`.

### Profile (`/profile`)

- `GET /profile/me` gains `terms_version`, `terms_accepted_at` (nullable). `phone_number` may be null.
- `POST /profile/terms` `{version}` records acceptance for an existing account (same validation).
- `GET /profile/privacy` → `{show_online, show_typing, send_read_receipts, find_by_phone}` (defaults filled).
- `PATCH /profile/privacy` partial update of the same four booleans (`extra=forbid`). Audit event.
- `POST /profile/email/change-request` `{new_email, password}` → 204-style success, sends a 6-digit
  code to the NEW address (OTP via the existing OTP/HMAC and encrypted mail payload machinery,
  10 minute expiry, rate limited per user). Errors: wrong password 401/400 as elsewhere,
  `EMAIL_TAKEN` 409 (do not reveal whether an address exists beyond what registration already reveals).
- `POST /profile/email/change-confirm` `{code}` → updates `email`, keeps `is_verified=true`, audit
  event `email_changed` (metadata only, no addresses in clear: store a keyed hash like other audit
  usernames), 400 `INVALID_OTP` otherwise. The old address keeps working until this succeeds.
- `PUT /profile/phone` `{phone_number: str | null, password}` sets or removes the phone (E.164 as
  registration validates it). Unique conflict → 409 `PHONE_TAKEN`. Audit event `phone_changed`.
- `POST /profile/export` `{password}` → JSON document (see Export). Rate limited (3/hour/user).
- `DELETE /profile` body gains `delete_messages: bool = false` (see Deletion).

### Directory

- `POST /users/lookup` phone queries succeed only when the target has `find_by_phone: true`;
  otherwise 404 `USER_NOT_FOUND` (same as unknown). Username lookups unchanged.
- `GET /users/search` requires at least 3 characters (422/400 otherwise); the response carries no bio.
  `POST /users/batch` is capped at 100 ids.
- Never return unverified, deleted or inactive accounts (already true; keep it).

### Blocking

- `POST /users/block` `{user_id}` idempotent; `DELETE /users/block/{user_id}` idempotent;
  `GET /users/blocked` → list of public profiles `{id, full_name, username, avatar_url}`.
- Effects (exactly these): a blocked user cannot create a private chat with the blocker (403
  `CHAT_NOT_ALLOWED`, same error either direction so it does not reveal who blocked), and the blocker's
  online/offline/typing events are never delivered to the blocked user. Existing chats and messages
  are untouched. Account deletion removes block rows in both directions.

### Presence, typing, read receipts (WebSocket fan-out)

Reciprocal by design: an event of kind K from user A reaches user B only if A has K enabled
**and** B has K enabled (K = online status, typing, read receipts) and B has not been blocked by A.
`MESSAGE_READ` still updates the reader's own `last_read_message_id` and unread counts regardless;
only the outgoing broadcast is filtered. Presence key `status:<id>` must carry a TTL and be removed
on account deletion. Settings are read from Postgres/Redis cache per publish; keep the hot path cheap.

### Export document (`POST /profile/export`)

```text
{
  "exported_at": iso, "format_version": 1,
  "account": {id, full_name, username, email, phone_number|null, bio, avatar_url, created_at,
              terms_version, terms_accepted_at, age_confirmed_at},
  "privacy_settings": {...}, "appearance": {...} | null,
  "contacts": [{user_id, username, alias}], "folders": [{name, icon, chat_ids}],
  "blocked": [{id, username}],
  "devices": [{device_id, created_at, revoked_at|null, ...non-secret metadata}],
  "memberships": [{chat_id, type, title, role, joined_at}],
  "sign_in_history": [{at, event, ip}]   // from security_audit for this user, last 365 days
}
```

No key material, no password hashes, no other people's private data beyond what the user already
sees (usernames of their own contacts). Messages and attachments are NOT in this document: the client
reads its own chat history through the normal message endpoints and decrypts it locally.

### Deletion (`DELETE /profile`)

Existing behaviour plus:

- `delete_messages=false` (default): messages stay, shown as "Deleted user" (unchanged).
- `delete_messages=true`: a Celery task (idempotent, retried, survives restarts, logged without
  content) deletes every message the user sent in every chat, including channel posts and their
  attachment objects, then publishes a new WS event `messages_purged {chat_id, sender_id}` to the
  chats' participants and refreshes `last_message`. The HTTP response returns immediately.
- Closes the audit gaps: clear `chat_appearance`; remove reactions and pins in **all** chats, not only
  current ones; delete `login_failed`-style audit rows that name the account; retry storage cleanup
  from a recurring task instead of a one-shot; delete `status:<id>`; delete block rows and privacy settings.

### Retention tasks (Celery beat, baked image: rebuild celery-worker and celery-beat)

Add periodic tasks for: expired invite links (older than 30 days past expiry), revoked devices older
than 90 days (keep what message verification needs: coordinate with `docs/crypto-spec-v1.md`; if a row
is still referenced by grants/distributions, keep it and say so in the final report).

## Client

Routes (public, no auth guard): `/privacy`, `/terms`. Register shows the age and terms checkboxes and
sends `confirm_age` and `accepted_terms_version`. Login and register footers link to both pages.
Settings → Privacy & data per the design: Your data (download, privacy notice with accepted date),
What others can see (3 switches), Who can find you (phone lookup switch), Contact details (email
change dialog, phone add/change/remove), Maps (local "load automatically" switch, default off,
stored in localStorage, per device), Blocked (list + unblock), This browser (forget), Danger zone
(delete with the message choice and the "forget this browser" checkbox). A "Block" action is added
to the user menu in chat info for private chats. Existing accounts with no accepted terms see a
dismissible prompt in Privacy & data (calls `POST /profile/terms`).

"Forget this browser" clears `ns.trusted_peers`, `ns.private_peers`, `ns.encrypted_chats`,
`ns.refusals`, recent emoji/stickers and any other `ns.*` / `mg.*` key except the theme, then reloads
state. Account deletion always clears them for that user. Logout offers the same as an unchecked box.

Download my data: password dialog → `POST /profile/export` → the client then reads its own messages
chat by chat, decrypts them locally, downloads and decrypts its own attachments, and builds a ZIP
(a small stored-only writer, no dependency) with `account.json`, `chats/<id>.json` and
`attachments/`. Progress per stage as in the design; messages it cannot decrypt are listed as such
in the file; cancellable; nothing is sent to the server except the export request.

Map previews: when the setting is off, a received location shows a tap-to-load placeholder and fetches
no tiles until tapped.

WebSocket: handle `messages_purged` by removing that sender's messages from the open chat.

## Live session test (after both halves land; real stack, Playwright in Chrome)

Run against `docker compose up -d --build` from `src/`, with a script kept outside the repo unless the
owner asks to keep it. Short access-token lifetime for the run only. Scenarios, each with the cookie
and server evidence (status codes, Redis keys), not just a screenshot:

1. Two isolated browser contexts signed in as the same user; both work; both listed under Devices.
2. Access token expires while the app is open: silent refresh, no logout, WebSocket reconnects.
3. Logout in A: A's old access and refresh cookies get 401; B is unaffected.
4. Change password in A: B is signed out (HTTP 401 and WebSocket closed); pre-change refresh token rejected.
5. Reset password: every session ends, every device is revoked.
6. Revoke a device in Settings → Devices: what that session can still do (read, send, decrypt) is recorded.
7. Delete account: all sessions end; nothing reachable with old cookies.
8. Two tabs, one browser: logout or lock in one tab; what the other does.
9. Reload while signed in: the key store asks for the password again (unlock), the session itself survives.
10. Idle behaviour: no auto-lock exists (audit); record it.
11. Cookie flags (HttpOnly, SameSite, Secure, Path), Origin check on state-changing requests.
12. Blocked or deactivated user with a live session; presence/typing filtered per the new privacy settings.

Output: a pass/fail table with evidence, plus every bug found, each with a reproduction.
