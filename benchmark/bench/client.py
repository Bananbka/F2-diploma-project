"""HTTP + WebSocket plumbing for one virtual user, running inside Locust's gevent loop.

WebSocket library choice: `websocket-client` (synchronous, plain sockets). Locust monkey-patches
the standard library with gevent at import time, so a blocking `ws.recv()` in its own greenlet
yields to every other virtual user exactly like Locust's own HTTP clients do; one process can hold
thousands of sockets. The asyncio-based `websockets` package would need its own event loop per
thread and does not cooperate with gevent's hub, so it is not usable inside Locust users.
"""

from __future__ import annotations

import json
import random
import time
from collections.abc import Callable
from typing import Any
from urllib.parse import quote

import gevent
import websocket  # websocket-client

from bench.config import BenchConfig

BYPASS_HEADER = "x-ratelimit-test-bypass"


class ApiError(Exception):
    def __init__(self, status: int, code: str, body: str) -> None:
        super().__init__(f"{status} {code}: {body[:200]}")
        self.status = status
        self.code = code


class ApiClient:
    """Thin wrapper over Locust's HttpSession: stable stat names, JSON `data`, error codes."""

    def __init__(self, session: Any, cfg: BenchConfig) -> None:
        self.session = session
        self.cfg = cfg

    def _headers(self, path: str) -> dict[str, str]:
        if not self.cfg.bypass_token:
            return {}
        # With limits on, only the IP-keyed auth limits are bypassed (one machine = one address).
        # Everything else, including the per-user send tiers, is enforced as for a real client.
        if self.cfg.limits == "on" and not path.startswith("/auth/"):
            return {}
        return {BYPASS_HEADER: self.cfg.bypass_token}

    def call(
        self,
        method: str,
        path: str,
        *,
        name: str | None = None,
        expected: tuple[int, ...] = (200, 201),
        allow_codes: tuple[str, ...] = (),
        **kwargs: Any,
    ) -> tuple[int, Any]:
        """Returns (status, data). Raises ApiError for any other status. It is counted as a Locust
        failure unless its `error_code` is in `allow_codes` (expected protocol answers such as
        EPOCH_STALE, which the caller handles by re-keying and retrying)."""
        headers = {**self._headers(path), **kwargs.pop("headers", {})}
        with self.session.request(
            method, path, name=name or path, headers=headers, catch_response=True, **kwargs
        ) as resp:
            status = resp.status_code
            try:
                body = resp.json() if resp.content and "json" in resp.headers.get("content-type", "") else None
            except ValueError:
                body = None
            if status in expected:
                resp.success()
                return status, (body or {}).get("data") if isinstance(body, dict) else body
            code = (body or {}).get("error_code", "") if isinstance(body, dict) else ""
            if code and code in allow_codes:
                resp.success()
            else:
                resp.failure(f"{status} {code or (resp.text or '')[:120]}")
            raise ApiError(status, code, resp.text or "")

    def raw_get(self, path: str, *, name: str) -> bytes:
        with self.session.get(path, name=name, headers=self._headers(path), catch_response=True) as resp:
            if resp.status_code != 200:
                resp.failure(f"{resp.status_code}")
                raise ApiError(resp.status_code, "", resp.text[:200])
            resp.success()
            return resp.content

    def access_cookie(self) -> str | None:
        return self.session.cookies.get("access_token")


class WsConnection:
    """One authenticated socket with a reader greenlet, ping heartbeat and auto-reconnect.

    Reconnects present the last `stream_id` seen as `?cursor=`, as the real client does, so the
    server replays what was missed (or answers `resync_required`).
    """

    def __init__(
        self,
        cfg: BenchConfig,
        cookie: Callable[[], str | None],
        on_event: Callable[[dict[str, Any], float], None],
        on_connect: Callable[[float, bool, BaseException | None], None],
    ) -> None:
        self.cfg = cfg
        self._cookie = cookie
        self._on_event = on_event
        self._on_connect = on_connect
        self.ws: websocket.WebSocket | None = None
        self.cursor: str | None = None
        self._stopping = False
        self._greenlets: list[gevent.Greenlet] = []
        self.connected = False

    def connect(self, *, reconnect: bool = False) -> bool:
        url = self.cfg.ws_url
        if self.cursor:
            url += f"?cursor={quote(self.cursor)}"
        t0 = time.perf_counter()
        try:
            token = self._cookie()
            self.ws = websocket.create_connection(
                url,
                header=[f"Origin: {self.cfg.origin}"],
                cookie=f"access_token={token}" if token else None,
                timeout=30,
                enable_multithread=False,
            )
            self.ws.settimeout(None)
        except Exception as exc:  # handshake refused, timeout, connection reset
            self._on_connect((time.perf_counter() - t0) * 1000.0, reconnect, exc)
            return False
        self.connected = True
        self._on_connect((time.perf_counter() - t0) * 1000.0, reconnect, None)
        self._greenlets = [gevent.spawn(self._reader), gevent.spawn(self._heartbeat)]
        return True

    def _reader(self) -> None:
        ws = self.ws
        while not self._stopping and ws is not None:
            try:
                text = ws.recv()
            except Exception:
                break
            received = time.time()
            if not text:
                break
            try:
                event = json.loads(text)
            except ValueError:
                continue
            if event.get("stream_id"):
                self.cursor = event["stream_id"]
            elif event.get("event_type") == "resync_required":
                self.cursor = (event.get("payload") or {}).get("cursor")
            try:
                self._on_event(event, received)
            except Exception:  # a handler bug must not kill the socket
                import traceback

                traceback.print_exc()
        self.connected = False
        if not self._stopping:
            gevent.spawn(self._reconnect_loop)

    def _heartbeat(self) -> None:
        while not self._stopping and self.connected:
            gevent.sleep(self.cfg.ws_ping)
            try:
                if self.ws is not None and self.connected:
                    self.ws.ping()
            except Exception:
                return

    def _reconnect_loop(self) -> None:
        delay = 0.5
        while not self._stopping:
            gevent.sleep(delay * (0.5 + random.random()))
            if self.connect(reconnect=True):
                return
            delay = min(delay * 2, 15.0)

    def drop(self) -> None:
        """Close the socket from the client side; the reader then reconnects (storm test)."""
        try:
            if self.ws is not None:
                self.ws.close()
        except Exception:
            pass

    def close(self) -> None:
        self._stopping = True
        self.connected = False
        try:
            if self.ws is not None:
                self.ws.close()
        except Exception:
            pass
        for g in self._greenlets:
            g.kill(block=False)
