import type { SettingsTab } from '../../features/settings/settings.service';

/**
 * Every article slug, in one place. A help-tip can only name a slug from this list, so a typo is a
 * compile error rather than a dead "Learn more" link, and the spec checks that each one has an article.
 */
export const HELP_SLUGS = [
    'end-to-end-encryption',
    'safety-numbers',
    'key-changed',
    'epochs-and-rotation',
    'signed-channels',
    'unreadable-messages',
    'rate-limits',
    'voice-messages',
    'poll-anonymity',
    'location-sharing',
    'password-change-vs-reset',
    'devices',
    'what-others-see',
    'export',
    'delete-account',
    'archive-pins-folders',
    'appearance-accessibility',
] as const;

export type HelpSlug = (typeof HELP_SLUGS)[number];

export type HelpCategoryId = 'encryption' | 'messages' | 'account' | 'chats';

export interface HelpCategory {
    readonly id: HelpCategoryId;
    readonly label: string;
}

/** Where an in-article link goes: another article, or a tab of the Settings dialog. */
export type HelpLinkTarget = { readonly slug: HelpSlug } | { readonly settings: SettingsTab };

/**
 * Articles are data, not markup: a small set of block types the help centre renders with ordinary
 * Angular templates. Nothing here is ever bound as HTML, so nothing needs sanitising and an article
 * cannot smuggle in a script or a link to somewhere unexpected.
 */
export type HelpBlock =
    | { readonly type: 'heading'; readonly text: string }
    | { readonly type: 'paragraph'; readonly text: string }
    | { readonly type: 'list'; readonly items: readonly string[]; readonly ordered?: boolean }
    | { readonly type: 'callout'; readonly tone: 'info' | 'warning'; readonly title?: string; readonly text: string }
    | { readonly type: 'link'; readonly label: string; readonly to: HelpLinkTarget };

export interface HelpArticle {
    readonly slug: HelpSlug;
    readonly title: string;
    readonly summary: string;
    readonly category: HelpCategoryId;
    readonly blocks: readonly HelpBlock[];
}

/** The text a search matches: title, summary and every piece of body text. */
export function articleSearchText(article: HelpArticle): string {
    const parts: string[] = [article.title, article.summary];
    for (const block of article.blocks) {
        switch (block.type) {
            case 'list':
                parts.push(...block.items);
                break;
            case 'callout':
                parts.push(block.title ?? '', block.text);
                break;
            case 'link':
                parts.push(block.label);
                break;
            default:
                parts.push(block.text);
        }
    }
    return parts.join('\n').toLowerCase();
}
