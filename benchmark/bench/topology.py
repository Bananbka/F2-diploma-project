"""Which seeded users share which chat. Pure, so it is unit-tested without a server."""

from __future__ import annotations

from typing import Any


def plan_topology(n_users: int, kind: str, group_size: int) -> list[dict[str, Any]]:
    """Index-level plan for `n_users` users.

    private  consecutive pairs (0,1), (2,3), ...: every user has exactly one peer.
    group    consecutive blocks of `group_size` (a trailing block of 1 is dropped).
    mixed    both: every user is in one private chat and one group, the group grid shifted by one
             so a user's private peer is not its only group mate.
    The first member of each entry is the chat's owner (creates it, enables encryption).
    """
    if kind not in ("private", "group", "mixed"):
        raise ValueError(f"unknown topology kind {kind!r}")
    chats: list[dict[str, Any]] = []
    if kind in ("private", "mixed"):
        for a in range(0, n_users - 1, 2):
            chats.append({"kind": "private", "members": [a, a + 1]})
    if kind in ("group", "mixed"):
        g = max(2, group_size)
        shift = 1 if kind == "mixed" else 0
        for start in range(0, n_users, g):
            members = [(i + shift) % n_users for i in range(start, min(start + g, n_users))]
            if len(members) >= 2:
                chats.append({"kind": "group", "members": members})
    return chats
