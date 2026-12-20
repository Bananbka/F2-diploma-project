import { HelpArticle, HelpCategory } from './help-article.model';

/** Display order of the categories in the help centre. */
export const HELP_CATEGORIES: readonly HelpCategory[] = [
    { id: 'encryption', label: 'Encryption and keys' },
    { id: 'messages', label: 'Messages' },
    { id: 'account', label: 'Account and data' },
    { id: 'chats', label: 'Chats and appearance' },
];

/**
 * The help centre's content. Written for people, not cryptographers, and kept honest: where the app
 * cannot promise something (metadata, a compromised device, anonymity of a poll) the article says so.
 * The normative detail lives in docs/crypto-spec-v1.md and docs/ui-states.md.
 */
export const HELP_ARTICLES: readonly HelpArticle[] = [
    {
        slug: 'end-to-end-encryption',
        title: 'What "end-to-end encrypted" means here',
        summary: 'Your messages are sealed on your device and opened only on the devices of the people in the chat.',
        category: 'encryption',
        blocks: [
            {
                type: 'paragraph',
                text: 'In private chats and groups, every message is encrypted on your device before it is sent. The server stores and relays ciphertext, which on its own does not reveal what you wrote.',
            },
            {
                type: 'callout',
                tone: 'warning',
                title: 'This does not cover a compromised server',
                text: 'Your password is sent to the server when you register, sign in, change or reset it, or delete your account, and the same password seals your private keys. Someone who controls the server could capture it, open your keys and read your messages. Someone who only copies the database can try to guess a weak password, so choose a strong one.',
            },
            { type: 'heading', text: 'How it works, briefly' },
            {
                type: 'list',
                items: [
                    'Each device has its own identity keys. The private halves never leave the device in the clear: they are kept in a bundle sealed under a key derived from your password. That is why you enter your password to unlock after signing in.',
                    'Every sender has a chain of keys for each chat and moves it forward with every message, so a message key cannot be used to open the ones before it.',
                    'Every message is also signed by its sender. A message whose signature does not verify is shown with a warning instead of as ordinary text.',
                    'When the members of a chat change, the chat moves to a new key epoch (see the article on epochs).',
                ],
            },
            { type: 'heading', text: 'What the server can still see' },
            { type: 'paragraph', text: 'Encryption protects content, not metadata. The server sees:' },
            {
                type: 'list',
                items: [
                    'Who is in which chat and with what role, chat names and descriptions, who sends and when, and how large messages are.',
                    'Which messages are replies or forwards, reactions, pins, how far each person has read, and who is online or typing.',
                    'The name, size and type of every attached file, and the length and waveform of a voice message. The contents are encrypted, these details are not.',
                    'Your contacts (with the names you gave them), your folders and the ids of your devices.',
                    'Your IP address. Sign-ins and other security events are logged with it, and that log is kept for a year.',
                    'Your profile, email address and phone number. Avatars are stored unencrypted.',
                ],
            },
            { type: 'heading', text: 'What encryption cannot protect' },
            {
                type: 'list',
                items: [
                    'People in the chat. Whoever receives a message can read, copy, screenshot and forward it.',
                    'A compromised device. Anything the device holds is exposed to whoever controls it.',
                    'Code delivered by the server. This is a web app, so the server ships the JavaScript that does the encrypting. A signed native app would have a stronger trust model.',
                    'Channels. They are signed, not encrypted, by design.',
                ],
            },
            {
                type: 'callout',
                tone: 'info',
                title: 'Check, do not just trust',
                text: 'The one thing that stops a malicious server from swapping in its own keys is comparing safety numbers with the other person.',
            },
            { type: 'link', label: 'Safety numbers and how to verify them', to: { slug: 'safety-numbers' } },
            { type: 'link', label: 'Signed channels are not encrypted', to: { slug: 'signed-channels' } },
        ],
    },
    {
        slug: 'safety-numbers',
        title: 'Safety numbers and how to verify them',
        summary: 'A fingerprint of the keys you and a contact hold for each other, which you compare outside the app.',
        category: 'encryption',
        blocks: [
            {
                type: 'paragraph',
                text: 'A safety number is 12 groups of 5 digits (shown with a QR code) computed from the signing keys of every active device of you and the other person. Both of you get the same number. If a server swapped in a key of its own, the number you see would no longer match the one your contact sees.',
            },
            { type: 'heading', text: 'How to verify' },
            {
                type: 'list',
                ordered: true,
                items: [
                    'Open the conversation and press the shield in the left rail, or open the member in chat info and choose Safety number.',
                    'Compare the digits, or scan the QR code, with your contact in person or over a channel you already trust. Do not use this app for the comparison, because that is the channel being checked.',
                    'If the digits match, confirm. The app remembers the confirmed number for this pair of accounts.',
                ],
            },
            { type: 'heading', text: 'If they do not match' },
            {
                type: 'paragraph',
                text: 'Stop sending anything sensitive. Either a key really was substituted, or one of you has a new device or has reset their password. Only the other person can tell you which.',
            },
            {
                type: 'callout',
                tone: 'info',
                text: 'Matching digits only prove something if both of you read them from your own screens. Having your contact send you the digits through this same chat proves nothing.',
            },
            { type: 'link', label: 'What the key-changed warning means', to: { slug: 'key-changed' } },
        ],
    },
    {
        slug: 'key-changed',
        title: 'Key changes and what the banner means',
        summary:
            'A contact whose number you verified now has different keys, so sending is blocked until you compare again.',
        category: 'encryption',
        blocks: [
            {
                type: 'paragraph',
                text: 'Once you confirm a safety number, the app remembers it. If it later changes, the chat shows a "Key changed" badge and a warning, and sending is blocked until you open the safety number and compare the new digits.',
            },
            { type: 'heading', text: 'Harmless reasons' },
            {
                type: 'list',
                items: [
                    'Your contact signed in on a new device. Every active device contributes to the number, so adding one changes it.',
                    'Your contact reset their password, which discards their keys and creates new ones.',
                    'Your contact revoked a device.',
                ],
            },
            { type: 'heading', text: 'The worrying reason' },
            {
                type: 'paragraph',
                text: 'A server that wants to read your messages would have to add or substitute a key, and that changes the number as well. The app cannot tell the two cases apart, only your contact can, which is why you check with them.',
            },
            { type: 'heading', text: 'Related warnings' },
            {
                type: 'list',
                items: [
                    "The member list of a chat does not match its commitment, or a member's key is not vouched for by their own signing key. Keys are not distributed and sending is blocked, because a device you do not know about could read your future messages.",
                    'A device you do not recognise is listed under your own account. Check your devices in Settings.',
                ],
            },
            {
                type: 'callout',
                tone: 'warning',
                text: 'These warnings stay visible on purpose. Nothing in the app lets you skip past them, because that would be the moment an attacker is counting on.',
            },
            { type: 'link', label: 'Safety numbers and how to verify them', to: { slug: 'safety-numbers' } },
            { type: 'link', label: 'Review your devices', to: { settings: 'security' } },
        ],
    },
    {
        slug: 'epochs-and-rotation',
        title: 'Epochs, rotation and prekeys',
        summary: 'How chats change their keys when people join or leave, and what a signed prekey adds.',
        category: 'encryption',
        blocks: [
            { type: 'heading', text: 'Key epochs' },
            {
                type: 'paragraph',
                text: 'An epoch is one period in which a chat has a fixed set of members. Each sender shares a fresh key chain with exactly the devices in that set the first time they send in the epoch. When the set changes, a new epoch starts and the next message is sealed under new keys.',
            },
            { type: 'heading', text: 'When a chat rotates' },
            {
                type: 'list',
                items: [
                    'A member leaves or is removed. This is mandatory: it is the only thing that stops them reading what is sent next.',
                    'A member joins and cannot see earlier history.',
                    'A device is revoked.',
                    'Periodically, as a scheduled safeguard.',
                    'A device rotates its signed prekey.',
                    'A role change does not rotate anything: roles are about permissions, not secrecy.',
                ],
            },
            {
                type: 'callout',
                tone: 'info',
                title: 'Removing someone is not erasing',
                text: 'A person who is removed keeps everything they already received. Rotation protects what comes next, not what was already delivered.',
            },
            { type: 'heading', text: 'If your message says it was not sent because the chat re-keyed' },
            {
                type: 'paragraph',
                text: 'If the chat changed epoch while you were typing, the server refuses the message. The app seals it again for the new epoch and retries once by itself. You only see a "Send failed" row if that also fails.',
            },
            { type: 'heading', text: 'Signed prekeys' },
            {
                type: 'paragraph',
                text: "A signed prekey is a second, shorter-lived key that a device publishes next to its identity key. Senders wrap keys to it, so replacing it from time to time means that someone who later steals an old prekey cannot open grants made under a newer one. Rotating it does not change your identity key, your safety number or your chats' membership.",
            },
            {
                type: 'paragraph',
                text: 'The previous prekey is kept for one more rotation so that a key already on its way to you still arrives. A key that stays unopened through a second rotation may no longer be readable, which is one cause of "not readable on this device yet".',
            },
            { type: 'link', label: 'Why a message may be unreadable', to: { slug: 'unreadable-messages' } },
            { type: 'link', label: "Rotate this device's prekey", to: { settings: 'security' } },
        ],
    },
    {
        slug: 'signed-channels',
        title: 'Signed channels are not encrypted',
        summary:
            'Channel posts are signed, so you can verify the author, but anyone who can read the channel can read them.',
        category: 'encryption',
        blocks: [
            {
                type: 'paragraph',
                text: 'A channel is open broadcast. Anyone who can subscribe receives its content, so encrypting it would protect nothing, and distributing keys to thousands of subscribers does not scale. Channels are therefore deliberately outside end-to-end encryption.',
            },
            { type: 'heading', text: 'What you do get' },
            {
                type: 'paragraph',
                text: 'Every post is signed by the person who published it. The signature covers the channel, the author and the exact content, so a post cannot be moved to another channel, attributed to someone else or altered without the signature failing. Only owners and admins can post.',
            },
            { type: 'heading', text: 'What that means in the app' },
            {
                type: 'list',
                items: [
                    'A channel shows a "Signed, not encrypted" badge instead of the encryption mark used in private chats and groups.',
                    'The server and every subscriber can read channel posts.',
                    'Polls and locations are not available in channels, because they travel only inside encrypted messages.',
                ],
            },
            {
                type: 'callout',
                tone: 'warning',
                text: 'Do not post anything in a channel that you would not publish on a public page.',
            },
            { type: 'link', label: 'What end-to-end encrypted means here', to: { slug: 'end-to-end-encryption' } },
        ],
    },
    {
        slug: 'unreadable-messages',
        title: 'Why a message may be "not readable on this device yet"',
        summary: 'Each state a message can be in when it is not simply readable, in plain words.',
        category: 'messages',
        blocks: [
            {
                type: 'paragraph',
                text: 'Every message is checked when it arrives, and the app shows exactly what happened instead of hiding it. These states are different on purpose.',
            },
            { type: 'heading', text: 'Not readable on this device yet' },
            {
                type: 'paragraph',
                text: "This device does not have the sender's key for that message. Often it is temporary: the sender has not shared their key with this device yet, for example because they have not sent since you joined or since you got a new device. It is not a promise that it will resolve. If it stays that way, the key may no longer be available to this device.",
            },
            { type: 'heading', text: 'Signature did not verify' },
            {
                type: 'paragraph',
                text: 'The message opened, but it was not signed by who it claims to be from. Treat the content as possibly forged.',
            },
            { type: 'heading', text: 'Could not be decrypted' },
            {
                type: 'paragraph',
                text: 'Decryption failed outright. Possible causes are tampering, a key that was already used, or a stale key grant. The original content is not recoverable on this device.',
            },
            { type: 'heading', text: 'Permanently unreadable' },
            {
                type: 'paragraph',
                text: 'The message was encrypted with the scheme the app used before it moved to the current one. No key can open it any more, so this is final, not loading.',
            },
            { type: 'heading', text: 'Not encrypted' },
            {
                type: 'paragraph',
                text: 'A channel post, or an old group message from before encryption was turned on. It is shown without the encryption mark, because it was never encrypted.',
            },
            { type: 'heading', text: 'Notes you may see in the conversation' },
            {
                type: 'list',
                items: [
                    '"Messages before you joined are unavailable": the server withholds history from before you joined, so it cannot leak anything about it. This is permanent.',
                    '"Messages before this point were not encrypted": group history from before encryption was enabled stays unencrypted and is never sealed afterwards.',
                ],
            },
            { type: 'link', label: 'Epochs, rotation and prekeys', to: { slug: 'epochs-and-rotation' } },
            { type: 'link', label: 'Change password versus reset password', to: { slug: 'password-change-vs-reset' } },
        ],
    },
    {
        slug: 'rate-limits',
        title: 'Sending too fast',
        summary: 'The server limits how quickly one account can send, so a message may be refused for a few seconds.',
        category: 'messages',
        blocks: [
            {
                type: 'paragraph',
                text: 'To stop one account flooding chats, the server limits how many messages it accepts: 20 in 10 seconds, 200 in 10 minutes and 300 in a minute (edits and deletes share their own, lower limits, and uploads are limited per hour). Ordinary conversation never gets close.',
            },
            { type: 'heading', text: 'What you see' },
            {
                type: 'list',
                items: [
                    'A message that was refused stays in the conversation as "Not sent", with your text intact and a countdown such as "retry in 7 s".',
                    'Retry is never locked by the countdown, and nothing is resent by itself.',
                    'Editing, deleting or reacting too fast shows a short notice with the time to wait.',
                ],
            },
            {
                type: 'paragraph',
                text: 'The limits are counted per account, so another person sending a lot does not slow you down.',
            },
        ],
    },
    {
        slug: 'voice-messages',
        title: 'Voice messages',
        summary: "Recorded on your device, encrypted before upload, and playable only by the chat's members.",
        category: 'messages',
        blocks: [
            {
                type: 'paragraph',
                text: 'A voice message is recorded in your browser, and the audio is encrypted on your device before it is uploaded, the same way every attachment is. The server stores an encrypted file it cannot play.',
            },
            { type: 'heading', text: 'Microphone access' },
            {
                type: 'list',
                items: [
                    "Your browser asks for permission the first time. If you refuse, you are told the microphone is blocked; allow it in the browser's site settings to use it again.",
                    'Browsers only offer the microphone on a secure page (HTTPS or localhost).',
                    'Cancelling or sending a recording releases the microphone.',
                ],
            },
            { type: 'heading', text: 'If a voice message will not play' },
            {
                type: 'paragraph',
                text: 'It follows the same rules as any message. If this device cannot open the message, the audio is not shown either.',
            },
            { type: 'link', label: 'Why a message may be unreadable', to: { slug: 'unreadable-messages' } },
        ],
    },
    {
        slug: 'poll-anonymity',
        title: 'Poll anonymity has limits',
        summary: 'An anonymous poll hides who voted for what in the interface, but the system itself can still tell.',
        category: 'messages',
        blocks: [
            {
                type: 'paragraph',
                text: 'In a public poll the results show who voted for each option. In an anonymous poll the interface shows counts only.',
            },
            {
                type: 'callout',
                tone: 'warning',
                title: 'Anonymous in the interface only',
                text: "Every vote is signed with the voter's own key, so it is always tied to an account. The server knows who voted, and another member using a modified client could see it too. This app merely hides it.",
            },
            { type: 'heading', text: 'What this means for you' },
            {
                type: 'list',
                items: [
                    'Use an anonymous poll to keep the chat window tidy, not to protect someone who must not be identified.',
                    "Votes are counted by each person's own app after opening them, not by the server. A vote that cannot be read is reported rather than silently dropped.",
                    'If the author edits a poll, votes cast before the edit are not counted. Only the author can close a poll.',
                    'Polls work in private chats and groups, not in channels.',
                ],
            },
            { type: 'link', label: 'What end-to-end encrypted means here', to: { slug: 'end-to-end-encryption' } },
        ],
    },
    {
        slug: 'location-sharing',
        title: 'Sharing a location',
        summary: 'What is sent when you share a place, who can read it, and what stays out of the encrypted message.',
        category: 'messages',
        blocks: [
            {
                type: 'paragraph',
                text: 'A location is a message like any other: its coordinates, an optional label and the accuracy are sealed inside the encrypted message, so the server stores it as ciphertext.',
            },
            { type: 'heading', text: 'What is and is not sent' },
            {
                type: 'list',
                items: [
                    'Nothing is requested from your device until you press the button, and your browser asks for permission first.',
                    'You see a preview of the coordinates before anything is sent, and nothing is sent without your confirmation.',
                    'It is a single position, not live tracking. It does not update after it is sent.',
                    'The card shows rounded coordinates; the message keeps the full precision you chose to send.',
                ],
            },
            { type: 'heading', text: 'Maps' },
            {
                type: 'paragraph',
                text: "The encrypted message does not carry a map. The app draws one with OpenStreetMap images fetched through this app's server as soon as a location is shown, so OpenStreetMap does not get your network address, but it and the server can tell which area is being looked at.",
            },
            {
                type: 'paragraph',
                text: 'What you type into the place search is sent to OpenStreetMap through the server. Opening the Google Maps link is different: Google then receives the coordinates and your network address. None of this is covered by the encryption of the chat.',
            },
            {
                type: 'callout',
                tone: 'warning',
                text: 'Everyone in the chat keeps the location you sent, as they keep any message. Sharing your home or workplace with a group shares it with every member, now and in the future.',
            },
            {
                type: 'paragraph',
                text: 'Locations cannot be sent in channels, and a location is only shown for a message this device could open. Browsers offer location only on a secure page (HTTPS or localhost).',
            },
        ],
    },
    {
        slug: 'password-change-vs-reset',
        title: 'Change password versus reset password',
        summary:
            'Changing keeps your history readable. Resetting cannot, so only reset if you have forgotten the password.',
        category: 'account',
        blocks: [
            { type: 'heading', text: 'Changing your password' },
            {
                type: 'paragraph',
                text: 'The app unseals your keys with the old password and seals them again under the new one, and checks that the new bundle opens before sending anything to the server. Your message history stays readable. Your other devices are signed out and need the new password to unlock.',
            },
            { type: 'heading', text: 'Resetting your password' },
            {
                type: 'paragraph',
                text: 'A reset is for someone who no longer knows their password. Your keys were sealed under that password, so they cannot be recovered: they are discarded and new ones are created. Messages that were sent to you before the reset become permanently unreadable, and every device is signed out.',
            },
            {
                type: 'callout',
                tone: 'warning',
                text: 'If you still know your password, always change it instead of resetting it. A reset also changes your safety number, so your contacts will see a key change.',
            },
            { type: 'link', label: 'Change password', to: { settings: 'security' } },
            { type: 'link', label: 'What the key-changed warning means', to: { slug: 'key-changed' } },
        ],
    },
    {
        slug: 'devices',
        title: 'Devices and revoking',
        summary: 'Every device that has published keys is listed in Security. Revoke the ones you no longer have.',
        category: 'account',
        blocks: [
            {
                type: 'paragraph',
                text: 'Each browser or device you sign in on gets its own keys. They are listed under "Your devices" in Settings, Security, with the key version and the date the device was added.',
            },
            { type: 'heading', text: 'Revoking a device' },
            {
                type: 'list',
                items: [
                    'Revoke a device you lost or no longer use. Your encrypted chats start a new epoch right away, so nothing sent afterwards can be opened with the keys that device holds.',
                    'The device keeps whatever it already received. No server can take that back.',
                    'You cannot revoke the device you are using, or your last remaining device.',
                    'If you see a device you do not recognise, revoke it, then change your password.',
                ],
            },
            {
                type: 'paragraph',
                text: 'Devices also feed into safety numbers: adding or revoking one changes the number your contacts see.',
            },
            { type: 'link', label: 'Open your devices', to: { settings: 'security' } },
            { type: 'link', label: 'Epochs, rotation and prekeys', to: { slug: 'epochs-and-rotation' } },
        ],
    },
    {
        slug: 'what-others-see',
        title: 'What other people can see about you',
        summary: 'Your name, username, bio and avatar are public. Your email and phone are not.',
        category: 'account',
        blocks: [
            {
                type: 'list',
                items: [
                    'Visible to anyone who can find you: full name, username, bio and avatar.',
                    'Not shown to other people: your email address and phone number. Someone who knows your exact phone number can find your account with it only if you turn on "Find me by phone number" (off by default).',
                    'People who share a chat with you can see when you are online or typing, and how far you have read (read receipts). You can turn each off under Settings, Privacy & data; if you do, you stop seeing it for other people too.',
                    'Message content in private chats and groups is end-to-end encrypted; the server stores ciphertext only.',
                    'The server does see metadata: your chats, contacts and folders, when you send, message sizes, attachment names, sizes and types, your device ids, how far you have read, when you are online or typing, and your IP address, which a security log keeps for a year.',
                ],
            },
            { type: 'heading', text: 'Profile photo' },
            {
                type: 'paragraph',
                text: 'Choose a photo, then position it inside the circle. Because the avatar is stored unencrypted, it is visible to anyone who can see your profile.',
            },
            { type: 'link', label: 'What end-to-end encrypted means here', to: { slug: 'end-to-end-encryption' } },
            { type: 'link', label: 'Edit your profile', to: { settings: 'profile' } },
        ],
    },
    {
        slug: 'export',
        title: 'Exporting a chat',
        summary: 'Saves a readable copy of a conversation as a JSON file on this device.',
        category: 'account',
        blocks: [
            {
                type: 'paragraph',
                text: 'Open the chat info of a chat and choose "Export chat history" under Data. The app decrypts the history on this device and builds the file locally. Progress is shown and you can cancel at any time.',
            },
            {
                type: 'callout',
                tone: 'warning',
                title: 'The file is not encrypted',
                text: 'It contains the decrypted text of the conversation. Store and share it like any other private document.',
            },
            { type: 'heading', text: 'What is in the file' },
            {
                type: 'list',
                items: [
                    'The chat, its members (names as they are today) and the messages with time, sender, replies and forwards.',
                    'Polls with question, options and totals; voters only for a public poll. If the votes could not all be loaded or read, the poll is marked incomplete.',
                    'Locations. For attachments only the file name, type and size.',
                    'A message that could not be decrypted, listed with its state instead of being dropped.',
                ],
            },
            {
                type: 'paragraph',
                text: 'The file never contains keys, ciphertext or attachment addresses.',
            },
        ],
    },
    {
        slug: 'delete-account',
        title: 'Deleting your account',
        summary: 'Erases your profile and signs you out everywhere. You choose whether your messages stay or go.',
        category: 'account',
        blocks: [
            {
                type: 'paragraph',
                text: 'Delete account is under Settings, Privacy & data. You must enter your password to confirm, and it cannot be undone. You can download a copy of your data first.',
            },
            { type: 'heading', text: 'What happens' },
            {
                type: 'list',
                items: [
                    'Your name, username, email, phone number, bio and avatar are erased, and you are signed out of every device.',
                    'You choose what happens to your messages. "Keep them": they stay in other people\'s chats, still readable to them, and show "Deleted user" as the author. "Delete all my messages": the server removes everything you sent, with its attachments, in every chat. This runs in the background and can take a little while.',
                    'Private chats with you become read-only for the other person.',
                    'Groups you own pass to their longest-standing admin, otherwise to their oldest member. A group with nobody else in it is deleted.',
                    'Your contacts, folders and sticker packs are deleted. Every encrypted chat you were in starts a new epoch.',
                ],
            },
            {
                type: 'callout',
                tone: 'warning',
                text: 'If you want a copy of any conversation, export it first.',
            },
            { type: 'link', label: 'Exporting a chat', to: { slug: 'export' } },
        ],
    },
    {
        slug: 'archive-pins-folders',
        title: 'Archive, pins and folders',
        summary: 'Private ways to arrange your own chat list. Nobody else sees them.',
        category: 'chats',
        blocks: [
            {
                type: 'paragraph',
                text: 'Archiving, pinning and folders only change your own list. Other members never see them and the chats themselves are untouched.',
            },
            { type: 'heading', text: 'Archive' },
            {
                type: 'list',
                items: [
                    'Archive a chat from its context menu (right-click or press and hold) or from chat info. An Undo notice appears.',
                    'Archived chats leave every view and search. They are under the "Archived chats" row at the top of All chats, which shows the total of their unread messages.',
                    'A new message does not bring an archived chat back, but its unread count still grows. Unarchive it to put it back exactly where it was.',
                ],
            },
            { type: 'heading', text: 'Pins' },
            {
                type: 'list',
                items: [
                    'You can pin up to 5 chats. They stay at the top, in the order you choose, and new activity never moves them.',
                    'To reorder, drag a pinned chat. On a touch screen press and hold first. With a keyboard, use Alt with the up or down arrow on a focused pinned chat.',
                ],
            },
            { type: 'heading', text: 'Folders' },
            {
                type: 'paragraph',
                text: 'A folder is a named group of your chats. "Add to folder" in a chat\'s menu lists your folders, or creates a new one with that chat in it. Folders are managed in Settings, Folders.',
            },
            { type: 'link', label: 'Manage folders', to: { settings: 'folders' } },
        ],
    },
    {
        slug: 'appearance-accessibility',
        title: 'Appearance and accessibility',
        summary:
            'Text size, font, bubble colours, message shape and chat background, plus how the app works without a mouse.',
        category: 'chats',
        blocks: [
            {
                type: 'paragraph',
                text: 'Settings, Appearance changes how messages look for you only. Bubble colours are stored with your account and follow you to other devices. The app has one dark palette.',
            },
            { type: 'heading', text: 'What you can change' },
            {
                type: 'list',
                items: [
                    'Message text size and font.',
                    "Bubble colours for your messages and for others', including opacity. Text colour is chosen automatically so it stays readable on the colour you pick.",
                    'The shape of message bubbles.',
                    'The chat background: a colour, a gradient or a picture. You are warned when a see-through bubble over a gradient cannot stay readable everywhere.',
                ],
            },
            { type: 'heading', text: 'Accessibility' },
            {
                type: 'list',
                items: [
                    'Everything can be reached with the keyboard. Escape closes the topmost dialog, menu or tooltip, and focus returns to what opened it.',
                    'Right-click menus also open with the Menu key or Shift and F10, and on touch with a press and hold.',
                    'Where the app animates, it follows the reduced-motion setting of your system.',
                    'Text and the states of messages are conveyed with words and icons, not by colour alone.',
                    'On a phone, dialogs open as full screens and the layout never needs sideways scrolling.',
                ],
            },
            { type: 'link', label: 'Open Appearance', to: { settings: 'appearance' } },
        ],
    },
];
