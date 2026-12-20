import { signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';

import { Appearance, DEFAULT_APPEARANCE } from '../../../core/models/appearance.model';
import { AppearanceStore } from '../../../core/services/appearance-store.service';
import { BackgroundImageService } from '../../../core/services/background-image.service';
import { THEME_STORAGE_KEY, ThemeService } from '../../../core/services/theme.service';
import { ConfirmService } from '../../../shared/ui/confirm-dialog/confirm.service';
import { AppearanceComponent } from './appearance.component';

describe('AppearanceComponent', () => {
    let fixture: ComponentFixture<AppearanceComponent>;
    let root: HTMLElement;
    let store: { value: ReturnType<typeof signal<Appearance>>; update: jasmine.Spy; reset: jasmine.Spy };
    let confirm: jasmine.SpyObj<ConfirmService>;

    beforeEach(() => {
        // Headless Chromium prefers a light scheme; pin the theme so the backdrop under the bubbles is known.
        localStorage.setItem(THEME_STORAGE_KEY, 'dark');
        store = {
            value: signal<Appearance>(DEFAULT_APPEARANCE),
            update: jasmine.createSpy('update'),
            reset: jasmine.createSpy('reset').and.resolveTo(),
        };
        confirm = jasmine.createSpyObj<ConfirmService>('ConfirmService', ['ask']);
        confirm.ask.and.resolveTo(true);

        TestBed.configureTestingModule({
            imports: [AppearanceComponent],
            providers: [
                { provide: AppearanceStore, useValue: store },
                { provide: ConfirmService, useValue: confirm },
                {
                    provide: BackgroundImageService,
                    useValue: { colorFor: () => Promise.resolve(null), load: () => Promise.resolve(null) },
                },
            ],
        });
        fixture = TestBed.createComponent(AppearanceComponent);
        root = fixture.nativeElement as HTMLElement;
        fixture.detectChanges();
    });

    afterEach(() => {
        localStorage.removeItem(THEME_STORAGE_KEY);
        document.documentElement.removeAttribute('data-theme');
    });

    it('updates the font size from the slider and the stepper', () => {
        const slider = root.querySelector<HTMLInputElement>('#appearance-size')!;
        slider.value = '18';
        slider.dispatchEvent(new Event('input'));
        expect(store.update).toHaveBeenCalledWith({ font_size: 18 });

        root.querySelector<HTMLButtonElement>('button[aria-label="Increase text size"]')!.click();
        expect(store.update).toHaveBeenCalledWith({ font_size: 16 });
    });

    it('updates the font family from the custom select, previewing each font', () => {
        root.querySelector<HTMLButtonElement>('app-select .trigger')!.click();
        fixture.detectChanges();
        const options = Array.from(document.body.querySelectorAll<HTMLElement>('.listbox [role="option"]'));
        expect(options.length).toBe(5);
        const mono = options.find((o) => o.textContent?.includes('Monospace'))!;
        const preview = Array.from(mono.querySelectorAll<HTMLElement>('span')).find((e) => e.style.fontFamily);
        expect(preview?.style.fontFamily).toContain('mono');
        mono.click();
        fixture.detectChanges();
        expect(store.update).toHaveBeenCalledWith({ font_family: 'mono' });
        expect(root.querySelector('select')).toBeNull();
    });

    it('sets a bubble colour from a swatch and clears it with Default', () => {
        root.querySelector<HTMLButtonElement>('button[aria-label="Your bubble colour #3b82f6"]')!.click();
        expect(store.update).toHaveBeenCalledWith({ own_bubble_color: '#3b82f6' });

        store.value.set({ ...DEFAULT_APPEARANCE, own_bubble_color: '#3b82f6' });
        fixture.detectChanges();
        root.querySelector<HTMLButtonElement>('.link:not([disabled])')!.click();
        expect(store.update).toHaveBeenCalledWith({ own_bubble_color: null });
    });

    it('selects a gradient background', () => {
        root.querySelector<HTMLButtonElement>('button[aria-label="Gradient ocean"]')!.click();
        expect(store.update).toHaveBeenCalledWith({
            background: { kind: 'gradient', color: null, gradient: 'ocean' },
        });
    });

    it('reflects the draft in the preview', () => {
        store.value.set({ ...DEFAULT_APPEARANCE, own_bubble_color: '#ffff00' });
        fixture.detectChanges();
        const preview = root.querySelector<HTMLElement>('.preview')!;
        expect(preview.style.getPropertyValue('--bubble-own-bg')).toBe('#ffff00');
    });

    it('resets only after confirmation', async () => {
        confirm.ask.and.resolveTo(false);
        await fixture.componentInstance.reset();
        expect(store.reset).not.toHaveBeenCalled();

        confirm.ask.and.resolveTo(true);
        await fixture.componentInstance.reset();
        expect(store.reset).toHaveBeenCalled();
    });

    it('updates the message shape from the slider and the stepper', () => {
        const slider = root.querySelector<HTMLInputElement>('#appearance-radius')!;
        slider.value = '8';
        slider.dispatchEvent(new Event('input'));
        expect(store.update).toHaveBeenCalledWith({ bubble_radius: 8 });
        root.querySelector<HTMLButtonElement>('button[aria-label="More rounded"]')!.click();
        expect(store.update).toHaveBeenCalledWith({ bubble_radius: 20 });
    });

    describe('background image', () => {
        const image = {
            fit: 'cover',
            position_x: 50,
            position_y: 50,
            zoom: 100,
            dim: 0,
            blur: 0,
            version: 'v1',
        } as const;

        beforeEach(() => {
            store.value.set({
                ...DEFAULT_APPEARANCE,
                background_image_version: 'v1',
                background: { kind: 'image', color: null, gradient: null, image },
            });
            fixture.detectChanges();
        });

        it('puts the time inside the bubble, with a tick on our own message only, like a real bubble', () => {
            const other = root.querySelector('.preview .msg:not(.mine)') as HTMLElement;
            const own = root.querySelector('.preview .msg.mine') as HTMLElement;
            expect(other.querySelector('.b .stamp .time')?.textContent).toContain('12:41');
            expect(other.querySelector('.b .tick')).toBeNull();
            expect(own.querySelector('.b .stamp .time')?.textContent).toContain('12:42');
            expect(own.querySelector('.b .stamp .tick')).not.toBeNull();
            expect(root.querySelector('.preview .msg > .meta')).toBeNull();
        });

        it('shows real reaction chips (emoji image and count) below the bubble, not a bare square', () => {
            const chips = root.querySelectorAll('.preview app-reaction-chip');
            expect(chips.length).toBe(2);
            expect(chips[0].querySelector('.reaction-emoji img')).not.toBeNull();
            const own = root.querySelector('.preview .msg.mine') as HTMLElement;
            const bubble = own.querySelector('.b') as HTMLElement;
            const row = own.querySelector('.reactions') as HTMLElement;
            expect(bubble.compareDocumentPosition(row) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
            expect(row.querySelector('.reaction-count')?.textContent?.trim()).toBe('1');
        });

        it('keeps only a thumbnail and an Edit button in the tab, with no tuning sliders', () => {
            expect(root.querySelector('.thumb')).not.toBeNull();
            expect(root.querySelector('.fit-option')).toBeNull();
            expect(root.querySelector('#appearance-image-zoom')).toBeNull();
        });

        it('opens the editor from the Edit button', () => {
            expect(document.body.querySelector('app-background-editor')).toBeNull();
            root.querySelector<HTMLButtonElement>('.image-row .link')!.click();
            fixture.detectChanges();
            expect(root.querySelector('app-background-editor')).not.toBeNull();
        });

        it('opens the editor right after a successful upload', async () => {
            (store as unknown as { uploadBackgroundImage: jasmine.Spy }).uploadBackgroundImage = jasmine
                .createSpy('upload')
                .and.resolveTo({ ok: true });
            await fixture.componentInstance.upload(new File([], 'x.png', { type: 'image/png' }));
            fixture.detectChanges();
            expect(root.querySelector('app-background-editor')).not.toBeNull();
        });

        it('shows the upload error and does not open the editor', async () => {
            (store as unknown as { uploadBackgroundImage: jasmine.Spy }).uploadBackgroundImage = jasmine
                .createSpy('upload')
                .and.resolveTo({ ok: false, message: 'Too big.' });
            await fixture.componentInstance.upload(new File([], 'x.png', { type: 'image/png' }));
            fixture.detectChanges();
            expect(root.querySelector('.image-error')?.textContent).toContain('Too big.');
            expect(root.querySelector('app-background-editor')).toBeNull();
        });
    });

    describe('RGBA bubble colours', () => {
        const editors = (): HTMLElement[] => Array.from(root.querySelectorAll<HTMLElement>('app-rgba-editor'));

        it('offers an RGBA editor for each bubble colour, beside the swatches', () => {
            expect(editors().length).toBe(2);
            expect(editors()[0].getAttribute('ng-reflect-label') ?? editors()[0].textContent).toBeDefined();
            expect(root.querySelectorAll('.swatches button.swatch').length).toBeGreaterThan(0);
        });

        it('stores what the editor emits, alpha included, and clears with its reset', () => {
            const own = editors()[0];
            const hex = own.querySelector<HTMLInputElement>('input.hex')!;
            hex.value = '#3b82f680';
            hex.dispatchEvent(new Event('input'));
            expect(store.update).toHaveBeenCalledWith({ own_bubble_color: '#3b82f680' });

            store.value.set({ ...DEFAULT_APPEARANCE, own_bubble_color: '#3b82f680' });
            fixture.detectChanges();
            own.querySelector<HTMLButtonElement>('.reset')!.click();
            expect(store.update).toHaveBeenCalledWith({ own_bubble_color: null });
        });

        it('edits their bubble through the second editor', () => {
            const other = editors()[1];
            const hex = other.querySelector<HTMLInputElement>('input.hex')!;
            hex.value = '#10b98140';
            hex.dispatchEvent(new Event('input'));
            expect(store.update).toHaveBeenCalledWith({ other_bubble_color: '#10b98140' });
        });

        it('keeps the chosen opacity when a swatch changes the hue', () => {
            store.value.set({ ...DEFAULT_APPEARANCE, own_bubble_color: '#a358f980' });
            fixture.detectChanges();
            root.querySelector<HTMLButtonElement>('button[aria-label="Your bubble colour #3b82f6"]')!.click();
            expect(store.update).toHaveBeenCalledWith({ own_bubble_color: '#3b82f680' });
        });

        it('marks the swatch of a translucent colour as pressed', () => {
            store.value.set({ ...DEFAULT_APPEARANCE, own_bubble_color: '#3b82f680' });
            fixture.detectChanges();
            const swatch = root.querySelector<HTMLButtonElement>('button[aria-label="Your bubble colour #3b82f6"]')!;
            expect(swatch.getAttribute('aria-pressed')).toBe('true');
        });

        it('shows no warning on a solid chat background, however translucent the bubble', () => {
            store.value.set({ ...DEFAULT_APPEARANCE, own_bubble_color: '#ffffff1a' });
            fixture.detectChanges();
            expect(editors()[0].querySelector('.warning')!.textContent!.trim()).toBe('');
        });

        it('warns, with the ratio, when a translucent bubble sits over a gradient it cannot suit at both ends', () => {
            store.value.set({
                ...DEFAULT_APPEARANCE,
                own_bubble_color: '#ffffff40',
                background: { kind: 'gradient', color: null, gradient: 'sunset' },
            });
            fixture.detectChanges();
            const text = editors()[0].querySelector('.warning')!.textContent!;
            expect(text).toContain('hard to read');
            expect(text).toMatch(/\d\.\d:1/);
            expect(editors()[1].querySelector('.warning')!.textContent!.trim()).toBe('');
        });

        it('puts the derived bubble tokens on the preview, from the colour over the chat background', () => {
            store.value.set({ ...DEFAULT_APPEARANCE, own_bubble_color: '#ffffff4d' });
            fixture.detectChanges();
            const preview = root.querySelector<HTMLElement>('.preview')!;
            expect(preview.style.getPropertyValue('--bubble-own-bg')).toBe('#ffffff4d');
            expect(preview.style.getPropertyValue('--bubble-own-fg')).toBe('#ffffff');
            expect(preview.style.getPropertyValue('--bubble-own-surface')).toContain('/ 10%');
        });
    });

    describe('theme', () => {
        const option = (mode: string) => root.querySelector<HTMLElement>(`[data-theme-mode="${mode}"]`)!;

        it('offers Dark, Light and System as one radiogroup with the current mode checked', () => {
            const group = root.querySelector('[role="radiogroup"][aria-labelledby="theme-label"]');
            expect(group).not.toBeNull();
            const options = Array.from(group!.querySelectorAll('[role="radio"]'));
            expect(options.map((o) => o.textContent!.trim())).toEqual(['Dark', 'Light', 'System']);
            expect(option('dark').getAttribute('aria-checked')).toBe('true');
            expect(option('light').getAttribute('aria-checked')).toBe('false');
            expect(option('light').tabIndex).toBe(-1);
            expect(option('dark').tabIndex).toBe(0);
        });

        it('applies a choice at once and remembers it', () => {
            option('light').click();
            fixture.detectChanges();
            expect(document.documentElement.getAttribute('data-theme')).toBe('light');
            expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe('light');
            expect(option('light').getAttribute('aria-checked')).toBe('true');
        });

        it('moves the choice with the arrow keys', () => {
            const group = root.querySelector('[role="radiogroup"]')!;
            group.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
            fixture.detectChanges();
            expect(TestBed.inject(ThemeService).mode()).toBe('light');
            group.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));
            expect(TestBed.inject(ThemeService).mode()).toBe('dark');
        });

        it('judges a translucent bubble against the light backdrop once the theme is light', () => {
            store.value.set({ ...DEFAULT_APPEARANCE, own_bubble_color: '#ffffff4d' });
            TestBed.inject(ThemeService).setMode('light');
            fixture.detectChanges();
            const preview = root.querySelector<HTMLElement>('.preview')!;
            // 30% white over white is white, so the text has to be dark, not the white that suits a dark chat.
            expect(preview.style.getPropertyValue('--bubble-own-fg')).toBe('#111111');
        });
    });
});
