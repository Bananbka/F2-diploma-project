import { HelpSlug } from './help-article.model';

export interface HelpTopic {
    /** Short name of what the tip is about; becomes the button's label ("Help: <topic>"). */
    readonly topic: string;
    /** One or two sentences, no more. The article has the rest. */
    readonly text: string;
    readonly slug: HelpSlug;
}

/**
 * Every "?" in the interface, keyed. The templates name a key and the wording and target live here, so
 * a link cannot drift out of step with its article and a typo in a key (or a slug) fails to compile.
 * `help.spec` checks that each slug resolves to an article.
 */
export const HELP_TOPICS = {
    passwordChange: {
        topic: 'changing your password',
        text: 'Changing your password keeps your history readable. Only a reset makes past messages unreadable.',
        slug: 'password-change-vs-reset',
    },
    devices: {
        topic: 'devices',
        text: 'Revoke a device you no longer have; your chats re-key right away. It keeps what it already received.',
        slug: 'devices',
    },
    safetyNumbersHub: {
        topic: 'safety numbers',
        text: "Compare safety numbers from the shield in a chat to check nobody swapped your contact's keys.",
        slug: 'safety-numbers',
    },
    prekey: {
        topic: 'signed prekeys',
        text: 'Rotating the prekey limits what a stolen old key can open. Your identity and safety number stay the same.',
        slug: 'epochs-and-rotation',
    },
    privacyOverview: {
        topic: 'what others can see',
        text: 'Your name, username, bio and avatar are public; your email and phone are not. Private and group messages are encrypted; channel posts are not.',
        slug: 'what-others-see',
    },
    avatarPublic: {
        topic: 'your avatar',
        text: 'Your avatar is public and stored unencrypted.',
        slug: 'what-others-see',
    },
    safetyCompare: {
        topic: 'comparing safety numbers',
        text: 'Compare the digits in person or over a channel you trust, not through this app.',
        slug: 'safety-numbers',
    },
    keyChanged: {
        topic: 'key changes',
        text: "A contact's keys changed since you verified them. Compare their safety number again before sending.",
        slug: 'key-changed',
    },
    memberSet: {
        topic: 'member verification',
        text: "The member list or a member's key does not check out, so sending is blocked until it is reviewed.",
        slug: 'key-changed',
    },
    pollAnonymity: {
        topic: 'poll anonymity',
        text: 'The interface hides who voted, but the server and modified clients can still tell.',
        slug: 'poll-anonymity',
    },
    channelSigned: {
        topic: 'signed channels',
        text: 'Posts are signed so you can verify the author, but anyone who can read the channel can read them.',
        slug: 'signed-channels',
    },
    encryptionStatus: {
        topic: 'encryption',
        text: 'Messages are sealed on your device. The key epoch changes whenever the member list does.',
        slug: 'end-to-end-encryption',
    },
    unlockReset: {
        topic: 'resetting your password',
        text: 'A reset discards your keys, so past messages become permanently unreadable.',
        slug: 'password-change-vs-reset',
    },
    deleteAccount: {
        topic: 'deleting your account',
        text: 'Your profile is erased and you are signed out everywhere. You choose whether your messages stay or go.',
        slug: 'delete-account',
    },
    exportHistory: {
        topic: 'exporting a chat',
        text: 'The exported file contains decrypted messages and is not encrypted.',
        slug: 'export',
    },
    archive: {
        topic: 'archive',
        text: 'Archiving only changes your own list. A new message does not bring the chat back.',
        slug: 'archive-pins-folders',
    },
    keyRotation: {
        topic: 'key rotation',
        text: 'Adding or removing a member starts a new key epoch. Someone removed keeps what they already received.',
        slug: 'epochs-and-rotation',
    },
    unreadable: {
        topic: 'unreadable messages',
        text: "This device may not hold the sender's key yet, or the message could not be opened.",
        slug: 'unreadable-messages',
    },
    rateLimits: {
        topic: 'sending limits',
        text: 'The server briefly refuses messages sent very fast. Nothing is lost; retry in a few seconds.',
        slug: 'rate-limits',
    },
    appearance: {
        topic: 'appearance',
        text: 'Text size, font, bubble colours and the chat background change how messages look for you.',
        slug: 'appearance-accessibility',
    },
} as const satisfies Record<string, HelpTopic>;

export type HelpTopicKey = keyof typeof HELP_TOPICS;
