import { TestBed } from '@angular/core/testing';

import { mountInFrame, NarrowFrame } from '../../../testing/narrow-frame';
import { ConfirmDialogComponent } from './confirm-dialog-host.component';

/**
 * Every dialog built on `modal-card` gets its phone layout from one mixin (`phone-sheet` in
 * styles/_ui.scss), so the confirm dialog stands for the lot: poll, location, export, folder, cropper,
 * delete-account. The component's real stylesheet is laid out in a frame as wide as the phone.
 */
describe('dialogs on a phone (bottom sheet from the shared mixin)', () => {
    let frame: NarrowFrame;

    function dialogIn(width: number, height = 700): { dialog: DOMRect; backdrop: DOMRect; style: CSSStyleDeclaration } {
        const fixture = TestBed.createComponent(ConfirmDialogComponent);
        fixture.componentRef.setInput('request', {
            title: 'Delete this chat?',
            message: 'It cannot be undone.',
            confirmLabel: 'Delete',
            danger: true,
        });
        fixture.detectChanges();
        frame = mountInFrame(fixture.nativeElement as HTMLElement, width, height);
        const dialog = frame.document.querySelector('.dialog') as HTMLElement;
        const backdrop = frame.document.querySelector('.backdrop') as HTMLElement;
        return {
            dialog: dialog.getBoundingClientRect(),
            backdrop: backdrop.getBoundingClientRect(),
            style: frame.window.getComputedStyle(dialog),
        };
    }

    afterEach(() => frame?.dispose());

    for (const width of [320, 360, 390, 412]) {
        it(`is a sheet docked to the bottom edge, full width, at ${width}px`, () => {
            const { dialog, backdrop } = dialogIn(width);

            expect(Math.round(dialog.left)).toBe(0);
            expect(Math.round(dialog.width)).toBe(width);
            expect(Math.round(dialog.bottom)).toBe(700);
            expect(Math.round(backdrop.width)).toBe(width);
        });
    }

    it('has square bottom corners and rounded top ones, like a sheet', () => {
        const { style } = dialogIn(390);

        expect(style.borderBottomLeftRadius).toBe('0px');
        expect(style.borderTopLeftRadius).not.toBe('0px');
    });

    it('is not taller than the screen minus a strip to tap away', () => {
        const { dialog } = dialogIn(390, 300);

        expect(dialog.height).toBeLessThanOrEqual(300);
        expect(dialog.top).toBeGreaterThanOrEqual(0);
    });

    it('stays a centred card on a tablet', () => {
        const { dialog } = dialogIn(768);

        expect(dialog.bottom).toBeLessThan(700);
        expect(dialog.width).toBeLessThan(768);
        expect(Math.round(dialog.left + dialog.width / 2)).toBe(384);
    });

    it('does not scroll the frame sideways', () => {
        dialogIn(320);

        expect(frame.document.documentElement.scrollWidth).toBeLessThanOrEqual(320);
    });

    it('gives the answer buttons a full touch-target height on a phone', () => {
        dialogIn(390);
        const buttons = Array.from(frame.document.querySelectorAll<HTMLElement>('.btn'));

        expect(buttons.length).toBe(2);
        for (const button of buttons) {
            expect(button.getBoundingClientRect().height).toBeGreaterThanOrEqual(43);
        }
    });
});
