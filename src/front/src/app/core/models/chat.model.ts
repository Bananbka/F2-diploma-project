import { MessageResponse } from './crypto.model';

export type ChatType = 'private' | 'group' | 'channel';
export type ParticipantRole = 'owner' | 'admin' | 'member';

export interface ChatParticipant {
    user_id: string;
    role: ParticipantRole;
    joined_at: string;
}

/**
 * One participant's read high-water mark for a chat, from `GET /chats/{id}/read-state`.
 *
 * Deliberately per-user rather than a per-message flag: a single shared boolean per message would
 * mean one member reading a group message marked it read for everyone.
 * `last_read_message_id` is a canonical (lowercase, 24-hex-char) Mongo ObjectId string, or `null`
 * if this participant has never marked anything read — safe to compare directly against a
 * message's own `_id` with plain string `>=`.
 */
export interface ParticipantReadState {
    user_id: string;
    last_read_message_id: string | null;
}

export interface Chat {
    id: string;
    chat_type: ChatType;
    title: string | null;
    avatar_url: string | null;
    unread_count: number;
    /**
     * The full raw message document, opaque under E2E — the client must decrypt it to render a
     * preview, and can only do so for chats whose sender chains it already holds.
     */
    last_message: MessageResponse | null;
    created_at: string;
    updated_at: string | null;
    /**
     * Empty on `GET /chats/`: `enrich_chats_with_mongo_data` returns plain dicts with no
     * participants key and Pydantic falls back to the default. Only `GET /chats/{id}` populates it.
     */
    participants: ChatParticipant[];
    /**
     * Per-user mute state for the calling user only — never a property of the chat itself, and
     * never broadcast over the socket. `is_muted` is a computed field the server derives from
     * `muted_until` against the current time, so the client does not need to compare it to `now`
     * itself (and would otherwise disagree with the server near the expiry instant).
     */
    muted_until: string | null;
    is_muted: boolean;
    /**
     * Per-user list arrangement, from the caller's own participant row; never visible to other
     * members. `pinned_at` doubles as pin order (newest pin first). `marked_unread` is a manual
     * "come back to this" flag that does not move the read position. Optional so a response from a
     * server that predates them reads as "not pinned, not flagged".
     */
    /**
     * The caller's role in this chat, from the chat list itself (the list carries no roster).
     * Absent or null means unknown, and callers must not guess a role from that.
     */
    my_role?: ParticipantRole | null;
    is_pinned?: boolean;
    pinned_at?: string | null;
    /**
     * Order key inside the caller's pinned block: 0-based, `null` when unpinned. Positions can have
     * gaps (a pinned chat that was left), so the list is sorted by it and never indexed with it.
     */
    pin_position?: number | null;
    /** Archived for the caller only. Archived chats are still listed; the client groups them. */
    is_archived?: boolean;
    marked_unread?: boolean;
    /**
     * Private chats only: the other party deleted their account. The history stays readable and
     * verifiable, but the server refuses new messages (409 `PEER_DELETED`), so the chat is
     * read-only. Absent means false.
     */
    peer_is_deleted?: boolean;
}

export interface UserProfile {
    id: string;
    full_name: string;
    username: string;
    email: string;
    /** Optional since the GDPR work: an account may have no phone number at all. */
    phone_number: string | null;
    public_key: string;
    bio: string | null;
    avatar_url: string | null;
    is_active: boolean;
    is_deleted?: boolean;
    /** The terms version this account accepted; null or absent for an account that predates the terms. */
    terms_version?: string | null;
    terms_accepted_at?: string | null;
}

export interface UserSearchResult {
    id: string;
    full_name: string;
    username: string;
    avatar_url: string | null;
    /**
     * The account was deleted. The server already substitutes a neutral name and no avatar; this
     * flag is what the UI keys its "Deleted user" treatment on, so it never has to guess from text.
     */
    is_deleted?: boolean;
}

export interface Contact {
    owner_id: string;
    contact_id: string;
    alias_name: string | null;
    user: UserSearchResult;
}

/**
 * `POST/GET /chats/{id}/invite-links`. `is_active` is a computed field the server derives from
 * `revoked_at`/`expires_at`/`max_uses` vs `use_count` — mirrored here as a plain boolean rather
 * than re-derived client-side, so this can never disagree with the server about whether a link
 * near its expiry or use cap is still usable.
 */
export interface InviteLink {
    id: string;
    chat_id: string;
    token: string;
    created_by: string | null;
    created_at: string;
    expires_at: string | null;
    max_uses: number | null;
    use_count: number;
    revoked_at: string | null;
    is_active: boolean;
}

/**
 * `GET /invite-links/{token}`. Deliberately narrow — title, avatar, chat type and a member
 * *count*, never the roster — so previewing a link never discloses more than deciding whether to
 * join requires.
 */
export interface InviteLinkPreview {
    chat_id: string;
    chat_type: ChatType;
    title: string | null;
    avatar_url: string | null;
    member_count: number;
}

/** `POST /invite-links/join`. `already_member` is a clean no-op signal, not an error. */
export interface InviteLinkJoinResult {
    chat_id: string;
    already_member: boolean;
}
