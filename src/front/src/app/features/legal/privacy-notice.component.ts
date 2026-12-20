import { ChangeDetectionStrategy, Component, inject } from '@angular/core';
import { Title } from '@angular/platform-browser';
import { RouterLink } from '@angular/router';

import { LEGAL_EFFECTIVE_DATE, LEGAL_VERSION } from '../../core/legal/legal-version';
import { LegalShellComponent } from './legal-shell.component';

interface KeptRow {
    what: string;
    why: string;
    basis: string;
    howLong: string;
    wide?: boolean;
}

interface Right {
    title: string;
    text: string;
    link: string;
    /** An in-app path, or empty when the link scrolls to the controller section of this page. */
    to: string;
}

/**
 * The public Privacy Notice (`/privacy`).
 *
 * Written from what the server and the client actually do (`docs/gdpr-audit.md`). Facts the project
 * does not own are visible bracketed placeholders, never invented values: the controller, the contact
 * address, the supervisory authority, the mail provider and the server-log retention period.
 */
@Component({
    selector: 'app-privacy-notice',
    imports: [RouterLink, LegalShellComponent],
    templateUrl: './privacy-notice.component.html',
    styleUrl: './privacy-notice.component.scss',
    changeDetection: ChangeDetectionStrategy.OnPush,
})
export class PrivacyNoticeComponent {
    readonly version = LEGAL_VERSION;
    readonly effective = LEGAL_EFFECTIVE_DATE;

    readonly hidden = [
        'The text of messages in private chats and groups',
        'The contents of attachments and voice messages',
        'Your private encryption keys',
    ];

    readonly visible = [
        'Who is in which chat, and when and how much they write',
        'File names and sizes, and the length of voice messages',
        'Channel posts: they are signed, not encrypted',
        'Your IP address when you sign in',
    ];

    readonly kept: KeptRow[] = [
        {
            what: 'Name, username, bio, avatar',
            why: 'Show you to others so they can find you',
            basis: 'Contract (providing the service)',
            howLong: 'Until you delete your account',
        },
        {
            what: 'Email',
            why: 'Sign-in, verification, password recovery',
            basis: 'Contract',
            howLong: 'Until you delete your account; unverified accounts: 72 hours',
        },
        {
            what: 'Phone (optional)',
            why: 'Lookup by exact number',
            basis: 'Your consent',
            howLong: 'Until you remove it or delete your account',
        },
        {
            what: 'Chats, members, message times and sizes',
            why: 'Deliver messages',
            basis: 'Contract',
            howLong: 'While the chat exists; after you delete your account your messages show as “Deleted user”, unless you chose to delete them',
        },
        {
            what: 'Security log: sign-ins, password changes, devices, IP',
            why: 'Protect your account, investigate abuse',
            basis: 'Legitimate interest',
            howLong: '365 days',
        },
        {
            what: 'Contacts, folders, settings',
            why: 'Your own lists and appearance',
            basis: 'Contract',
            howLong: 'Until you delete your account',
        },
        {
            what: 'Server logs (shortened IP, request path)',
            why: 'Security and fault-finding',
            basis: 'Legitimate interest',
            howLong: '[TO AGREE: e.g. 14 days]',
            wide: true,
        },
    ];

    readonly rights: Right[] = [
        {
            title: 'Get a copy of your data',
            text: 'An archive with your profile, contacts, devices, sign-in history and your own decrypted messages.',
            link: 'Download in settings',
            to: '/settings/privacy',
        },
        {
            title: 'Correct your data',
            text: 'You can change your name, bio, email and phone yourself.',
            link: 'Open profile',
            to: '/settings/profile',
        },
        {
            title: 'Delete your account',
            text: 'Your profile is erased. You choose whether your messages go too.',
            link: 'Delete account',
            to: '/settings/privacy',
        },
        {
            title: 'Limit what others see',
            text: 'Turn off online status, typing, read receipts and phone lookup.',
            link: 'Privacy settings',
            to: '/settings/privacy',
        },
        {
            title: 'Object to processing',
            text: 'You can object to processing that relies on legitimate interest.',
            link: 'Write to us',
            to: '',
        },
        {
            title: 'Complain',
            text: 'To the data protection supervisory authority.',
            link: 'Authority contacts',
            to: '',
        },
    ];

    scrollToController(event: Event): void {
        event.preventDefault();
        document.getElementById('controller')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }

    constructor() {
        inject(Title).setTitle('Privacy Notice · Mess&Gags');
    }
}
