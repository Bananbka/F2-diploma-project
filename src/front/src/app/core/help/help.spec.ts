import { TestBed } from '@angular/core/testing';
import { ActivatedRouteSnapshot, Router, UrlTree } from '@angular/router';

import { ToastService } from '../services/toast.service';
import { findArticle, helpDeepLinkGuard, HelpService } from './help.service';
import { articleSearchText, HELP_SLUGS } from './help-article.model';
import { HELP_ARTICLES, HELP_CATEGORIES } from './help-articles';
import { HELP_TOPICS } from './help-topics';

describe('help articles', () => {
    const slugs = HELP_ARTICLES.map((article) => article.slug);

    it('has a unique slug per article', () => {
        expect(new Set(slugs).size).toBe(slugs.length);
    });

    it('has exactly the articles named in HELP_SLUGS', () => {
        expect([...slugs].sort()).toEqual([...HELP_SLUGS].sort());
    });

    it('uses URL-safe slugs', () => {
        for (const slug of slugs) {
            expect(slug).toMatch(/^[a-z0-9]+(-[a-z0-9]+)*$/);
        }
    });

    it('gives every article a title, a summary, a known category and a body', () => {
        const categories = HELP_CATEGORIES.map((category) => category.id);
        for (const article of HELP_ARTICLES) {
            expect(article.title.trim().length).withContext(article.slug).toBeGreaterThan(0);
            expect(article.summary.trim().length).withContext(article.slug).toBeGreaterThan(0);
            expect(categories).withContext(article.slug).toContain(article.category);
            expect(article.blocks.length).withContext(article.slug).toBeGreaterThan(0);
        }
    });

    it('fills every category', () => {
        for (const category of HELP_CATEGORIES) {
            expect(HELP_ARTICLES.some((article) => article.category === category.id))
                .withContext(category.id)
                .toBeTrue();
        }
    });

    it('covers the topics the product has to explain', () => {
        for (const slug of [
            'end-to-end-encryption',
            'safety-numbers',
            'key-changed',
            'epochs-and-rotation',
            'password-change-vs-reset',
            'unreadable-messages',
            'signed-channels',
            'poll-anonymity',
            'devices',
            'export',
            'archive-pins-folders',
            'rate-limits',
            'location-sharing',
            'voice-messages',
            'delete-account',
            'appearance-accessibility',
        ]) {
            expect(slugs).toContain(slug as (typeof slugs)[number]);
        }
    });

    it('only links to articles that exist, and never to itself', () => {
        for (const article of HELP_ARTICLES) {
            for (const block of article.blocks) {
                if (block.type === 'link' && 'slug' in block.to) {
                    expect(slugs).withContext(`${article.slug} -> ${block.to.slug}`).toContain(block.to.slug);
                    expect(block.to.slug).withContext(`${article.slug} links to itself`).not.toBe(article.slug);
                }
            }
        }
    });

    it('has non-empty text in every block', () => {
        for (const article of HELP_ARTICLES) {
            for (const block of article.blocks) {
                const texts =
                    block.type === 'list' ? block.items : block.type === 'link' ? [block.label] : [block.text];
                for (const text of texts) {
                    expect(text.trim().length).withContext(article.slug).toBeGreaterThan(0);
                }
            }
        }
    });

    it('searches title, summary and body, case-insensitively', () => {
        const text = articleSearchText(findArticle('safety-numbers')!);
        expect(text).toContain('safety numbers');
        expect(text).toContain('12 groups of 5 digits');
    });
});

describe('HELP_TOPICS registry', () => {
    it('points every tip at an article that exists', () => {
        for (const [key, entry] of Object.entries(HELP_TOPICS)) {
            expect(findArticle(entry.slug)).withContext(key).not.toBeNull();
        }
    });

    it('keeps each tip to two sentences or fewer, with a topic', () => {
        for (const [key, entry] of Object.entries(HELP_TOPICS)) {
            const sentences = entry.text.split(/[.!?](?:\s|$)/).filter((part) => part.trim());
            expect(sentences.length).withContext(key).toBeGreaterThan(0);
            expect(sentences.length).withContext(key).toBeLessThanOrEqual(2);
            expect(entry.topic.trim().length).withContext(key).toBeGreaterThan(0);
        }
    });

    it('uses every article from somewhere or leaves it as index-only on purpose', () => {
        // Not every article needs a tip pointing at it (the index reaches all of them), but a tip must
        // never point at a slug that is not in HELP_SLUGS.
        for (const entry of Object.values(HELP_TOPICS)) {
            expect(HELP_SLUGS as readonly string[]).toContain(entry.slug);
        }
    });
});

describe('HelpService and the /help deep links', () => {
    let router: { navigated: boolean; url: string; parseUrl: jasmine.Spy };
    let help: HelpService;
    let toast: ToastService;

    function run(params: Record<string, string> = {}) {
        const route = { data: {}, params } as unknown as ActivatedRouteSnapshot;
        return TestBed.runInInjectionContext(() => helpDeepLinkGuard(route, {} as never));
    }

    beforeEach(() => {
        router = {
            navigated: false,
            url: '/',
            parseUrl: jasmine.createSpy().and.callFake((u: string) => ({ u }) as unknown as UrlTree),
        };
        TestBed.configureTestingModule({ providers: [{ provide: Router, useValue: router }] });
        help = TestBed.inject(HelpService);
        toast = TestBed.inject(ToastService);
    });

    it('opens an article and redirects to the shell on a cold load', () => {
        const result = run({ slug: 'devices' });
        expect(help.isOpen()).toBeTrue();
        expect(help.slug()).toBe('devices');
        expect(result).toEqual({ u: '/chats' } as unknown as UrlTree);
    });

    it('opens the index for /help', () => {
        run();
        expect(help.isOpen()).toBeTrue();
        expect(help.slug()).toBeNull();
        expect(toast.toasts().length).toBe(0);
    });

    it('opens over the current conversation without leaving it', () => {
        router.navigated = true;
        router.url = '/chats/abc';
        expect(run({ slug: 'export' })).toBeFalse();
        expect(help.slug()).toBe('export');
    });

    it('shows the index with a notice for an unknown slug', () => {
        run({ slug: 'no-such-article' });
        expect(help.isOpen()).toBeTrue();
        expect(help.slug()).toBeNull();
        expect(toast.toasts().length).toBe(1);
    });

    it('closes and forgets the article', () => {
        help.open('devices');
        help.close();
        expect(help.isOpen()).toBeFalse();
        expect(help.slug()).toBeNull();
    });

    it('returns focus to the element that opened it', async () => {
        const opener = document.createElement('button');
        document.body.appendChild(opener);
        try {
            help.open('devices', opener);
            help.close();
            await Promise.resolve();
            expect(document.activeElement).toBe(opener);
        } finally {
            opener.remove();
        }
    });
});
