import { ComponentFixture, TestBed } from '@angular/core/testing';

import { HelpService } from '../../core/help/help.service';
import { HELP_ARTICLES, HELP_CATEGORIES } from '../../core/help/help-articles';
import { ToastService } from '../../core/services/toast.service';
import { horizontalOverflow, mountInFrame, PHONE_WIDTHS } from '../../testing/narrow-frame';
import { SettingsService } from '../settings/settings.service';
import { HelpCentreComponent } from './help-centre.component';

describe('HelpCentreComponent', () => {
    let fixture: ComponentFixture<HelpCentreComponent>;
    let help: HelpService;
    let root: HTMLElement;

    async function settle(): Promise<void> {
        fixture.detectChanges();
        await fixture.whenStable();
        fixture.detectChanges();
    }

    function create(slug?: string): void {
        help = TestBed.inject(HelpService);
        help.open(slug);
        fixture = TestBed.createComponent(HelpCentreComponent);
        root = fixture.nativeElement as HTMLElement;
        fixture.detectChanges();
    }

    const search = (value: string) => {
        const input = root.querySelector<HTMLInputElement>('input[type="search"]')!;
        input.value = value;
        input.dispatchEvent(new Event('input'));
    };
    const titles = () => Array.from(root.querySelectorAll('.row-title')).map((el) => el.textContent?.trim());

    afterEach(() => {
        TestBed.inject(HelpService).close();
    });

    describe('index', () => {
        beforeEach(() => create());

        it('lists every article grouped by category in display order', async () => {
            await settle();
            const headings = Array.from(root.querySelectorAll('.group-title')).map((el) => el.textContent?.trim());
            expect(headings).toEqual(HELP_CATEGORIES.map((category) => category.label));
            expect(titles().length).toBe(HELP_ARTICLES.length);
        });

        it('labels the dialog and the search box', () => {
            const dialog = root.querySelector('[role="dialog"]')!;
            expect(dialog.getAttribute('aria-modal')).toBe('true');
            expect(root.querySelector('#help-title')?.textContent).toContain('Help centre');
            expect(root.querySelector('input[type="search"]')?.getAttribute('aria-label')).toBeTruthy();
        });

        it('focuses the search box when it opens', async () => {
            await settle();
            expect(document.activeElement).toBe(root.querySelector('input[type="search"]'));
        });

        it('filters by title, summary and body text', async () => {
            search('prekey');
            await settle();
            expect(titles()).toContain('Epochs, rotation and prekeys');
            expect(titles()).not.toContain('Voice messages');

            // Only in an article's body, not in its title or summary.
            search('screenshot');
            await settle();
            expect(titles()).toEqual(['What "end-to-end encrypted" means here']);
        });

        it('treats several words as all required, in any order', async () => {
            search('SAFETY 12 GROUPS');
            await settle();
            expect(titles()).toEqual(['Safety numbers and how to verify them']);
        });

        it('drops a category with no match and says so when nothing matches', async () => {
            search('microphone');
            await settle();
            expect(root.querySelectorAll('.group').length).toBe(1);

            search('zzzzqqq');
            await settle();
            expect(root.querySelectorAll('.group').length).toBe(0);
            expect(root.querySelector('.empty')?.textContent).toContain('zzzzqqq');
        });

        it('opens an article from the index and goes back to it', async () => {
            const first = root.querySelector<HTMLButtonElement>('.article-row')!;
            first.click();
            await settle();
            expect(root.querySelector('.article-title')?.textContent?.trim()).toBe(HELP_ARTICLES[0].title);
            expect(root.querySelector('input[type="search"]')).toBeNull();

            root.querySelector<HTMLButtonElement>('button[aria-label="Back to all articles"]')!.click();
            await settle();
            expect(root.querySelector('.article-title')).toBeNull();
            expect(titles().length).toBe(HELP_ARTICLES.length);
        });

        it('closes from the close button', () => {
            root.querySelector<HTMLButtonElement>('button[aria-label="Close help"]')!.click();
            expect(help.isOpen()).toBeFalse();
        });

        it('closes from the backdrop', () => {
            root.querySelector<HTMLElement>('.backdrop')!.click();
            expect(help.isOpen()).toBeFalse();
        });

        it('closes on Escape', () => {
            document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
            expect(help.isOpen()).toBeFalse();
        });
    });

    describe('article view', () => {
        it('renders the blocks of the requested article as text, never as HTML', async () => {
            create('safety-numbers');
            await settle();
            expect(root.querySelector('.article-title')?.textContent).toContain('Safety numbers');
            expect(root.querySelectorAll('.block-heading').length).toBeGreaterThan(0);
            expect(root.querySelector('ol.block-list')).not.toBeNull();
            expect(root.querySelector('.callout')).not.toBeNull();
            // Nothing in an article is ever a script, iframe or arbitrary link.
            expect(root.querySelector('script, iframe, a[href]')).toBeNull();
        });

        it('moves focus to the article title', async () => {
            create('devices');
            await settle();
            await new Promise((resolve) => setTimeout(resolve));
            expect(document.activeElement).toBe(root.querySelector('.article-title'));
        });

        it('follows a link to another article', async () => {
            create('end-to-end-encryption');
            await settle();
            const link = Array.from(root.querySelectorAll<HTMLButtonElement>('.block-link')).find((el) =>
                el.textContent?.includes('Safety numbers')
            )!;
            link.click();
            await settle();
            expect(help.slug()).toBe('safety-numbers');
            expect(root.querySelector('.article-title')?.textContent).toContain('Safety numbers');
        });

        it('opens a Settings tab from a link and steps aside for it', async () => {
            create('devices');
            await settle();
            const settings = TestBed.inject(SettingsService);
            const open = spyOn(settings, 'open');
            Array.from(root.querySelectorAll<HTMLButtonElement>('.block-link'))
                .find((el) => el.textContent?.includes('(Settings)'))!
                .click();
            expect(open).toHaveBeenCalledWith('security');
            expect(help.isOpen()).toBeFalse();
        });

        it('falls back to the index with a notice for an unknown slug', async () => {
            create('does-not-exist');
            await settle();
            expect(root.querySelector('.article-title')).toBeNull();
            expect(titles().length).toBe(HELP_ARTICLES.length);
            expect(TestBed.inject(ToastService).toasts().length).toBe(1);
        });
    });

    describe('on a phone', () => {
        for (const width of PHONE_WIDTHS) {
            for (const view of ['index', 'longest article', 'search with no result']) {
                it(`has no horizontal overflow at ${width}px: ${view}`, async () => {
                    const longest = [...HELP_ARTICLES].sort(
                        (a, b) => JSON.stringify(b.blocks).length - JSON.stringify(a.blocks).length
                    )[0];
                    create(view === 'longest article' ? longest.slug : undefined);
                    if (view === 'search with no result') {
                        search('a-very-long-unbreakable-search-term-that-matches-nothing-at-all');
                    }
                    await settle();
                    const frame = mountInFrame(root, width, 700);
                    try {
                        expect(horizontalOverflow(frame, root)).toEqual([]);
                        // Full screen, with the header inside the frame.
                        const dialog = root.querySelector<HTMLElement>('.dialog')!;
                        const box = dialog.getBoundingClientRect();
                        expect(Math.round(box.width)).toBe(width);
                        expect(Math.round(box.left)).toBe(0);
                    } finally {
                        frame.dispose();
                    }
                });
            }
        }
    });
});
