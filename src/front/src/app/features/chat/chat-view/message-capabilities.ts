import { DecryptedMessage } from '../../../core/services/message.service';

/**
 * Whether a message has text a person could copy or edit.
 *
 * A sticker and a voice note are not text messages: whatever caption they carry is incidental, and
 * the composer cannot meaningfully re-seal them. Any attachment of those kinds decides, not the
 * presence of text, so a sticker that somehow got a caption still offers neither Copy text nor Edit.
 */
function isTextlessMedia(message: DecryptedMessage): boolean {
    return message.attachments.some((attachment) => attachment.kind === 'sticker' || attachment.kind === 'audio');
}

/** Copy text needs readable, non-blank text on a message that is a text message (or a captioned photo or file). */
export function canCopyText(message: DecryptedMessage): boolean {
    return message.text !== null && message.text.trim() !== '' && !isTextlessMedia(message);
}

/** Edit needs a message that is not a sticker or a voice note; ownership and decrypt status are checked by the caller. */
export function canEditMedia(message: DecryptedMessage): boolean {
    return !isTextlessMedia(message);
}
