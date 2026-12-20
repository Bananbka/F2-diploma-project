# Security help

> The help articles now live in the app: `src/front/src/app/core/help/help-articles.ts` (shown in the in-app help centre, reached from any "?" tip, the account menu or `/help`). That file is the source; this page is kept only as a plain-text overview and may lag behind it. See `docs/ui-states.md`, "Help tips and the help centre".

Longer explanations that used to sit inside Settings. The interface keeps one short line per section;
the detail lives here.

## Changing your password versus resetting it

When you change your password, your encryption keys are unsealed with the old password and sealed again
under the new one. The app checks that the re-sealed bundle opens before anything is sent to the server.
Your message history stays readable, and your other devices are signed out and need the new password to
unlock.

A password reset is different. It is for someone who no longer knows their password, so the keys cannot be
unsealed. They are discarded, and messages that were sent before the reset become permanently unreadable.
If you still know your password, always change it instead of resetting it.

## Safety numbers

A safety number is a fingerprint of the keys you and a contact hold for each other. If someone swapped a
contact's keys on the server, the number would change. To check, open a conversation, use the shield in the
left rail, and compare the number (or scan the QR code) with your contact over another channel. Once you
confirm a number, the app remembers it and warns you if it ever changes.

Compare the digits in person, or over a channel you already trust, never through this app itself. If they
match, no key has been substituted between the two of you and the conversation is private. If they do not
match, stop and do not send anything sensitive: either a key really was swapped or one of you has a new
device, and only the other person can tell you which.

## Devices and revoking

Each device that has published keys appears under "Your devices". Revoke a device you no longer have. Your
encrypted chats re-key immediately, so nothing sent afterwards can be read with the keys that device holds.
It keeps whatever it already received, which no server can take back. The device you are using, and the last
remaining device, cannot be revoked.

## Signed prekey rotation

Rotating a signed prekey is meant to give forward secrecy to future messages: after one further rotation,
someone who stole a device's keys could no longer use them to open messages sent under an older prekey. The
most recently retired prekey is kept for one extra rotation so a message already in flight still arrives.
Rotation does not change your identity key or re-key any chat.

## What other people can see

Your name, username, bio and avatar are visible to anyone who can find you. The avatar is stored
unencrypted. Your email and phone number are not shown to other people.

Message content in private chats and groups is end-to-end encrypted, and the server stores only ciphertext.
To keep a copy of a conversation, use "Export chat history" on that chat's info screen.

## Profile photo

Choose a photo, then position it inside the circle. Because the avatar is stored unencrypted, it is visible
to anyone who can see your profile.
