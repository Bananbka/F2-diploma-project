import { Component } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';

import { HelpService } from '../../../core/help/help.service';
import { HELP_TOPICS } from '../../../core/help/help-topics';
import { horizontalOverflow, mountInFrame, PHONE_WIDTHS } from '../../../testing/narrow-frame';
import { HelpTipComponent } from './help-tip.component';

@Component({
    imports: [HelpTipComponent],
    template: `
        <p class="row">
            Some line of text
            <app-help-tip [key]="'devices'" />
        </p>
        <p class="plain">
            <app-help-tip
                topic="a thing"
                text="Explained."
            />
        </p>
        <button
            id="outside"
            type="button"
        >
            outside
        </button>
    `,
    styles: ':host { display: block; padding: 1rem; }',
})
class HostComponent {}

describe('HelpTipComponent', () => {
    let fixture: ComponentFixture<HostComponent>;
    let root: HTMLElement;
    let help: jasmine.SpyObj<HelpService>;

    const trigger = (index = 0) => root.querySelectorAll<HTMLButtonElement>('.trigger')[index];
    const pop = (index = 0) => root.querySelectorAll<HTMLElement>('.pop')[index] ?? null;
    const tipHost = (index = 0) => root.querySelectorAll<HTMLElement>('app-help-tip')[index];

    async function settle(): Promise<void> {
        fixture.detectChanges();
        await fixture.whenStable();
        fixture.detectChanges();
    }

    const pointer = (type: string, pointerType: string, target: Element = tipHost()) =>
        target.dispatchEvent(new PointerEvent(type, { pointerType, bubbles: false }));

    const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

    beforeEach(async () => {
        help = jasmine.createSpyObj<HelpService>('HelpService', ['open']);
        await TestBed.configureTestingModule({
            imports: [HostComponent],
            providers: [{ provide: HelpService, useValue: help }],
        }).compileComponents();
        fixture = TestBed.createComponent(HostComponent);
        root = fixture.nativeElement as HTMLElement;
        // Isolated from whatever other specs left in <body>: a fixed layer at the viewport's origin, so
        // where the tip lands never depends on the page's flow. Placement is measured against the viewport,
        // and leaked fixtures earlier in a random-order run once pushed this host ~23000px below the fold.
        root.style.cssText = 'position:fixed;top:0;left:0;width:100%;z-index:1';
        document.body.appendChild(root);
        fixture.detectChanges();
    });

    afterEach(() => {
        fixture.destroy();
        root.remove();
        document.querySelectorAll('[popover].pop').forEach((el) => el.remove());
    });

    it('is a labelled button that starts closed', () => {
        expect(trigger().getAttribute('aria-label')).toBe(`Help: ${HELP_TOPICS.devices.topic}`);
        expect(trigger().getAttribute('aria-expanded')).toBe('false');
        expect(trigger().hasAttribute('aria-describedby')).toBeFalse();
        expect(pop()).toBeNull();
    });

    it('takes explicit topic and text instead of a registry key', async () => {
        expect(trigger(1).getAttribute('aria-label')).toBe('Help: a thing');
        trigger(1).click();
        await settle();
        expect(pop()?.textContent).toContain('Explained.');
        // No slug, so no "Learn more".
        expect(pop()?.querySelector('.learn')).toBeNull();
    });

    describe('opening', () => {
        it('opens on mouse hover and describes the button with a tooltip', async () => {
            pointer('pointerenter', 'mouse');
            await settle();
            expect(pop()).not.toBeNull();
            expect(pop()!.getAttribute('role')).toBe('tooltip');
            expect(pop()!.id).toBeTruthy();
            expect(trigger().getAttribute('aria-describedby')).toBe(pop()!.id);
            expect(trigger().getAttribute('aria-expanded')).toBe('true');
            expect(pop()!.textContent).toContain(HELP_TOPICS.devices.text);
        });

        it('closes shortly after the mouse leaves, unless it was pinned by a click', async () => {
            pointer('pointerenter', 'mouse');
            await settle();
            pointer('pointerleave', 'mouse');
            await sleep(250);
            await settle();
            expect(pop()).toBeNull();

            trigger().click();
            await settle();
            pointer('pointerleave', 'mouse');
            await sleep(250);
            await settle();
            expect(pop()).not.toBeNull();
        });

        it('stays open while the mouse moves between the button and the tooltip', async () => {
            pointer('pointerenter', 'mouse');
            await settle();
            pointer('pointerleave', 'mouse');
            await sleep(40);
            pointer('pointerenter', 'mouse');
            await sleep(250);
            await settle();
            expect(pop()).not.toBeNull();
        });

        it('opens on keyboard focus and closes when focus leaves', async () => {
            trigger().focus();
            await settle();
            // Script focus counts as keyboard focus in Chromium unless a mouse press came first.
            expect(pop()).not.toBeNull();

            root.querySelector<HTMLButtonElement>('#outside')!.focus();
            trigger().dispatchEvent(
                new FocusEvent('focusout', {
                    bubbles: true,
                    relatedTarget: root.querySelector('#outside'),
                })
            );
            await settle();
            expect(pop()).toBeNull();
        });

        it('lets Tab reach "Learn more" without closing', async () => {
            trigger().focus();
            await settle();
            const learn = pop()!.querySelector<HTMLButtonElement>('.learn')!;
            trigger().dispatchEvent(new FocusEvent('focusout', { bubbles: true, relatedTarget: learn }));
            await settle();
            expect(pop()).not.toBeNull();
        });

        it('toggles on click, and a tap (touch) opens it without any hover', async () => {
            pointer('pointerenter', 'touch');
            await settle();
            expect(pop()).toBeNull();

            trigger().click();
            await settle();
            expect(pop()).not.toBeNull();

            trigger().click();
            await settle();
            expect(pop()).toBeNull();
        });

        it('a click while only hovered pins it instead of closing it', async () => {
            pointer('pointerenter', 'mouse');
            await settle();
            trigger().click();
            await settle();
            expect(pop()).not.toBeNull();
            trigger().click();
            await settle();
            expect(pop()).toBeNull();
        });
    });

    describe('closing', () => {
        beforeEach(async () => {
            trigger().click();
            await settle();
            expect(pop()).not.toBeNull();
        });

        it('closes on Escape, keeps focus on the button and does not reach the dialog behind it', async () => {
            const behind = jasmine.createSpy('keydown behind');
            document.addEventListener('keydown', behind);
            try {
                trigger().focus();
                trigger().dispatchEvent(
                    new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
                );
                await settle();
                expect(pop()).toBeNull();
                expect(document.activeElement).toBe(trigger());
                expect(behind).not.toHaveBeenCalled();
            } finally {
                document.removeEventListener('keydown', behind);
            }
        });

        it('closes on a press outside, but not inside the tooltip', async () => {
            pop()!.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
            await settle();
            expect(pop()).not.toBeNull();

            root.querySelector('#outside')!.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
            await settle();
            expect(pop()).toBeNull();
        });

        it('closes when the page scrolls', async () => {
            document.dispatchEvent(new Event('scroll'));
            await settle();
            expect(pop()).toBeNull();
        });
    });

    describe('Learn more', () => {
        it("opens the help centre on the tip's article and closes the tooltip", async () => {
            trigger().click();
            await settle();
            pop()!.querySelector<HTMLButtonElement>('.learn')!.click();
            await settle();
            expect(help.open).toHaveBeenCalledOnceWith(HELP_TOPICS.devices.slug);
            expect(pop()).toBeNull();
        });
    });

    describe('placement', () => {
        it('stays inside the viewport at every phone width, wherever the button is', async () => {
            for (const width of PHONE_WIDTHS) {
                const target = TestBed.createComponent(HostComponent);
                target.detectChanges();
                const element = target.nativeElement as HTMLElement;
                const frame = mountInFrame(element, width, 500);
                try {
                    const hostEl = element.querySelector<HTMLElement>('app-help-tip')!;
                    // Push the button to the far right edge, where a centred tooltip would overflow.
                    hostEl.style.cssText = 'position:fixed;right:0;bottom:8px';
                    hostEl.querySelector<HTMLButtonElement>('.trigger')!.click();
                    target.detectChanges();
                    await target.whenStable();
                    target.detectChanges();

                    const popover = element.querySelector<HTMLElement>('.pop')!;
                    expect(popover).not.toBeNull();
                    const box = popover.getBoundingClientRect();
                    expect(box.left).withContext(`${width}px left`).toBeGreaterThanOrEqual(0);
                    expect(box.right).withContext(`${width}px right`).toBeLessThanOrEqual(width);
                    expect(box.top).withContext(`${width}px top`).toBeGreaterThanOrEqual(0);
                    expect(box.bottom).withContext(`${width}px bottom`).toBeLessThanOrEqual(500);
                    expect(horizontalOverflow(frame, element)).toEqual([]);
                } finally {
                    frame.dispose();
                    target.destroy();
                }
            }
        });

        it('flips above the button when there is no room below', async () => {
            // A known place with room below, whatever the page around it looks like.
            tipHost().style.cssText = 'position:fixed;left:40px;top:40px';
            trigger().click();
            await settle();
            const below = pop()!.getBoundingClientRect().top;
            expect(below).toBeGreaterThan(trigger().getBoundingClientRect().bottom - 1);

            trigger().click();
            await settle();
            tipHost().style.cssText = `position:fixed;left:40px;top:${window.innerHeight - 30}px`;
            trigger().click();
            await settle();
            expect(pop()!.getBoundingClientRect().bottom).toBeLessThanOrEqual(trigger().getBoundingClientRect().top);
        });
    });
});
