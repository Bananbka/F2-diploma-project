import { ChangeDetectionStrategy, Component } from '@angular/core';
import { ComponentFixture, fakeAsync, TestBed, tick } from '@angular/core/testing';

import { LONG_PRESS_MS, LongPressDirective, LongPressEvent } from './long-press.directive';

@Component({
    selector: 'app-test-host',
    imports: [LongPressDirective],
    template: `
        <div
            id="row"
            appLongPress
            (longPress)="pressed.push($event)"
            (click)="clicks = clicks + 1"
        >
            <span id="label">row</span>
            <input
                id="field"
                type="text"
            />
            <a
                id="link"
                href="#x"
                >link</a
            >
        </div>
    `,
    changeDetection: ChangeDetectionStrategy.OnPush,
})
class TestHostComponent {
    pressed: LongPressEvent[] = [];
    clicks = 0;
}

describe('LongPressDirective', () => {
    let fixture: ComponentFixture<TestHostComponent>;
    let root: HTMLElement;

    const q = (selector: string) => root.querySelector<HTMLElement>(selector)!;
    const pointer = (type: string, init: PointerEventInit = {}) =>
        new PointerEvent(type, { bubbles: true, pointerType: 'touch', clientX: 20, clientY: 30, ...init });

    beforeEach(() => {
        fixture = TestBed.createComponent(TestHostComponent);
        fixture.detectChanges();
        root = fixture.nativeElement as HTMLElement;
    });

    it('waits about 450 ms, a little under the browsers own press-and-hold', () => {
        expect(LONG_PRESS_MS).toBe(450);
    });

    it('emits once at the finger after the delay, not before', fakeAsync(() => {
        q('#row').dispatchEvent(pointer('pointerdown'));
        tick(LONG_PRESS_MS - 1);
        expect(fixture.componentInstance.pressed.length).toBe(0);

        tick(1);
        expect(fixture.componentInstance.pressed.length).toBe(1);
        expect(fixture.componentInstance.pressed[0].x).toBe(20);
        expect(fixture.componentInstance.pressed[0].y).toBe(30);

        tick(2000);
        expect(fixture.componentInstance.pressed.length).toBe(1);
    }));

    it('reports the element that was pressed, so a handler can look inside it', fakeAsync(() => {
        q('#label').dispatchEvent(pointer('pointerdown'));
        tick(LONG_PRESS_MS);
        expect(fixture.componentInstance.pressed[0].target).toBe(q('#label'));
    }));

    it('is abandoned when the finger moves: that is a scroll', fakeAsync(() => {
        q('#row').dispatchEvent(pointer('pointerdown'));
        tick(200);
        q('#row').dispatchEvent(pointer('pointermove', { clientX: 20, clientY: 60 }));
        tick(LONG_PRESS_MS);
        expect(fixture.componentInstance.pressed.length).toBe(0);
    }));

    it('survives a small tremor', fakeAsync(() => {
        q('#row').dispatchEvent(pointer('pointerdown'));
        q('#row').dispatchEvent(pointer('pointermove', { clientX: 24, clientY: 33 }));
        tick(LONG_PRESS_MS);
        expect(fixture.componentInstance.pressed.length).toBe(1);
    }));

    it('is abandoned when the finger lifts, leaves or the gesture is cancelled', fakeAsync(() => {
        for (const end of ['pointerup', 'pointerleave', 'pointercancel']) {
            q('#row').dispatchEvent(pointer('pointerdown'));
            tick(100);
            q('#row').dispatchEvent(pointer(end));
            tick(LONG_PRESS_MS);
        }
        expect(fixture.componentInstance.pressed.length).toBe(0);
    }));

    it('ignores a mouse: right-click is its way in, and a held button is a drag', fakeAsync(() => {
        q('#row').dispatchEvent(pointer('pointerdown', { pointerType: 'mouse' }));
        tick(LONG_PRESS_MS * 2);
        expect(fixture.componentInstance.pressed.length).toBe(0);
    }));

    it('leaves a press on a text field or a link to the browser', fakeAsync(() => {
        q('#field').dispatchEvent(pointer('pointerdown'));
        tick(LONG_PRESS_MS);
        q('#link').dispatchEvent(pointer('pointerdown'));
        tick(LONG_PRESS_MS);
        expect(fixture.componentInstance.pressed.length).toBe(0);
    }));

    it('swallows the click that ends a successful press, but only that one', fakeAsync(() => {
        q('#row').dispatchEvent(pointer('pointerdown'));
        tick(LONG_PRESS_MS);

        q('#row').click();
        expect(fixture.componentInstance.clicks).toBe(0);

        q('#row').click();
        expect(fixture.componentInstance.clicks).toBe(1);
    }));

    it('does not leave the click swallowed when the lift never produced one', fakeAsync(() => {
        q('#row').dispatchEvent(pointer('pointerdown'));
        tick(LONG_PRESS_MS);
        tick(1100);

        q('#row').click();
        expect(fixture.componentInstance.clicks).toBe(1);
    }));

    it('marks the host so the stylesheet can switch off the browsers callout and text selection', () => {
        expect(q('#row').hasAttribute('data-long-press')).toBeTrue();
    });

    it('drops a pending press when the host is destroyed', fakeAsync(() => {
        q('#row').dispatchEvent(pointer('pointerdown'));
        const instance = fixture.componentInstance;
        fixture.destroy();
        tick(LONG_PRESS_MS);
        expect(instance.pressed.length).toBe(0);
    }));
});
