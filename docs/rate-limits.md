# Per-user message rate limits

Fixed-window counters in Redis (`app/core/rate_limit.py`), keyed per user id, so one account
cannot flood chats and one noisy user never limits another. Every value is a `Settings` field in
`app/core/config.py` and overridable by an environment variable; the defaults need no `.env` change.

## HTTP

| Endpoint | Scope | Limit |
|---|---|---|
| `POST /messages/` (text, stickers, forwards, poll votes/closes) | `message-send:burst` | 20 / 10 s |
| | `message-send:sustained` | 200 / 10 min |
| | `message-send` (older ceiling, shared with edit) | 300 / 60 s |
| `PUT /messages/{id}` | `message-edit` | 60 / 60 s (plus the shared 300 / 60 s) |
| `DELETE /messages/{id}` | `message-delete` | 60 / 60 s |
| reactions (add / remove) | `message-reaction:burst` | 60 / 10 s (plus older 600 / 60 s) |
| pin / unpin | `message-pin` | 60 / 60 s (unchanged) |
| `POST /files/upload` (attachments) | `upload` | 100 / hour (pre-existing, unchanged) |

Settings: `MSG_SEND_BURST_LIMIT/_WINDOW`, `MSG_SEND_SUSTAINED_LIMIT/_WINDOW`, `MSG_EDIT_*`,
`MSG_DELETE_*`, `MSG_REACTION_BURST_*`. Burst is checked first, so a refused request does not
consume sustained budget.

### Refusal format

`429`, header `Retry-After: <seconds>`, body:

```json
{"status": "error", "error_code": "RATE_LIMITED",
 "message": "You are sending messages too quickly. Please slow down.",
 "details": {"retry_after_seconds": 7}}
```

`details.retry_after_seconds` equals the header and is the time to the end of the tripped window.

## WebSocket (inbound `typing_start`/`typing_stop`, `message_read`)

- Per socket token buckets: typing burst 2 then 1/s (`WS_TYPING_BURST`, `WS_TYPING_PER_SECOND`);
  read burst 5 then 2/s (`WS_READ_BURST`, `WS_READ_PER_SECOND`).
- Per user ceiling across all sockets: 600 frames / 60 s (`WS_USER_FRAME_*`).
- Excess frames are dropped silently, since typing and read marks are best effort and recovered
  over HTTP. At most one `error` frame with `error_code: RATE_LIMITED` is sent per 5 s.
- Only sustained abuse closes the socket: 200 dropped frames within 30 s (`WS_ABUSE_*`) closes it
  with code 4429. Clients should not auto-reconnect immediately on 4429.

## Tests and the bypass

The integration suite sends many messages as one user, which the burst tier would refuse. The
existing test bypass was extended rather than disabling the limiter: when
`RATE_LIMIT_TEST_BYPASS_TOKEN` is set on the server and the request carries the matching
`x-ratelimit-test-bypass` header, the new tiers (`enforce_user_tiers`) are skipped for that request.
With the token unset (the default) this is dead code. The older per-minute ceilings are not
bypassed. `tests/crypto/test_message_rate_limits.py` uses plain fake requests without the header.

Not covered: a limiter outage fails closed (500) like all other limits; windows are fixed, so
up to 2x a quota can pass across a window boundary.
