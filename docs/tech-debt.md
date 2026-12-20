# Known debt

What is deliberately unfinished, and why. Kept separate from `CLAUDE.md`'s *Known broken areas*,
which describes things that are actively wrong; everything here is a decision, not a defect.

The point of writing these down is that a thesis is judged partly on knowing what you did not
build. An honest list is stronger than an implied claim of completeness.

---

## 1. No TLS

nginx listens on `:80` only. Every security header is in place and the HSTS line is written and
commented out in `src/front/security-headers.conf`.

**Why not done.** It needs a domain and certificates, which is a deployment decision rather than a
code change. Enabling HSTS before certificates exist would lock users out of a working
deployment, and sending it over plain HTTP is ignored by browsers anyway.

**What it costs today.** Cookies carry `Secure` only when `COOKIE_SECURE` is on, which local
development turns off. Over plain HTTP the transport is readable – the *message* contents are not,
because they are sealed client-side, but metadata, cookies and the wrapped key bundle are.

**To close it.** Terminate TLS at nginx, set `COOKIE_SECURE=true`, uncomment the HSTS line.
An afternoon once a certificate exists.

---

## 2. Offline delivery – replaced by a minimal event stream

The proposal names a "координатор черг асинхронної доставки для тимчасово відключених пристроїв".
This is now met in a deliberately minimal form, not as a full queue.

**What exists.** Every durable event (messages, edits, deletions, chat, membership and epoch events)
is written to a per-user Redis Stream, kept for 7 days and bounded in length, and still published
live. Each durable event carries a `stream_id`. The client remembers the highest one in memory and
reconnects with `/ws?cursor=<id>`; the server replays what came after it. If the cursor is too old
or unknown, the server sends `resync_required` (with the cursor to resume from, or none) and the
client reloads the chat list and open conversation over HTTP. A plain reconnect still reloads over
HTTP as well, as a safety net, because replay is bounded. Typing, presence and read receipts are not
stored.

**What is still not guaranteed.** There is no acknowledgement, no consumer group, no server-side
dedup and no redelivery guarantee. The cursor lives in memory, so a page reload starts without one
and falls back to HTTP. Replay recovers missed events within the retention window and length limit;
it is not confirmed delivery. The client deduplicates by message id and orders by ObjectId, so what
the user sees is correct and ordered, but that remains reconciliation at the edge. The wording
"гарантія дедуплікації та збереження порядку доставки" should stay measured accordingly.

**Обмеження потоку та зберігання (серверна частина).** Події живуть в окремому Redis
(`redis-events`: `allkeys-lru`, 256 МБ, без RDB/AOF, не публікується на хост), а не в основному,
де лежать відкликані токени. TTL 7 днів і до ~200 подій на користувача (не 30 днів, як у backlog),
див. `docs/event-queue-plan.md`. Події лише в пам'яті: витіснення або перезапуск стирає потоки, і
клієнт отримує `resync_required`. Подія понад 32 КБ або така, що Redis не зміг записати,
публікується лише наживо, а для користувача ставиться маркер `stream-gap:{id}`; клієнт із
курсором не новішим за маркер отримує `resync_required` з причиною `stream_gap` (надвелика подія
свідомо дає перезавантаження). Записи потоку містять ті самі конверти, що й живі події (шифротекст
і метадані чату, без відкритого тексту). **Зберігання.** Під час видалення облікового запису потік
і маркер самого користувача видаляються, але записи про нього в потоках інших учасників
вибірково видалити не можна, і видалення повідомлення не виконує `XDEL` для вже поставлених у
чергу копій: вони зникають за TTL, витісненням або перезапуском, не довше 7 днів, і ніколи не
потрапляють на диск. **Часткова відмова:** розсилання пакетами по 500 без транзакції, тож збій
посередині лишає частину отримувачів без події без окремого сигналу (лише журнал); вони
наздоганяють HTTP-перезавантаженням. **Неоднорідність:** збій розсилання після збереження
журналюється й не змінює відповідь лише для маршрутів повідомлень (TB-20); маршрути чатів,
учасників, криптографії та профілю на збій публікації, як і раніше, повертають 5xx після вже
виконаної зміни.

---

## 3. Signed-prekey rotation – closed

`PUT /crypto/identity/prekey` used to return 410 unconditionally. See *Known broken areas* in
`CLAUDE.md` for the incident this closes – that note is itself stale now and should be removed or
updated the next time `CLAUDE.md` is touched.

**Short version of the original problem.** Grants are wrapped to
`signed_prekey_public ?? identity_public_key`, but the prekey's private half had nowhere to live:
the bundle was sealed under an Argon2id key derived from the password, and the password is not
retained after unlock. A device that published a prekey made every grant addressed to it
unopenable.

**What changed, server side.** The sealed private bundle now carries an optional `prekey_private`
alongside `signing_private`/`identity_private` (`docs/crypto-spec-v1.md` §2.2), generated at
registration by the reference implementation so it is available immediately after unlock with no
extra password prompt. `PUT /crypto/identity/prekey` (§2.1.2) now actually rotates: it verifies the
new prekey's signature against the device's on-record signing key, then writes the new public
prekey and the re-sealed bundle in one transaction. `identity_service.rotate_prekey` and the
`test_prekey_rotation.py` suite cover success, both signature-failure shapes, an unknown/foreign
device, and a bundle sealed before this existed rotating cleanly into the new format.

**What changed, client side.** `KeyStoreService` (`src/front/src/app/core/services/key-store.service.ts`)
now carries `prekeyPrivate` and `prevPrekeyPrivate` on the unlocked identity, and
`unwrapGrantForSelf` tries them in order – `prekeyPrivate`, then `prevPrekeyPrivate`, then
`identityPrivate` – before reporting a grant unopenable. `rotatePrekey()` generates a fresh X25519
pair, carries the outgoing `prekeyPrivate` forward as `prevPrekeyPrivate` (dropping whatever it held
before), re-seals the bundle under the KEK already held in memory, and submits it in one call –
matching `docs/crypto-spec-v1.md` §2.1.2/§2.2 exactly. `profile.component.ts` exposes it as
"Rotate prekey" under Settings → Your devices.

**What this still doesn't claim.** Forward secrecy across prekey rotations is a property of the
*wrapping*, not of storage – rotating the prekey only helps once new grants are actually wrapped to
the new key and old ones are allowed to age out. That is unchanged by this fix and remains future
work.

---

## 4. Test coverage is uneven – closed

`src/api/tests/crypto/` now also covers the chats domain, profile, plain message CRUD, and the two
previously-untested Celery task modules; the frontend's three highest-value components are now
specced; and the whole integration suite runs with rate limiting genuinely on.

- **The chats domain had no dedicated suite – fixed.** New `test_chats_api.py`: chat
  creation (private/group/channel), `chat_services.role_rank` RBAC directly (an admin cannot
  remove/outrank an owner, an owner can remove an admin, a plain member cannot remove anyone, two
  equal-rank admins cannot remove each other, all three RBAC endpoints reject `PRIVATE` chats),
  chat-list ordering/enrichment and the group-dedup regression guard, ownership transfer and chat
  deletion. Writing these tests surfaced and fixed a real bug: `get_chat_by_id` could return a
  stale `participants` list in the SAME request's response after an add/remove (not in the
  database, and not in any later request) whenever the `Chat` row was already in that request's
  SQLAlchemy identity map – `selectinload` doesn't refresh an already-populated collection on an
  identity-map hit. Fixed with `.execution_options(populate_existing=True)`.
- **Profile and message CRUD – fixed.** New `test_profile_api.py` (partial-update semantics,
  avatar-replace GC) and `test_message_crud_api.py` (plain CRUD, ownership gating, attachment
  wholesale-replace/clear, shared-attachment delete-reaping).
- **No frontend component tests beyond a handful – fixed for the three that matter most.**
  `chat-view.component.spec.ts`, `composer.component.spec.ts` and
  `message-bubble.component.spec.ts` now cover the `DecryptStatus` → rendering contract from
  `docs/ui-states.md` (every status renders through its own view, `canRenderMedia` gating verified
  against actual DOM output, not just signal state), the `no_key` grace-period timer, and –
  specifically flagged in `CLAUDE.md`'s "Lessons" section as having no structural enforcement – the
  `editing()` guard on every composer trigger, including the asymmetric case of a recording already
  in flight when editing starts on a different message.
- **Celery tasks – the two remaining untested ones now have coverage.** New `test_user_tasks.py`
  (`prune_security_audit_task`'s retention cutoff, `send_email`'s unconfigured-SMTP and
  unknown-type paths) and `test_file_tasks.py` (`cleanup_minio_orphans`/
  `cleanup_minio_avatar_orphans`, both buckets, referenced-vs-orphaned). `test_rotation_tasks.py`
  already covered the crypto rotation/pruning tasks and was left alone.

**The rate-limiting awkwardness – fixed with a test-only bypass, not a disabled limiter.**
`client_identifier(request)` in `app/core/rate_limit.py` mints a fresh random identifier instead of
the real address when the request carries a header matching the new
`settings.RATE_LIMIT_TEST_BYPASS_TOKEN` (default `None` – dead code unless deliberately set). This
only affects the IP-keyed scopes the registration-heavy test suite collides on
(`register`/`verify-email`/`login-ip`/`forgot-ip`/`reset-ip`); every account-scoped limit is
untouched. `RATE_LIMIT_ENABLED=true` is now the suite's actual running configuration – 329 tests
across `tests/crypto`+`tests/stickers`, all green with limits genuinely on. See `CLAUDE.md`'s
*Tests* section for the mechanism and its deployment caveat.

---

## 5. Smaller items

- **Per-user read receipts are now implemented.** `GET /chats/{id}/read-state` returns each
  participant's own `last_read_message_id`, so the client derives per-message read status (and a
  group's "read by N of M") itself instead of relying on the old shared `is_read` boolean, which is
  kept only for backward compat. This closes the item that used to be here – see
  `docs/ui-states.md`.
- **The `presence:{user_id}` refcount can drift** if a process is killed between `incr` and the
  `finally` that decrements. It self-heals after the 24h TTL. A heartbeat, or deriving presence
  from live pubsub subscriptions rather than a counter, would remove the failure mode.
- **`ReceiverChain.skipped` is now persisted, with limits.** Retained skipped keys are mirrored to
  IndexedDB wrapped under the KEK (AAD-bound, capped, expiring after 30 days, wiped on lock). This
  bounds and preserves the retained set across a reload, but it does not make consumption durable:
  receiver chains are still rebuilt from the grant at index 0 so already-read history can be
  reopened, which means a key consumed before a reload is re-derived after it. Durable consumption
  would need a persisted chain position, and that would make history unreadable after a reload
  unless plaintext were also stored. Not done, and not claimed.

  **The honest cost.** Because chains restart at the grant after a reload, walking forward
  re-retains keys for messages already read (up to 2000 per chain), and their save time is
  refreshed each time. With the 30-day row limit and 30-day grant pruning a key can sit on disk for
  roughly 60 days after its epoch closes. Exploiting it needs the browser profile **and** the
  password. Accepted, and documented in `crypto-spec-v1.md` section 3.1; the simplest way to remove
  it is to stop persisting.

  **Accepted, not fixed:** the save time is not in the AAD (it can only shorten or lengthen a row's
  life); the storage cap is checked every 64 writes, so it can briefly be exceeded; rows belonging
  to chains the user never reopens are removed only by the age limit or the cap (orphans).
  A WebSocket handshake that is refused outright (HTTP 401 before upgrade) is indistinguishable
  from a network failure in the browser and keeps retrying with backoff; only an application close
  code 4401 ends the session.
- **Two `Cache-Control` headers on static assets** – nginx emits one from `expires 1y` and one from
  `add_header`. Harmless (browsers take the first) but untidy.
- **Account deletion is a tombstone, not an erasure.** `DELETE /profile` anonymises the `users` row
  and keeps messages, public keys, distributions and grants, so other members can still open and
  verify old history (see `docs/account-deletion-plan.md`).
- **Видалення власника каналу без адміністраторів – виправлено.** Раніше володіння переходило до
  найстаршого учасника, тобто підписник без жодних прав ставав власником каналу – підвищення
  привілеїв, яке власник не обирав. Тепер `account_deletion_service` передає канал найстаршому
  адміністратору, а якщо адміністратора немає, канал видаляється разом з акаунтом власника: тим самим
  шляхом, що й чат без інших учасників (рядок `chats`, повідомлення й вкладення до коміту, подія
  `chat_deleted` усім підписникам). Групи не змінено: без адміністратора їх успадковує найстаріший
  учасник, бо учасник групи й так читає та пише все в ній. Явне призначення спадкоємця перед
  видаленням акаунта не реалізовано.

---

## 6. Not debt, but worth knowing

These look like gaps and are deliberate:

- **Channels are signed, not encrypted.** Confidentiality is unachievable for open-enrollment
  broadcast, and sender-key distribution does not scale to channel membership. See
  `docs/crypto-spec-v1.md` §6.
- **`forwarded_from` is unverifiable.** A forward under E2E is a re-send sealed by the forwarder,
  so provenance is the forwarder's claim. The UI must never render it as verified.
- **Reactions, pinning, mute and invite links are implemented.** `toggle_reaction`, `pin_message`/
  `unpin_message` (capped at `MAX_PINNED_MESSAGES_PER_CHAT = 5`), `set_chat_mute`
  (`chat_services.py`) and `ChatInviteLink` (atomic `use_count` consumption, optional `max_uses`/
  `expires_at`) all exist end to end, backend and frontend, with dedicated test suites. **No polls
  or scheduled messages.** No backend exists for either, so the UI does not offer them – a control
  that cannot work is worse than none.

---

## 7. Media-features follow-ups (stickers, object storage) – closed

Found during a live post-deploy smoke test of the `feat/media-and-ui-features` branch. All three
items below are now fixed.

**Sticker creation UX was unfriendly – fixed.** `sticker-pack-manager`'s "add sticker" flow used to
ask the user to type an emoji into a plain text field. Replaced with a hand-rolled
`shared/ui/emoji-picker/` popover (curated ~220-emoji grid across 6 categories, no new npm
dependency – follows this branch's existing hand-rolled style for waveform/resize/voice-recording)
wired into the same `uploadEmoji` signal the old `<input>` wrote to.

**Sent stickers rendered as the emoji/name instead of the image – root-caused and fixed.** It was
never the `message-bubble` template's `kind === 'sticker'` branch itself (that was always correct).
The real bug was one level down: `MinioClient.upload_file` built every object's public URL from
`settings.MINIO_URL`, the Docker-internal hostname (`http://minio:9000`) – fine for the server's own
S3 client, but that same URL was also handed straight to the browser as `<img src>` for avatars and
stickers (the only two public buckets), and a browser outside the Docker network can never resolve
that hostname. The image request failed and the browser fell back to rendering the `alt` text – the
sticker's emoji/name – which is exactly the symptom reported. Message attachments never hit this
because they're always fetched through the authenticated same-origin API proxy, never a raw stored
URL. Fixed by adding a separate `MINIO_PUBLIC_URL` setting (browser-reachable, used only for the
avatar/sticker buckets) and switching every URL-prefix validator/comparison for those two buckets to
it, while the private message bucket correctly stays on the internal `MINIO_URL`. See
`app/infrastructure/minio.py`'s `upload_file(..., public: bool)` and the `MINIO_PUBLIC_URL` entries
in *Environment files* in `CLAUDE.md`. This also silently fixed the same bug for avatars, which had
never been reported but had the identical defect.

**MinIO was in a bad state and due for replacement – migrated to RustFS.** `docker-compose.yml`'s
`minio` service is now `rustfs` (image `rustfs/rustfs:latest`), same S3-compatible API surface, same
`MINIO_USER`/`MINIO_PASSWORD` credentials feeding its `RUSTFS_ACCESS_KEY`/`RUSTFS_SECRET_KEY`. The
`Settings`/`minio_manager` Python identifiers were deliberately left unchanged – this stayed a pure
endpoint/credential swap, not an application-code rewrite, as originally scoped here. Old `minio_data`
volume was dropped (its contents were already lost/broken); RustFS starts on a fresh `rustfs_data`
volume.

---

## 8. Loading a chat's recent history fires far too many requests – closed

Root-caused: each visible image/video/audio attachment was triggering its own independent
`GET /files/attachments/{chat_id}/{object_key}` round trip (one `get_chat_or_403` + Mongo `find_one`
each) the moment it scrolled into view or rendered. Nothing *else* was going per-message – it was
genuinely N attachment fetches for N visible attachments, inherent to per-attachment E2E decryption
until batched.

**Fixed with a batch download endpoint.** `POST /files/attachments/batch` (`chat_id`,
`object_keys: list[str]`, capped at 50 per call) authorizes the chat once, runs one Mongo `$in` query
to determine which requested keys are actually referenced in that chat, and returns a
base64-carrying JSON result per key (`ok`/`not_found`/`gone`) instead of multipart – a deliberate
simplicity-over-byte-efficiency tradeoff, since the payload is already-opaque client-encrypted
ciphertext so base64's ~33% overhead isn't a real loss. Client side, a new
`core/services/attachment-batch.service.ts` coalesces every `ensureDecrypted` call that fires within
the same microtask (e.g. a whole screenful of tiles becoming visible at once) into as few batch calls
as the 50-key cap allows, scoped per chat id, and `message-bubble.component.ts` now calls it instead
of issuing its own `http.get` per attachment. Rate-limited server side
(`attachments_batch`, 300/hour); a 429 or any other batch failure surfaces as the existing
per-attachment `error` state rather than crashing – it does not currently auto-retry later (no
backoff, unlike the `no_key` grace-period handling elsewhere in `message-bubble`), which is worth a
small follow-up if it turns out to matter in practice.

---

## 9. Noted for future work (not started)

Raised by the user on 2026-10-14; recorded here rather than acted on immediately.

- **Production-readiness architecture review.** The current setup (single `api`/`frontend`
  instance each, `uvicorn --reload`, no TLS, no CI, no observability stack) is a dev/diploma
  configuration, not a deployable one. Needs a real pass at what an actual open-source project in
  this space would run: a proper ASGI process manager instead of bare `--reload` uvicorn, TLS
  termination (see §1), structured metrics/tracing, CI (lint/test/build on push), dependency/image
  scanning, and a documented deployment target – not just incremental fixes to the dev compose
  file like the gateway split or RustFS migration already done in §7 and this session.
- **Chat-view side panel for emoji/stickers: closed.** The conversation has one right-hand panel
  (`features/chat/chat-panel/`) with two views: the Emoji | Stickers picker, opened by the composer's
  single smiley button, and Chat info (embedded `chat-info`), opened by the header's info button; each
  button toggles its own view. It is docked and user-resizable (shared `app-resizable-panel`, 18-36rem,
  width persisted) on wide screens and a fixed-width slide-over below 72rem. The old composer emoji
  popover and sticker-tray button are gone. The panel reaches the composer only through the bridge in
  `ChatPanelStoreService`, so the composer's editing/blocked/read-only/recording guards apply to it too.
  Open state, view, tab and width are remembered in localStorage; recents are per user. Not done: peer
  bio (no endpoint returns it by user id), emoji search by name (the curated data has no names, so
  search matches the character or its category label), and inserting emoji while editing a message.
- **Chat list shows a bare username/title, not a message preview, in some path(s) the user has
  seen.** `chat-sidebar.component.ts`/`.html` already has a `preview(chat)` mechanism driven by
  `chat.last_message` (readable/sealed states, used for the list's timestamp too), so this may be a
  narrower gap than "entirely missing" – worth actually tracing which case(s) still fall back to a
  bare username before scoping a fix, rather than assuming the whole feature needs to be built from
  scratch.

---

## 10. Знайдене під час огляду безпекового загартування

Виявлено під час огляду гілки `feat/security-hardening-and-idempotency`. Більшість виправлено
в тому самому PR; нижче лишилося те, що свідомо прийняте як обмеження.

**Виправлено:** відкритий WebSocket більше не переживає відкликання сесії (подія
`session_revoked` і періодична перевірка кожні `WS_SESSION_RECHECK_SECONDS`, закриття з
кодом 4401); HTTP-методи, що змінюють стан, відхиляються з 403 `ORIGIN_NOT_ALLOWED`, якщо
Origin поза списком `ALLOWED_ORIGINS`; події `typing` і `message_read` мають ліміт частоти і
очищений `payload`; вхід більше не розкриває існування імені за часом відповіді.

**Прийняті обмеження:**

- **Повтор після видалення створює повідомлення знову.** Видалення фізичне, тому
  `client_message_id` зникає разом із документом. Виправлення потребує окремого
  короткочасного запису «бачених» ідентифікаторів, тобто зміни моделі даних.
- **Відбиток ідемпотентності не охоплює шифротекст.** Ручний повтор перешифровує
  повідомлення з новим індексом ланцюжка, тож шифротексти порівняти неможливо; відрізняються
  лише reply, вкладення, формат і пересилання. Це межа конструкції, а не відкритий дефект.
- **Читання старого формату denylist** коштує зайвого `GET` на запит. Заплановане
  видалення через 7 днів після розгортання (позначено `TODO` у `core/security.py`).
- **OTP, видані до розгортання, перестають діяти:** старі коди зберігалися відкритим
  текстом. Користувач просто запитує новий код.
- **Закінчення терміну дії токена на відкритому WebSocket** помічається не миттєво, а під
  час наступної періодичної перевірки (до 60 с).

**Налаштування середовища:** `EXPOSE_API_DOCS=true` потрібно додати в `src/api/.env`, інакше
`/docs` повертає 404. `ALLOWED_ORIGINS` задається JSON-списком і керує також HTTP-записами:
у виробничому середовищі там має бути справжній origin, інакше записи з браузера отримають
403. Старе ім'я `ALLOWED_WS_ORIGINS` працює як запасне.

## 11. Polls, location and export - accepted limits

- **Poll anonymity is interface-level only.** The server knows who sent every vote, votes are signed
  by the voter's chain key, and every member's client can decrypt them. `anonymous` only makes an
  honest client (and the export) hide it; the UI says "the server knows who voted, and other members'
  browsers can see it too. This app merely hides it." Real anonymity needs blind or ring signatures over a
  sender-unlinked channel, which this protocol lacks. The UI and `docs/crypto-spec-v1.md` §4.7 say so.
- **Votes are tallied by the client, from the full control-message list.** Opening a poll fetches
  every vote (100 per page, capped at 50 pages) and decrypts them; a very busy poll costs one
  decrypt per vote and the oldest votes are missing, with a visible warning, past the cap. A
  voter who leaves the chat stops counting. The server cannot check poll rules, so a modified client
  can send invalid votes; honest clients ignore them.
- **Control messages share the sender's ratchet.** A vote consumes a chain index like any message,
  so a chat with many votes advances chains faster, and decrypting votes after the history relies on
  retained skipped keys (bounded by `MAX_RETAINED_SKIPPED`).
- **Polls are not editable in the UI only.** The server accepts a `PUT` re-seal from a poll's
  author (a modified client can change the question under existing votes); an honest client counts
  only votes from after `edited_at` and labels the poll edited. Polls are not forwardable and not
  available in channels.
- **The tally is only as trustworthy as the server.** It is built from the control messages the server
  returns, in the server's ObjectId order. Messages are authenticated, so votes cannot be forged, but
  a malicious server can omit, delay or reorder them and so bias a result (or show members different
  results). Clients flag truncated and unreadable votes, not omission. A removed member's votes
  disappear. Voting is capped server-side (50 control messages per voter per poll, 4 KB each), so a
  voter can change their mind a limited number of times; deleting a vote is refused.
- **Clock skew affects only the "closed" display.** Which votes count uses server timestamps; the
  closed indicator uses the device clock floored at the newest server timestamp seen.
- **Message authorship is bound to the chain owner.** A chain's owner is recorded when its
  distribution is ingested (the sender's identity key vouches for it), and a message whose
  `sender_id` is not that owner is refused as failed before the ratchet is touched. Without this a
  member could seal a message naming another member as the sender.
- **No live location.** A location is a one-off snapshot sent after an explicit action. Sharing it
  reveals it to every current member (and any member added later who can read it), and it cannot be
  recalled except by deleting the message. The "Open in Google Maps" link discloses the coordinates to
  Google when followed. The map itself is drawn from tiles fetched through the gateway, so OpenStreetMap
  sees this server and the tile numbers of the area on screen (a place of about 1 km at zoom 15), never
  the user's address; see `docs/maps.md` for what that does and does not hide.
- **Export memory use.** The export decrypts the whole accessible history into memory and builds one
  JSON string before handing it to the browser; a chat with hundreds of thousands of messages can
  exhaust memory. It is JSON only, not streamed, and the file is plaintext: protecting it is the
  user's job (the dialog warns). The decrypted-plaintext cache is not cleared afterwards.
- **Export is point-in-time and local.** Names are those known at export time; poll tallies use the
  votes the server returned at that moment. Messages the account could not read are listed with their
  status.
- **Microphone and geolocation need a secure context.** The gateway now allows both for its own origin (`Permissions-Policy: geolocation=(self), microphone=(self)`; camera and payment stay denied). Browsers only expose `getUserMedia` and `navigator.geolocation` on HTTPS or `localhost`, so voice messages and location sharing work on `localhost` but not over plain HTTP on any other host until TLS exists (§1).
- **Poll control messages cannot be deleted by users.** A voter changes a vote by voting again and the author cannot delete their own close message (`409 CONTROL_MESSAGE_NOT_ALLOWED`); only deleting the poll removes them. Each sender is capped at 50 control messages per poll and 4096 characters of ciphertext each; the cap is checked without a lock and can be overshot by a concurrent burst. ObjectId order across API workers is not a reliable chronology within one second.
- **The server cannot tell a poll from a message.** Editing a poll with `PUT` is accepted and keeps `is_control` false, because `is_control` is only set on votes.

## 12. Меню чату (закріплення, непрочитане, очищення історії) - прийняті обмеження

- **Очищення історії діє лише для мене і не видаляє дані.** Повідомлення лишаються в MongoDB для всіх інших учасників, а для автора очищення відсікаються позначкою `history_start_message_id`. Вкладення, що були в очищеній історії, залишаються в сховищі, доки їх не видалить власник повідомлення або чат. Позначка рухається лише вперед, тому «відновити» очищену історію з клієнта неможливо.
- **Закріплених чатів не більше п'яти на користувача (`409 PINNED_CHAT_LIMIT`).** Порядок закріплених задає користувач (`pin_position`, `PUT /chats/pinned-order`), нове закріплення стає останнім; див. `docs/chat-list-state.md`.
- **Позначка «непрочитане» - лише прапорець.** Вона не змінює `last_read_message_id` і лічильник непрочитаних, а знімається будь-яким кадром `message_read` від цього користувача (навіть якщо позиція не просунулась) або очищенням історії.
- **Події `chat_updated` для цих дій надходять лише власним пристроям користувача** і є довговічними, тож відновлюються з потоку після перепідключення; решта учасників про них не дізнається.

## 13. Context menus

- **Rename folder has no menu entry.** `PATCH /chat-folder/{id}` accepts a title, but there is no rename UI to mirror, so the folder-tab menu only offers Delete (with confirmation).
- **"Mark as read" is only offered for a manual unread flag.** Marking genuinely unread messages read means reading them; the menu cannot honestly claim that, so it is absent while `unread_count > 0`.
- **A chat owner is not known from the chat list.** `GET /chats/` carries no roster, so a row offers "Leave" unless the chat was opened earlier; the server answers `OWNER_CANNOT_LEAVE` and the client says to transfer ownership or delete.
- **"Recently used" removal is local only** (localStorage, per account), like adding to it.
- **Long-press has no haptic cue and no text-selection hand-off on touch;** the native selection menu on iOS can still win over the 500 ms press on selectable text.
- **Not verified in a browser** at the time of writing; covered by Karma specs only.
- **Очищення історії пересуває `last_read_message_id` до позначки без трансляції.** Інші учасники (і `read-state`) побачать, що цей користувач «прочитав» усе до останнього повідомлення, але подія `message_read` не надсилається; це свідомо прийнято, бо на момент очищення вони й так бачать позицію лише після наступного завантаження `read-state`.
- **Message bubbles do not use the directive's touch long-press.** Their menu is built by the chat view and opened from the bubble's own `contextmenu` handler, which Android raises on a long press but iOS Safari does not; iOS users reach it through the overflow button. Moving the bubble onto the directive would need the builder passed down as a provider.
- **Roster-dependent member rules are client-mirrored.** Make admin/member (owner only) and Remove (strictly higher rank) follow the server rules but are checked again server-side; a role changed elsewhere shows until the next roster load.

---

## 14. Зміна ключа, закріплення співрозмовника та власні пристрої – прийняті обмеження

Знайдено під час безпекового аудиту (листопад 2026, гілка `fix/security-findings`). Надсилання тепер
блокується, коли змінився ключ перевіреного співрозмовника; ростер звіряється зі складом чату
(приватний чат закріплено за парою «я + співрозмовник»); пристрій під моїм власним ідентифікатором,
якого не було в жодному моєму списку пристроїв, відхиляється. Нижче те, що лишається свідомо.

- **Перше закріплення приватного чату – довіра з першого погляду (TOFU).** Пара фіксується за
  відповіддю сервера при першому відкритті чату в цьому браузері або одразу після створення чату.
  Сервер, що від початку назве іншого співрозмовника, виграє закріплення; це рівнозначно звичайній
  підміні ключа при TOFU і виявляється порівнянням номерів безпеки поза каналом.
- **Закріплення не можна зняти в застосунку.** Законно співрозмовник приватного чату не змінюється:
  видалений акаунт лишає свій рядок учасника, а новий акаунт має новий ідентифікатор і новий чат.
  Скинути закріплення можна лише очищенням даних сайту. Закріплення не видаляються разом із чатом.
- **Мапа закріплень і відмов у localStorage – метадані соціального графа**, доступні same-origin
  скрипту (XSS). Сервер знає їх і так; ключового матеріалу там немає.
- **Пристрій, доданий сервером до мого акаунта після розблокування, отримує ключі без блокування**,
  якщо в чаті немає перевіреного співрозмовника. Перевірка ловить лише розбіжність між ростером і
  `GET /crypto/identity/me`, а обидва списки віддає сервер; список на момент розблокування теж
  серверний (TOFU для власних пристроїв). Клієнт показує неблокуюче повідомлення про новий пристрій.
  Повне рішення – зберігати підтверджений набір власних пристроїв (або власний матеріал відбитка в
  кожному записі довіри) і вимагати підтвердження змін.
- **Склад групи підтверджує сервер.** Для груп очікуваний набір учасників береться з
  `GET /chats/{id}` у момент публікації ланцюжка; результат одразу показується в списку учасників,
  тож прихованого отримувача немає, але склад групи лишається твердженням сервера (спека §7).

Додано другим проходом того ж аудиту (листопад 2026). Розблокування тепер перевіряє, що відкриті
ключі належать саме тому обліковому запису, який назвав сервер; ланцюжок приймається лише від
пристрою, що входить до номера безпеки; `envelope.n` більше не читається; редагування замінює
повідомлення лише після успішного відкриття нової версії. Нижче те, що лишається свідомо.

- **Порожній список ідентичностей – усе ще слово сервера.** Перевірка при розблокуванні
  (`IdentityMismatchError`) спрацьовує, коли сервер віддав пакет ключів. Якщо він відповість, що
  ключів немає взагалі, клієнт створить і опублікує нову ідентичність під тим ідентифікатором, який
  назвав сервер, – і локальні записи довіри під справжнім ідентифікатором знову не будуть прочитані.
  Це помітно (уся історія стає нечитабельною, співрозмовники бачать зміну номера), але клієнт сам не
  б'є на сполох. Повне рішення – закріпити в браузері пару «мій ідентифікатор + мій ключ підпису»
  після першого розблокування і відмовлятися створювати нову ідентичність, поки закріплення існує.
- **Записи `ns.encrypted_chats` – довіра з першого погляду і лише в цьому браузері.** Тепер кожен
  приватний чат і група зі списку чатів записуються як зашифровані одразу при завантаженні списку,
  а не при першому відкритті. Але перший список усе одно віддає сервер: чат, який від першого показу
  названо каналом, буде прийнято як канал. Запис живе в localStorage, тож очищення даних сайту, інший
  браузер чи приватне вікно починають з нуля; для приватних чатів те саме стосується закріплення
  співрозмовника.
- **Історія видаленого облікового запису з підтвердженим номером стає `no_key` після перезавантаження.**
  Розповсюдження ланцюжка приймається лише від активного пристрою з перевіреним підписом прив'язки,
  тобто від пристрою, який входить до номера безпеки. Збережені ключі видаленого облікового запису
  (неактивні) приймаються тільки тоді, коли в цього користувача у відповіді немає жодного активного
  пристрою і для нього немає підтвердженого номера; щойно номер підтверджено, такий ланцюжок
  перестає використовуватися. Причина: неактивний пристрій не впливає на номер, тож сервер міг би
  підкласти власний «неактивний» пристрій перевіреному співрозмовнику без жодної тривоги. Ціна –
  старі повідомлення перевіреного співрозмовника, який видалив обліковий запис, після перезавантаження
  показуються як «ключ ще не отримано», хоча він уже не надійде. Повідомлення, відкриті до
  підтвердження номера, лишаються на екрані до блокування сховища.
- **Конверт не прив'язаний до ідентифікатора повідомлення – залишок обмежено одним чатом.** AAD
  містить чат, епоху, відправника, ланцюжок та індекс, але не `_id`. Тому сервер може подати як
  «редагування» інше справжнє, ще не відкрите повідомлення того самого відправника **з того самого
  чату** з більшим індексом, або після перезавантаження віддати попередню версію відредагованого
  повідомлення. Клієнт відхиляє все, що не відкривається, підписане іншим відправником, має не
  більший індекс у тому самому ланцюжку або належить ранішій епосі. Між чатами підміна вже
  неможлива: кеш відкритого тексту прив'язано до чату, для якого перевірено AAD (а не до `chat_id`
  з відповіді сервера), запис іншого чату під тим самим `_id` не читається і не перезаписується, а
  «редагування» такого запису відхиляється до витрати ключа. Те саме стосується власних надсилань:
  чат і відправника запис бере у викликача, а не з відповіді сервера, і відповідь із чужим `_id`
  не замінює ні повідомлення іншого чату, ні чуже повідомлення в цьому. Решта (підміна в межах
  одного чату й відправника) потребує зміни формату: прив'язати `_id` або лічильник версій до AAD.
- **Пропущене редагування не підтягується до блокування сховища.** Відкритий текст кешується за
  ідентифікатором повідомлення, і повторне завантаження історії повертає кеш. Якщо подія
  `message_edited` не дійшла, стара версія лишається на екрані до наступного розблокування.
- **Назва, розмір і тип вкладення – твердження сервера.** Вони не входять до зашифрованого вмісту.
  Клієнт лише прибирає з назви керівні символи, символи зміни напрямку тексту та роздільники шляху
  (для показу і для збереження файлу); сама назва може бути будь-якою. Запечатування метаданих разом
  із повідомленням – зміна формату, відкладена окремо.
- **Злиття відмов між вкладками спирається на `StorageEvent.oldValue`.** Відмову, якої інша вкладка
  не бачила під час запису, ця вкладка зберігає і записує назад; відмову, яка була в `oldValue` і
  зникла, вважає знятою навмисно. Якщо інша вкладка встигла побачити відмову і все одно записала
  копію без неї через помилку, а не через зняття, відмова зникне; наступна перевірка ростера в тому
  чаті знову порівняє номер із підтвердженим і відмовить повторно, якщо він відрізняється.
- **Angular лишається на 19.2.25 – останньому випуску гілки 19.x; `npm audit` і далі показує 7 high.**
  Це `@angular/common`, `@angular/compiler`, `@angular/core`, `@angular/router` та `@angular/cli` з його
  ланцюжком `pacote`/`sigstore`. Виправлення є лише в Angular 20.3.35+/21.2.26+, у 19.x їх не буде.
  Що з цього реально стосується клієнта (перевірено пошуком по `src/front`):
  SSR, гідратації та `HttpTransferCache` немає взагалі (жодного `@angular/ssr`,
  `provideClientHydration`, `TransferState`), тож DOM clobbering під час гідратації, колізії ключів
  `HttpTransferCache` і обидві DoS-вразливості маршрутизатора (матричні параметри, порожній шлях
  outlet) – усі вони описані для SSR – тут не мають де спрацювати. i18n не використовується
  (жодного `$localize` чи атрибута `i18n`), тож XSS через атрибути-обробники подій недосяжний.
  Двобічних прив'язок до `innerHTML`/`src`/`href` немає. XSRF-механізм `HttpClient` не задіяний:
  сервер не видає cookie `XSRF-TOKEN`, автентифікація – httpOnly-cookie, тож витікати нічому.
  `pacote`/`sigstore` – інструменти CLI на машині розробника та в CI, у зібрану збірку (bundle) не потрапляють.
  Лишається два місця, де вразливий код справді виконується. `DatePipe` (він викликає `formatDate`)
  ужито в `chat-info` (`link.expires_at | date: 'short'`) та в списку пристроїв
  (`created_at`, `signed_prekey_created_at`): рядки формату – літерали в шаблоні, але самі значення
  надходять від сервера, тож зловмисний сервер теоретично може спричинити відмову в обслуговуванні
  власної вкладки користувача – не витік і не підміну, і те саме він може зробити простіше. Та одна
  host-прив'язка `[style]` у `chat-shell` (CSS-змінні оформлення чату з `appearanceVars`); чи
  зачіпає її обхід санітизації через host-прив'язки, окремо не досліджувалось – значення беруться з
  налаштувань оформлення, які зберігає сервер, а не з вмісту повідомлень. Отже, практична експозиція низька,
  але це оцінка за описами advisory, а не доказ. Закрити – мажорне оновлення до Angular 20+ (краще
  одразу 21.2.26+); після нього завдання `npm audit` у CI можна зробити блокуючим, як уже зроблено
  для Python-аудиту.

---

## 15. GDPR – прийняті обмеження після швидкого пакета виправлень

Повний перелік відкритих пунктів – у `docs/gdpr-audit.md`. Тут те, що змінює обіцянки системи.

- **Пароль надсилається на сервер** під час реєстрації, входу, зміни, скидання та видалення акаунта, і
  з нього ж виводиться ключ, що запечатує приватні ключі. Скомпрометований сервер може перехопити
  пароль і прочитати повідомлення. Інтерфейс тепер це каже. Закрити – PAKE або окремий
  клієнтський вивід секрету для входу; це зміна протоколу та міграція акаунтів.
- **Метадані вже збережених зображень не вирізані** – очищення працює лише для нових завантажень.
- **Немає повідомлення про приватність, експорту даних акаунта та строків зберігання повідомлень.**

---

## 16. Старі повідомлення «Not readable on this device yet» – рішення не прийнято

Старі повідомлення, зокрема вкладення, стікери та голосові, показуються як «Not readable on this
device yet», хоча прочитати їх колись було можливо. Причина відома: завдання
`prune_delivered_grants_task` видаляє гранти після строку зберігання, а розшифрування кожного
повідомлення потребує гранта на індексі 0 ланцюга відправника. Без нього пристрій, що не мав
вихідного стану ланцюга у сховищі, не відновить ключ. Крім старих повідомлень, це зачіпає новий пристрій і
скинутий кеш браузера.

Це не помилка інтерфейсу: стан чесний і описаний у `docs/ui-states.md`. Це суперечність між двома
цілями: мінімальне зберігання ключового матеріалу на сервері та читабельна історія.

Варіанти, які треба зважити, перш ніж щось будувати:

- **Не видаляти гранти або продовжити строк.** Найпростіше, але ключовий матеріал довше лежить на
  сервері, а прямої секретності вперед для старої історії не стає більше.
- **Зберігати розшифрований вміст локально**, у зашифрованому сховищі браузера під ключем, виведеним
  під час розблокування. Історія переживає видалення грантів, але вона пов'язана з одним пристроєм і
  втрачається разом із кешем.
- **Зберігати стан ланцюгів у пакеті ключів**, запечатаному паролем, і відновлювати з нього на
  новому пристрої. Зміна формату пакета та міграція, але історія переходить між пристроями.
- **Лише пояснювати**: коротше формулювання, одна згорнута мітка на послідовність нечитабельних
  повідомлень замість стіни однакових бульбашок, і вказівка, що саме можна зробити.

Окремо від вибору варіанта: послідовність нечитабельних повідомлень зараз займає екран
повторюваними блоками, і це варто згорнути в будь-якому випадку.
