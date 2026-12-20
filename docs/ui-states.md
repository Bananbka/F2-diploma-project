# UI states the client must handle

End-to-end encryption creates states an ordinary messenger UI has no concept of. Collapsing them
into "text" or "error" makes the interface **lie about the security guarantee** – which is worse
than showing nothing, because a user cannot tell a message they are not meant to read from one that
failed to arrive intact.

`MessageService.decrypt()` returns an explicit `DecryptStatus` for exactly this reason. Every value
below needs its own visual treatment.

## Message-level states

| Status | Meaning | Must NOT look like |
|---|---|---|
| `ok` | Decrypted and signature verified | – |
| `no_key` | We hold no grant for this sender's chain **yet** | An error, and not a promise. Often transient – the sender has not wrapped their chain for us yet – but it can also be permanent (for example after this device's prekey was rotated twice, when the grant can no longer be opened). The wording is "Not readable on this device yet … if this does not resolve, the sender's key may no longer be available to this device"; it must not claim that it resolves on its own. |
| `unverified` | Decrypted, but the signature did not verify | Ordinary text. The content may be forged. |
| `failed` | Decryption failed outright | A blank message. Could be tampering, a consumed chain index, or a stale grant. |
| `plaintext` | Legacy unencrypted message, or a channel post | An encrypted message. The lock affordance must be absent. |
| `legacy` | Pre-migration RSA content | A loading state. It is **permanently** unreadable. |

Messages also carry `senderVerified`. Show the verified indicator only when a signature was
actually checked and passed – never as a default.

### Bubble theme tokens

Everything inside a bubble draws from one set of CSS variables, never a fixed colour: `--bubble-bg`, `--bubble-fg`, `--bubble-muted`, `--bubble-accent` / `--bubble-accent-fg`, `--bubble-surface`, `--bubble-border`, `--bubble-warn`, `--bubble-danger`. `message-bubble` maps them from `--bubble-own-*` or `--bubble-other-*`, which `appearanceVars` computes (`core/services/bubble-theme.ts`) from the user's bubble colour **composited over the chat background** (alpha included), so text is chosen against what the bubble actually looks like. Text, muted text, accent/links, text on the accent, and the warn and danger tones are all at least 4.5:1 on that surface for any colour (white, black, saturated, 30% alpha are covered by a spec). The poll and location cards read these tokens (`--poll-*` are aliases of them). Quote, forwarded label, sender, time and reactions sit outside the bubble, on the chat background, and follow `--chat-meta-*` instead.

The `DecryptStatus` tones are accents on top of the bubble's own colour, not fills: `unverified` and `failed` use a solid border, icon and explanation text in the (contrast-adjusted) warn or danger colour plus a 12% wash; `no_key` is a dashed outline; `legacy` is a dotted outline with muted text and no opacity. A fixed tinted background would vanish on a similar theme and leave the text on the wrong surface.

Bubble colours carry alpha as `#rrggbbaa` (an old `#rrggbb` is alpha 1, anything unparsable falls back to the default). The server accepts both `#RRGGBB` and `#RRGGBBAA` (lowercase) for `own_bubble_color` / `other_bubble_color`, so the alpha is stored with the account and follows it to another device; the chat background colour stays `#RRGGBB`. The editor (`features/settings/appearance/rgba-editor/`) is a colour picker rather than channel sliders: a saturation/brightness square, a hue slider, ONE opacity slider over a checkerboard with a percentage field, a two-way eight-digit hex field, and Reset; there are no red/green/blue controls. The square and sliders are `role="slider"` and work with the arrow keys (Shift for larger steps). A swatch keeps the opacity already chosen. The Appearance tab warns when a translucent bubble over a gradient cannot reach 4.5:1 at every point of the gradient; on a solid background the text colour is always chosen to pass, so no warning is needed.

### Structured messages (polls, locations)

The sealed payload can also be a *poll*, a *location*, or something this version cannot interpret
(`docs/crypto-spec-v1.md` §4.7). These are properties of an **opened** message (`status: ok`); a
message that did not open keeps its `DecryptStatus` treatment above and never shows poll or
location content.

| Content | Must |
|---|---|
| Poll | Show the question, options, counts and percentages derived from the votes (never stored), the user's own choice, and a closed state ("Closed" / "time is up"). Voter names appear only in a public poll; an anonymous poll shows counts only and says, next to the "Anonymous" label: "Anonymous only in the interface: the server knows who voted, and other members' browsers can see it too. This app merely hides it." Votes loading, a failed load (with a Retry button), votes that could not be read ("N votes could not be read") and a truncated list ("Result may be incomplete") are shown as warnings, not footnotes. An edited poll says the author edited it and that earlier votes are not counted. |
| Poll, own vote | Not counted locally until the server accepted the control message; a failure is shown on the card. |
| Poll, closing | Offered only to the poll's author, with a confirmation. |
| Location | A card with a map thumbnail (the place pinned on a 3x3 block of tiles, `shared/ui/static-map`, fixed height), the label (title) or "Location", rounded coordinates (full precision is kept), accuracy when it is a GPS fix, and an "Open in Google Maps" link (`https://www.google.com/maps/search/?api=1&query=<lat>,<lng>`, new tab, `noopener noreferrer`, followed only on a click, with a title saying the coordinates are sent to Google). The tiles come from this origin's `/map-tiles/` proxy, never from a third-party host, and are drawn locally: the coordinates live only in the sealed message. While the middle tile loads a skeleton fills the frame; if it cannot be had the frame says "Map preview unavailable" at the same height (the text and the link are still there), so the card never changes size. Tapping the thumbnail opens a larger interactive map (`location-view-dialog`, mounted in the chat shell, read-only). Not offered (plain, non-button thumbnail, no link) during a bulk selection. Out-of-range coordinates show "Invalid location" and no map. See `docs/maps.md`. |
| Unsupported | "Unsupported message" with the reason (unknown type, newer format, malformed contents, misplaced). **Not** shown as text, and not hidden. |
| Vote / close | Control messages are **never** a row in the conversation, a preview, an unread count, a forward, or a plain-message export entry. |

Entry points (poll, location) go through the same guard as the other composer triggers:
`unavailableReason()` covers an unverified member set, a read-only conversation, editing, and a
voice recording, and each submit re-checks it. They are absent in channels (signed posts cannot
carry a sealed payload). The UI offers no edit or forward for a poll or location (the server would still
accept an edit from a modified client; see `docs/tech-debt.md` section 11), and the selection bar
explains why the forward count can be lower than the selection.

The location dialog shares any place: tap or click the map, drag the pin, press Enter on the focused
map (drops the pin at its centre; arrow keys pan, +/- zoom), search by name or address (debounced,
at most 6 results, a listbox with arrow keys / Enter / Escape), or type "lat, lng" (validated, with
the offending half named). "Use my current location" stays as a quick action: the browser is asked
only after that button press, denied / unavailable / timeout / unsupported outcomes are shown inline
and never block the map, search or coordinates, it never retries on its own, and only a GPS fix
carries an accuracy. The title is optional, prefilled from a search result or "Dropped pin" (a title
the user typed is never overwritten). Send stays disabled until a valid place is chosen; the place is
previewed before anything is sent. A one-line note says that tiles and searches go through this
server to OpenStreetMap and that the location itself is end-to-end encrypted. If the tiles cannot be
loaded the map is replaced by a panel with the coordinates and the Google Maps link, and a failed or
rate-limited search says so inline. The payload is unchanged (`label` is the title). See `docs/maps.md`.

### Export

"Export chat history" (chat info) states that the file will contain **decrypted** content, shows
progress (indeterminate while the history length is unknown) and can be cancelled. The file lists a
message that could not be decrypted with its `DecryptStatus` instead of dropping it; contains no keys,
ciphertext or attachment URLs; and lists poll voters only for a public poll. A poll whose votes could not
all be fetched or read is marked `votes_complete: false` (with `votes_fetch_failed`, `votes_truncated`
and `votes_unreadable`) rather than written as if the counts were final, and the done state says how
many messages could not be read.

## Conversation-level states

- **History floor** – "Messages before you joined are unavailable." Permanent, not loading. The
  server withholds pre-join ciphertext entirely so it cannot leak sender, timing, size or reply
  structure.
- **Encryption boundary** – "Messages before this point were not encrypted." Group history from
  before encryption was enabled stays plaintext forever; it is never retroactively sealed.
- **Re-keying** – brief state after a member joins or leaves while the chat opens a new epoch.
- **Send blocked** – the server rejected a send with `409 EPOCH_STALE` because the chat re-keyed
  mid-compose. The client re-encrypts from plaintext and retries automatically; surface it only if
  the retry also fails. The retry happens exactly once, under the same `client_message_id`, sealed
  for `details.current_epoch`; if it fails too the message stays in the list as "Send failed" with
  Retry/Discard.
- **Sending too fast** (HTTP 429 `RATE_LIMITED`) - the server asked us to slow down. The message was
  never accepted, so it stays in the conversation as a failed row with its text and
  `client_message_id` intact: "Not sent - sending too fast, retry in N s." counting down once a second
  (`details.retry_after_seconds`, else `Retry-After`, else 5 s), then "You can retry now." Retry is
  never locked by the countdown and nothing is resent automatically. At most one toast per burst.
  Edit, delete and reactions change nothing locally and show one toast, "Too many requests - try again
  in N s." Parsing lives in `core/http/rate-limit.ts`. On the socket, typing is throttled to one frame
  per chat per second, read receipts are debounced, `RATE_LIMITED` error frames are ignored, and close
  code 4429 reconnects after 30 s or more.
- **Key not shared** (`RETRY_LIMIT_EXCEEDED`) – publishing our sender key failed three times
  (network, 5xx, `EPOCH_CLOSED`, `GRANT_SET_MISMATCH`; waits of 250 ms then 500 ms, roster re-read and
  re-verified each time). Nothing is suspicious, so this is a plain retryable "Not sent" row with its
  own wording, never the roster alarm. An exhausted `EPOCH_CLOSED` is treated like `EPOCH_STALE` and
  re-sealed once for the current epoch first.
- **Read receipts** are per-participant, derived from `GET /chats/{id}/read-state` plus the
  `message_read` broadcast, and shown only on the current user's own sent messages. A private chat
  gets an ordinary single/double tick; a group gets a double tick once every other member has read
  up to that message; until then it stays a single tick, with the partial count available only as the
  tick's tooltip ("Read by N of M") - no "N/M" number is drawn next to the time. `MessageDocument.is_read` – a
  single boolean per message – is not the source for any of this: one member reading a group
  message used to flip it for everyone, which is why this used to be sent-tick-only.
- **Unread messages** (backlog 47) - a chat opened with `unread_count > 0` opens on its first unread
  message, never on the newest one, and opening marks **nothing** read. An "Unread messages" divider
  (`unread-divider` in `ChatStoreService.conversation`) sits before the first message from someone
  else above our read position, and the pane lands with the divider near the top, instantly (no
  animation, reduced motion or not). Our own messages are never unread, so the divider goes after
  them. How the window is loaded:
  - Read position from `GET /chats/{id}/read-state` (our row), or the mark this session last sent if
    that is further along (`sendRead` is debounced, so a quick reopen would otherwise show read
    messages as unread). Fetched on every open, and the divider is decided from it and the messages
    themselves (any message from someone else above it is unread), not from the list's count alone:
    a cold deep link can open before the chat list has loaded, and `GET /chats/{id}` carries no
    count. A list request already in flight is awaited first.
  - More than 25 unread: `GET .../messages/around/{last_read}?limit=50`. If its newer half came back
    at the server's cap (25), the window does not reach the newest message and the view is
    **detached**, as for a jump. Scrolling to its bottom pages forward with the around endpoint on the
    newest loaded id and `limit=100` (there is no `after_id`), merging by id; a newer half under 50
    means the newest message was reached and the view re-attaches. New arrivals while detached are
    not appended (that would leave a hole) but count as unread and are held (up to 1000); on
    re-attach the held ones newer than the window are decrypted oldest first and merged by id, since
    a forward page fetched before they were written does not contain them. Paging also runs once after
    landing and after each page settles, not only on a scroll event, and a page that comes back for
    a window a jump has since replaced is dropped.
  - 25 or fewer, no read position at all (never read anything here), or one the server answers 404
    for (deleted, below a cleared history): the newest page, paged back at most 4 times until the
    position (or, without one, `unread_count` messages from others) is loaded; then counted back
    from the newest. Past the bound, the divider marks the oldest unread loaded.
  - **Progressive read.** The view watches message rows with an `IntersectionObserver` (60% of the
    row, or 60% of the pane for a taller row) and sends the newest one on screen through the
    debounced `sendRead` - only once the opening scroll has landed, and only while the tab is
    visible and focused; refocusing re-reports what is on screen. The observer only says which rows
    to look at; whether a row is on screen is measured at that moment (and the whole set is
    re-measured after the landing scroll), because an entry computed before a programmatic scroll can
    arrive after it - at open that would read the backlog from the bottom position the pane briefly
    had. The mark only moves forward, and only to a message of the open conversation.
    `unread_count` is recounted as the mark moves (exactly, from the loaded messages, when attached;
    by subtracting what was passed when detached), so reaching the bottom reads everything. A message
    arriving in the open chat counts as unread until it is seen, and the old "read on arrival" frame
    is gone. A mark recorded while the socket was down is sent again on reconnect (the server only
    moves marks forward), and the open chat's count is recounted locally after every list reload.
    Every open checks after each await that it is still the current one, so a slow open of one chat
    never writes its history or read position into another.
  - **"To latest" button** - a round button at the bottom right of the list whenever the reader is
    away from the bottom or on a detached window, with the unread count as a badge (99+ above 99).
    Attached, it glides to the bottom (instant under reduced motion); detached, it loads the newest
    page (`returnToLatest`), keeping this visit's divider. New arrivals never pull a reader who has
    scrolled up; they raise the count instead.
  - The divider stays where it was for the whole visit, including after "to latest". The next open
    recomputes it: a chat read to the end opens at the bottom with no divider; one still partly
    unread opens on what is left. A chat with nothing unread opens at the bottom exactly as before.

## Security-critical states

These carry the most weight and should be the least like ordinary chrome.

**Safety number** – 12 groups of 5 digits, plus a QR code. Two users compare it out of band. This
is the **only** defence against the server substituting a public key, so it must be reachable in
one or two taps, not buried. It needs a distinct **key-changed** variant: when a peer's key
changes, the number changes, and the user must be told loudly rather than silently re-trusting.
The number depends on both parties' keys, so confirmations are remembered per pair (own account,
peer): another account of the user's own on the same browser starts unverified instead of raising a
false key-changed alarm, and records from before this keying read as unverified, never as verified.

**Roster verification failure** – the highest-severity state in the app. It should be
unmistakable, block key distribution and sending, and read as "the server may be lying to you."
The backend **cannot** enforce any of this; only the client can.

It has **two distinct causes**, and they are not interchangeable:

- *Binding signature invalid* – a roster entry's X25519 key is not vouched for by that device's own
  Ed25519 signing key, or a signed prekey arrives without a valid signature. This is the stronger
  signal: the signing key is what the peer pins out of band as a safety number, so a key that fails
  its binding is one nobody with the private half ever endorsed.
- *Member set hash mismatch* – the roster disagrees with the commitment stored on the epoch. Cheaper
  and more circumstantial, since the server writes both, but it catches a device inserted or dropped
  after the epoch opened.

Both must block. They are thrown as `RosterVerificationError` (binding failure, code
`ROSTER_VERIFICATION_FAILED`) and its subclass `MemberSetMismatchError` (code `MEMBER_SET_MISMATCH`),
and the chat banner words each differently. They are never retried. Both are classified by **type**, never by
message text – an earlier prefix match silently stopped recognising the binding failure when it was
added, so sending continued and no banner appeared for the failure that matters most.

The check runs in two places, and both must stay in step: `KeyStoreService.verifyRoster` before
wrapping, and `chat-info`, which recomputes independently on the screen that shows the roster.

**Removed from a chat, or the chat was deleted** – both arrive as `chat_deleted` on the socket,
because from this client's side the outcome is identical and there is nothing useful to
distinguish. The chat must disappear from the list, and the conversation pane must navigate away
rather than keep rendering against a chat that no longer exists. Nothing was sent at all before,
so a removed member's client went on showing a conversation they could no longer read or post to
until they happened to reload.

**Owner cannot leave** – an owner has no Leave action available, because a chat with no owner has
nobody who can ever delete it or hand it on. Say so *before* the press, alongside the two ways
out: transfer ownership, or delete the chat. A refusal after the fact tells the user nothing
about what to do instead.

**Destructive confirmations** – transferring ownership, deleting a chat, and revoking a device are
each irreversible and each need a deliberate second step. Deleting a chat in particular must say
"for everyone": in most messengers deleting a conversation removes only your own copy, so the
scope is the thing a user is most likely to misjudge. Revoking a device must not promise more than
it delivers – future messages become unreadable to it, but whatever it already received stays
readable, and no server can take that back.

**Channel badge** – channels are signed but **not** encrypted, deliberately (see
`docs/crypto-spec-v1.md` §6). If the UI shows the same lock as a private chat, it is claiming a
guarantee that does not exist.

## Flow states

- **Unlock** – after login the private bundle is decrypted with the user's password via Argon2id at
  64 MiB. That takes a noticeable moment on purpose; it is what protects the bundle if the database
  is ever disclosed. It needs a real progress state, not a flash of spinner.
- **Password reset** – destroys the identity irrecoverably. All prior history becomes permanently
  unreadable. The UI must say so plainly *before* the user proceeds, not after.
- Ordinary states still apply: empty chat list, loading, offline/reconnecting, message
  sending/sent/failed.

## Context menus

One overlay (`ContextMenuService` + `app-context-menu-host`) serves every custom menu; elements opt in with `[appContextMenu]` and an entries provider.

- **Triggers:** right-click; Menu key or Shift+F10 on the focused element (anchored to it, first item focused); touch press held 500 ms (cancelled by movement beyond 10 px or lifting early; the lifting finger cannot activate an item for 400 ms; the click that ends the press is swallowed).
- **Keyboard:** Up/Down/Home/End, type-ahead by first letter, Right opens a submenu and Left or Escape returns, Enter/Space activate (native button click), Tab or Escape close. Focus goes to the menu and returns to the trigger on action, Escape and Tab (not on an outside click, scroll or resize).
- **Closes on:** outside press, Escape, scroll anywhere, window resize, navigation, or another menu opening.
- **Semantics:** `menu` / `menuitem` / `menuitemcheckbox` (with `aria-checked`), `aria-haspopup`/`aria-expanded` on submenu parents, `aria-disabled` plus a `title` reason on disabled items. Destructive items are red and always followed by a confirmation dialog.
- **What keeps the native menu:** text fields, links and selected text inside a host; hosts whose provider returns no entries (emoji outside "Recently used"); anywhere without `appContextMenu`.
- **Menus that exist:** chat-list rows (pin, move up/down/to top for pinned chats, archive/unarchive, mute submenu, mark unread/read, add to folder, clear history, leave/delete as the server allows: never for private chats, Delete instead of Leave for an owner behind two confirmations), folder rows (edit chats, rename, delete), message bubbles (same builder as the overflow button; a sticker adds View Sticker Set), stickers in the picker and Recently used (View Sticker Set, Remove from Recent), emoji in Recently used, chat members (the same entries as the member profile, plus Message), and stickers in the pack manager.

## Chat list navigation and chat info

- **Chat list views** (`features/chat/chat-nav`): the pill row is gone. Two collapsible sections sit above the list: **Chats** (All chats, Direct, Groups, Channels, Unread) and **Folders** (the user's folders, each with a chat count and an unread badge). Each header is a disclosure button (`aria-expanded`) over a `listbox`; arrows/Home/End move inside a list, Enter/Space select. The collapsed state is remembered in localStorage. The Folders header has **+** (new folder) and **...** (new folder, fold the Chats section, show all chats). Selecting a view filters the list; the rail's Chats/Groups/Channels still pre-select the matching view. A folder row's menu offers Edit chats in folder, Rename and Delete (confirmed). Both Edit and Rename open the one **folder dialog** (name plus a searchable checklist of chats), saved as the complete chat list because the API replaces `chat_ids` wholesale. A failed save keeps the dialog open with its input.
- **Chat info** (panel Profile view and `/chats/:id/info`): a compact header (avatar, name, member count or @username, one verification badge) over tabs. Group/channel: Members (Subscribers) | Settings | Data. Private: Profile | Settings | Data. Members lists, adds and opens members; Settings holds mute and invite links (admins and owners); Data holds export, clear history, and leave/delete. The selected tab is kept for the session. Leave, delete and clear history explain themselves in a confirmation dialog rather than in standing help text; the one standing note is why an owner cannot leave. The member-set alarm stays above the tabs on every tab.
- **Member profile:** clicking or pressing Enter on a member row replaces the tabs with that member's profile and a Back button (Escape also goes back). It shows avatar, name, @username, role, the identity-key status (published is a fact about the roster, not a verification), and offers Safety number, Message (opens or creates the private chat), Save as contact, and, only where the server's rank rules allow, change role, Make owner and Remove (both confirmed). There is no bio: the public user projection the client can read does not carry one.
- **Group avatars:** a group or channel without a picture uses the same coloured monogram circle as a person, coloured from the chat id (so a rename keeps the colour), with the first letter of up to two words of the title. A leading `#`, punctuation and emoji are skipped; a title that is only an emoji shows the emoji; only a title with nothing displayable falls back to the Users (or Hash for a channel) icon. Sizes are the avatar's own, so list row, header, panel, forward picker and invite preview agree.

## Chat row menu: Add to folder

"Add to folder" is always enabled. Its submenu (a bottom sheet on phones) lists the user's folders with a check mark for those that already hold the chat (clicking toggles membership), and ends with "Create new folder", which opens the folder dialog with this chat preselected. The dialog is rendered by the chat shell, not the rail, so it opens even while the rail is absent (only All chats, no folders); once the folder exists the rail comes back. `PATCH /chat-folder/{id}` replaces `chat_ids` wholesale, so a toggle always sends the folder's full current list (`FolderStoreService.toggleChat`).

## Navigation rail

A compact 56 px strip: 44 px tiles, 24 px icons, 6 px side padding, everything centred. Touch targets stay at 44 px; unread badges sit inside the tile, never past the strip's edge. Icon-only controls carry both an `aria-label` and a tooltip. On phones it is the bottom bar as before.

## Archive and pinned order

Both are one member's private arrangement of their own list (`docs/chat-list-state.md`); no other member sees either.

- **Archived chats** are in no view: not All chats, Direct, Groups, Channels, Unread, a folder, the rail badges, or search. They are reached through an **Archived chats** row at the top of All chats (shown only while at least one chat is archived, not over search results), with the chat count and the SUM of unread of the archived chats as a quiet badge. Clicking it opens the archive inside the sidebar (header with a back arrow and "Archived chats"; the rail's selection is not touched, and picking another rail view leaves the archive). An empty archive says so. A search that matches archived chats lists none of them but shows a "N archived chats match" link that opens the archive.
- **A new message does not unarchive a chat** (backend decision): its unread count grows and the Archived row's badge follows, so nothing goes unseen. Unarchiving puts the chat back in place; a pinned chat keeps its pin and position.
- **Archive / Unarchive** are in the chat row's context menu (right-click, long-press, Menu key) and in chat info, Settings. Archiving is optimistic with an **Undo** toast ("Chat archived"); any failure rolls back, reloads the list and shows an error toast.
- **An archived chat opened by link** (`/chats/<id>`) works and shows an "Archived. This chat is not in your chat list." strip with an **Unarchive** button.
- **Pinned block:** pinned chats sit at the top in `pin_position` order, with no label and no rule under them: the pin icon beside the name is the only mark, and the boundary is logical but invisible (a drag never crosses it). New activity never moves one inside the block. A new pin goes to the end. Positions may have gaps, so the client sorts by them and never indexes with them. Pinned archived chats keep their slot (and count toward the limit of 5) but are not shown while archived.
- **Reordering:** by dragging only; the row menu has no Move entries. A mouse or pen drags after a 5 px threshold. A finger **long-presses** (about 300 ms; a swipe before that is a scroll and is left alone), the row lifts with a short vibration where supported, the page stops scrolling under it, and an accent line shows the insertion point; lifting a held row WITHOUT moving it opens the row menu instead, so the menu stays reachable on touch. Escape cancels; the click that ends a drag does not open the chat; text selection is suppressed meanwhile. **Alt+ArrowUp / Alt+ArrowDown** on a focused pinned row is the silent keyboard alternative, announced politely as "Chat moved to position N of M". Only on the unfiltered pinned block: not while searching, not in the archive, not with a single pin. Rows slide to their new place unless `prefers-reduced-motion` is set.
- **Persistence:** the FULL order (hidden and archived pins included, in their slots) is sent with `PUT /chats/pinned-order`; a failure (a 409 stale-view mismatch included) rolls back, reloads and shows a toast. The pin limit (409 `PINNED_CHAT_LIMIT`) shows "You can pin up to 5 chats. Unpin one first."
- **Other devices:** `chat_archive_changed` and `pinned_order_changed` replace local state; an echo equal to the current state is ignored, and while our own request is outstanding its answer is the authority.

## Settings dialog and avatar cropper

Settings is a dialog (`SettingsService` + `app-settings-modal`, mounted in the app root), not a page. Tabs: **Profile** (name, username, bio, avatar; email and phone read-only), **Security** (change password, devices and revoke, prekey rotation, pointer to safety numbers), **Stickers** (the pack manager), **Privacy & data** (what is and is not private, account deletion). There is no About tab; nothing worth showing exists yet.

- **Opening:** the rail's Settings button, or the account menu's Edit profile / Change password. `/settings/profile`, `/settings/password`, `/settings/security|stickers|privacy` and `/stickers/manage` still work: followed from inside the chat shell they cancel the navigation and open the dialog over the current conversation; from a cold load or any other page they redirect to `/chats` and open it there. The guard sits under `authGuard`, so a signed-out visitor never sees the dialog.
- **Keyboard and focus:** `role="dialog"`, `aria-modal`, Tab trapped (a nested cropper or deletion dialog owns focus while open), Escape closes only the topmost layer, focus returns to the button that opened it. The tablist uses manual activation: arrows/Home/End move focus, Enter or Space selects. Vertical on wide screens, horizontal and scrollable on narrow ones, where the dialog is full-screen.
- **Unsaved changes:** closing the dialog or leaving the Profile tab with edited fields or a not-yet-saved new avatar asks "Discard changes?". Everything else saves immediately, so nothing else guards.
- **Avatar cropper** (`shared/ui/avatar-cropper`, reusable): choosing a photo opens a circular crop frame. Drag or arrow keys (Shift for larger steps) pan; wheel, pinch, the slider or +/- zoom (1x to 8x); rotate a quarter turn either way; reset (also `0`). The picture always covers the frame. EXIF orientation is applied, images over 4096px are downscaled on decode, and the result is a 512x512 WebP (PNG where WebP cannot be encoded) uploaded through the normal avatar upload. As before, the new avatar only becomes the profile's once Save is pressed.
- **Cropper failures:** a non-image, an empty or over-30 MB file, and an undecodable image each show their own message in the dialog, with Apply disabled. The picture is drawn on a canvas from an `ImageBitmap`, so no object URL exists to leak; the bitmap is closed on cancel, apply, error and destroy.

## Jumping to a message outside the loaded history

Pinned-message bar, reply quotes and search results can point at a message older than the loaded window. `GET /chats/{id}/pinned-messages` returns full `MessageResponse` objects (the `_id` is the message id, newest first, at most 5), so the bar can render without a second call. To scroll to one that is not loaded:

`GET /chats/{chat_id}/messages/around/{message_id}?limit=50` (limit 1..100, default 50)

- Returns the usual `SuccessResponse[list[MessageResponse]]`, **newest first**, same as `GET /chats/{id}/messages`. The target is always in the list. Up to `limit // 2` newer messages are included; the rest of the budget is older messages, so near the newest end the window is older-heavy and near the oldest end it is shorter.
- Merge by `_id` with the loaded history (the client already dedups and orders by ObjectId); continue paging older with `before_id` = the oldest `_id` returned. To page newer there is no `after_id`; the client asks for the window around its newest loaded message with `limit=100` and keeps the newer half (see *Unread messages*).
- Same history floor and control-message exclusion as the plain listing. Errors: 403 if not a participant, 400 `INVALID_ID` for a malformed id, 404 `MESSAGE_NOT_FOUND` for a message that does not exist, is in another chat, is a control message or lies below the caller's history floor (one answer for all, so it cannot be used to probe other chats).

## Help tips and the help centre

Long explanations do not sit in the interface any more: a surface keeps ONE short line and a **help tip** (a "?") that opens the longer text. The text lives in an in-app **help centre**, in English, on the same origin (no gateway or CSP change).

- **Source of truth.** `src/front/src/app/core/help/`: `help-articles.ts` (the articles, as structured data: title, slug, summary, category and blocks of heading / paragraph / list / callout / link, rendered by Angular templates, never as HTML, so nothing is sanitised and an article cannot carry a script or an arbitrary link), `help-article.model.ts` (`HELP_SLUGS`, the only slugs that exist; a typo is a compile error) and `help-topics.ts` (`HELP_TOPICS`, the registry that maps each tip's key to its short text and target article). `docs/help/` points here.
- **Help tip** (`shared/ui/help-tip`): `<app-help-tip key="devices" />`, or `topic`, `text` and `slug` given directly. A button labelled "Help: &lt;topic&gt;" that opens a `role="tooltip"` popover (`aria-describedby`, `aria-expanded`) on mouse hover, keyboard focus and click or tap. A click or tap pins it; a second one closes it. Escape (consumed, so the dialog behind it stays open), a press outside, scrolling and Tab moving focus away close it. The popover is in the browser's top layer, so a dialog's overflow cannot clip it, and is placed by script inside the viewport (flips above the button when there is no room, never wider than the viewport at 320 px). It holds at most two sentences and a "Learn more" button that opens the help centre on the article.
- **Help centre** (`features/help`, mounted once in the app root): `/help` and `/help/:slug` open it over the chat shell like the other deep-link dialogs (cancelled from inside the shell, redirected to `/chats` on a cold load, under `authGuard`); the tips open it directly through `HelpService`, so it also works over the unlock screen. Search box (title, summary and body, every word required), articles grouped by category, an article view with a Back button and a close button. An unknown slug shows the index and a toast. Full screen on a phone with the header kept in place (`phone-sheet(full)`). Reachable from the account menu ("Help"), the Settings header and every tip.
- **What was shortened to one line plus a tip:** Security (the change-password note, devices and prekey, the pointer to safety numbers), Privacy & data, the profile avatar hint, the safety-number notice, the poll anonymity line, the channel notice, the encryption panel's channel and status lines, the join-invite channel tag, the "add member rotates keys" note in chat info, and the unlock hint about reset.
- **What was deliberately NOT hidden:** every blocking or dangerous warning stays visible and keeps its full text: the key-changed banner and send block, the member-set and roster alarms (chat view, chat info, encryption panel), the safety-number alarms, the account deletion consequences list, the owner-cannot-leave note and the reset consequence on the unlock screen. Some of these gained a tip as an addition, never as a replacement.

## Theme: dark, light, system

The palette has a light variant (see `docs/brand.md`, Tokens and Theme). Nothing about the security states changes with it: every `DecryptStatus` keeps its own placeholder, explanation and tone, and the tones stay accents on top of the bubble rather than fills, so they hold on either theme.

- **Text contrast is 4.5:1 on both themes**, checked by `core/services/theme-tokens.spec.ts`, which reads the tokens the browser resolves for each theme: primary, secondary and placeholder text on every surface, links, the status colours as text and on their tinted panels, the default bubbles, and custom bubble colours on each theme's backdrop.
- **The status colours as text are one step darker on light** (`--mg-danger-text`, `--mg-warning-text`), so a warning, a key-change banner or a member-set alarm is as legible on white as on near-black.
- **A custom bubble colour is judged against the active theme's background.** Text, muted text, accent and the warn and danger colours inside a bubble are derived from the colour composited over the chat background, so switching theme recomputes them (translucent white gets dark text on a light chat and white text on a dark one). The Appearance tab's readability warning uses the same backdrop.
- **The map keeps its tiles at full brightness on light** (dimmed on dark); the safety-number QR card, the media viewer and image overlays do not change with the theme.
- **Per device.** The choice is in `localStorage` (`mg.theme.v1`), not in the account, so it does not follow the user to another device. Signing out does not reset it. The server's appearance document has no theme field.
