import { TestBed } from '@angular/core/testing';

import { MediaViewerComponent, SWIPE_CLOSE_PX, SWIPE_NAVIGATE_PX, ZOOM_MAX } from './media-viewer.component';
import { MediaViewerService, ViewerItem } from './media-viewer.service';

const item = (n: number, extra: Partial<ViewerItem> = {}): ViewerItem => ({
    key: `url-${n}`,
    messageId: `m${n}`,
    objectUrl: `blob:${n}`,
    name: `pic-${n}.png`,
    contentType: 'image/png',
    kind: 'image',
    sender: 'Ada',
    time: `10:0${n}`,
    ...extra,
});

describe('MediaViewerService', () => {
    let service: MediaViewerService;

    beforeEach(() => {
        service = TestBed.inject(MediaViewerService);
        // Registered out of order on purpose: the viewer orders by message.
        service.register('c1', item(3));
        service.register('c1', item(1));
        service.register('c1', item(2));
        service.register('other', item(9));
    });

    it('lists a chat media in message order and ignores other chats', () => {
        expect(service.itemsOf('c1').map((i) => i.key)).toEqual(['url-1', 'url-2', 'url-3']);
    });

    it('steps next and previous, stopping at the ends', () => {
        service.open('c1', 'url-2');
        service.step(1);
        expect(service.item()?.key).toBe('url-3');
        service.step(1);
        expect(service.item()?.key).toBe('url-3');
        service.step(-2);
        expect(service.item()?.key).toBe('url-1');
        service.step(-1);
        expect(service.item()?.key).toBe('url-1');
    });

    it('closes when the open picture goes away', () => {
        service.open('c1', 'url-1');
        service.unregister('url-1');
        expect(service.current()).toBeNull();
    });

    it('will not open something that is not decrypted', () => {
        service.open('c1', 'missing');
        expect(service.current()).toBeNull();
    });
});

describe('MediaViewerComponent', () => {
    let service: MediaViewerService;

    function open(key = 'url-2') {
        service.open('c1', key);
        const fixture = TestBed.createComponent(MediaViewerComponent);
        fixture.detectChanges();
        return fixture;
    }

    beforeEach(() => {
        service = TestBed.inject(MediaViewerService);
        service.register('c1', item(1, { contentType: 'image/jpeg', name: 'one.jpg' }));
        service.register('c1', item(2));
        service.register('c1', item(3));
    });

    it('mounts closed without reading a dialog that does not exist yet (NG0951)', () => {
        const fixture = TestBed.createComponent(MediaViewerComponent);
        expect(() => {
            fixture.detectChanges();
            TestBed.flushEffects();
        }).not.toThrow();
        expect((fixture.nativeElement as HTMLElement).querySelector('.viewer')).toBeNull();
    });

    it('focuses the dialog once a picture is opened after mounting closed', () => {
        const fixture = TestBed.createComponent(MediaViewerComponent);
        fixture.detectChanges();
        document.body.appendChild(fixture.nativeElement);
        service.open('c1', 'url-2');
        fixture.detectChanges();
        TestBed.flushEffects();
        expect(document.activeElement).toBe((fixture.nativeElement as HTMLElement).querySelector('.viewer'));
        fixture.nativeElement.remove();
    });

    it('shows the picture with a counter, the sender and time, a download link and the white backing', () => {
        const fixture = open();
        const root = fixture.nativeElement as HTMLElement;
        expect(root.querySelector('.picture')?.getAttribute('src')).toBe('blob:2');
        expect(root.querySelector('.counter')?.textContent).toContain('2 / 3');
        expect(root.querySelector('.caption')?.textContent).toContain('Ada');
        expect(root.querySelector('.caption')?.textContent).toContain('10:02');
        const download = root.querySelector('a[aria-label="Download"]')!;
        expect(download.getAttribute('href')).toBe('blob:2');
        expect(download.getAttribute('download')).toBe('pic-2.png');
        expect(root.querySelector('.picture')?.classList.contains('has-alpha')).toBeTrue();
    });

    it('does not give an opaque JPEG the white backing', () => {
        const root = open('url-1').nativeElement as HTMLElement;
        expect(root.querySelector('.picture')?.classList.contains('has-alpha')).toBeFalse();
    });

    it('steps with the buttons and the arrow keys, in order', () => {
        const fixture = open();
        const root = fixture.nativeElement as HTMLElement;
        (root.querySelector('.tool.next') as HTMLButtonElement).click();
        fixture.detectChanges();
        expect(root.querySelector('.picture')?.getAttribute('src')).toBe('blob:3');
        expect((root.querySelector('.tool.next') as HTMLButtonElement).disabled).toBeTrue();
        expect(root.querySelector('.counter')?.textContent).toContain('3 / 3');
        root.querySelector('.viewer')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));
        fixture.detectChanges();
        expect(root.querySelector('.picture')?.getAttribute('src')).toBe('blob:2');
    });

    it('zooms with the buttons, the wheel and double-click, within limits, and resets on another picture', () => {
        const fixture = open();
        const root = fixture.nativeElement as HTMLElement;
        (root.querySelector('button[aria-label="Zoom in"]') as HTMLButtonElement).click();
        expect(fixture.componentInstance.zoom()).toBe(1.5);
        root.querySelector('.stage')!.dispatchEvent(
            new WheelEvent('wheel', { deltaY: -100, bubbles: true, cancelable: true })
        );
        expect(fixture.componentInstance.zoom()).toBe(2);
        fixture.componentInstance.setZoom(99);
        expect(fixture.componentInstance.zoom()).toBe(ZOOM_MAX);
        fixture.componentInstance.setZoom(1);
        root.querySelector('.picture')!.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
        expect(fixture.componentInstance.zoom()).toBe(2.5);
        fixture.componentInstance.next();
        fixture.detectChanges();
        expect(fixture.componentInstance.zoom()).toBe(1);
    });

    it('pans only while zoomed', () => {
        const fixture = open();
        const stage = (fixture.nativeElement as HTMLElement).querySelector('.stage') as HTMLElement;
        const pointer = (type: string, x: number, y: number) =>
            stage.dispatchEvent(new PointerEvent(type, { pointerId: 1, clientX: x, clientY: y, bubbles: true }));
        pointer('pointerdown', 10, 10);
        pointer('pointermove', 40, 10);
        expect(fixture.componentInstance.panX()).toBe(0);
        fixture.componentInstance.setZoom(2);
        pointer('pointerdown', 10, 10);
        pointer('pointermove', 40, 25);
        expect(fixture.componentInstance.panX()).toBe(30);
        expect(fixture.componentInstance.panY()).toBe(15);
        pointer('pointerup', 0, 0);
        pointer('pointermove', 100, 100);
        expect(fixture.componentInstance.panX()).toBe(30);
    });

    it('Escape and the close button close it', () => {
        open();
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        expect(service.current()).toBeNull();
        const again = open();
        ((again.nativeElement as HTMLElement).querySelector('button[aria-label="Close"]') as HTMLButtonElement).click();
        expect(service.current()).toBeNull();
    });

    it('shows neither counter nor arrows for a single picture', () => {
        service.unregister('url-1');
        service.unregister('url-3');
        const root = open('url-2').nativeElement as HTMLElement;
        expect(root.querySelector('.counter')).toBeNull();
        expect(root.querySelector('.tool.next')).toBeNull();
    });

    it('puts the controls and the counter in one bottom bar, counter between the arrows', () => {
        const root = open().nativeElement as HTMLElement;
        const bar = root.querySelector('.bar')!;
        expect(bar.querySelector('button[aria-label="Close"]')).not.toBeNull();
        expect(bar.querySelector('a[aria-label="Download"]')).not.toBeNull();
        const middle = bar.querySelector('.middle')!;
        expect(Array.from(middle.children).map((c) => c.className.split(' ').pop())).toEqual([
            'prev',
            'counter',
            'next',
        ]);
    });

    it('returns focus to the opener when closed', () => {
        const opener = document.createElement('button');
        document.body.appendChild(opener);
        opener.focus();
        const fixture = TestBed.createComponent(MediaViewerComponent);
        document.body.appendChild(fixture.nativeElement);
        fixture.detectChanges();
        service.open('c1', 'url-2');
        fixture.detectChanges();
        TestBed.flushEffects();
        expect(document.activeElement).not.toBe(opener);
        service.close();
        fixture.detectChanges();
        TestBed.flushEffects();
        expect(document.activeElement).toBe(opener);
        fixture.nativeElement.remove();
        opener.remove();
    });

    describe('closing from the backdrop', () => {
        const pointer = (el: Element, type: string, x: number, y: number) =>
            el.dispatchEvent(new PointerEvent(type, { pointerId: 1, clientX: x, clientY: y, bubbles: true }));
        const click = (el: Element) => el.dispatchEvent(new MouseEvent('click', { bubbles: true }));

        it('does not close after a drag that ends on the backdrop', () => {
            const fixture = open();
            const stage = (fixture.nativeElement as HTMLElement).querySelector('.stage') as HTMLElement;
            fixture.componentInstance.setZoom(2);
            pointer(stage, 'pointerdown', 10, 10);
            pointer(stage, 'pointermove', 60, 10);
            pointer(stage, 'pointerup', 60, 10);
            click(stage);
            expect(service.current()).not.toBeNull();
        });

        it('closes on a short click on the backdrop', () => {
            const fixture = open();
            const stage = (fixture.nativeElement as HTMLElement).querySelector('.stage') as HTMLElement;
            pointer(stage, 'pointerdown', 10, 10);
            pointer(stage, 'pointermove', 12, 11);
            pointer(stage, 'pointerup', 12, 11);
            click(stage);
            expect(service.current()).toBeNull();
        });

        it('does not close on a click on the photo', () => {
            const fixture = open();
            const root = fixture.nativeElement as HTMLElement;
            const picture = root.querySelector('.picture') as HTMLElement;
            pointer(picture, 'pointerdown', 10, 10);
            pointer(picture, 'pointerup', 10, 10);
            click(picture);
            expect(service.current()).not.toBeNull();
        });

        it('does not close when the press began on the photo and the click lands on the backdrop', () => {
            const fixture = open();
            const root = fixture.nativeElement as HTMLElement;
            pointer(root.querySelector('.picture')!, 'pointerdown', 10, 10);
            click(root.querySelector('.stage')!);
            expect(service.current()).not.toBeNull();
        });
    });
});

describe('MediaViewerComponent touch gestures', () => {
    let service: MediaViewerService;

    function open(key = 'url-2') {
        service.open('c1', key);
        const fixture = TestBed.createComponent(MediaViewerComponent);
        fixture.detectChanges();
        const stage = (fixture.nativeElement as HTMLElement).querySelector('.stage') as HTMLElement;
        return { fixture, stage };
    }

    const finger = (stage: HTMLElement, id: number) => ({
        down: (x: number, y: number) =>
            stage.dispatchEvent(
                new PointerEvent('pointerdown', { pointerId: id, pointerType: 'touch', clientX: x, clientY: y, bubbles: true })
            ),
        move: (x: number, y: number) =>
            stage.dispatchEvent(
                new PointerEvent('pointermove', { pointerId: id, pointerType: 'touch', clientX: x, clientY: y, bubbles: true })
            ),
        up: (x: number, y: number) =>
            stage.dispatchEvent(
                new PointerEvent('pointerup', { pointerId: id, pointerType: 'touch', clientX: x, clientY: y, bubbles: true })
            ),
    });

    beforeEach(() => {
        service = TestBed.inject(MediaViewerService);
        service.register('c1', item(1));
        service.register('c1', item(2));
        service.register('c1', item(3));
    });

    describe('swipe', () => {
        it('left goes to the next picture, right to the previous one', () => {
            const { fixture, stage } = open('url-2');
            const a = finger(stage, 1);

            a.down(200, 300);
            a.move(200 - SWIPE_NAVIGATE_PX - 20, 305);
            a.up(200 - SWIPE_NAVIGATE_PX - 20, 305);
            expect(service.item()?.key).toBe('url-3');

            a.down(100, 300);
            a.move(100 + SWIPE_NAVIGATE_PX + 40, 300);
            a.up(100 + SWIPE_NAVIGATE_PX + 40, 300);
            expect(service.item()?.key).toBe('url-2');
            fixture.detectChanges();
        });

        it('follows the finger while moving and snaps back when it is not far enough', () => {
            const { fixture, stage } = open('url-2');
            const a = finger(stage, 1);

            a.down(200, 300);
            a.move(170, 300);
            expect(fixture.componentInstance.swiping()).toBeTrue();
            expect(fixture.componentInstance.panX()).toBe(-30);

            a.up(170, 300);
            expect(service.item()?.key).toBe('url-2');
            expect(fixture.componentInstance.panX()).toBe(0);
            expect(fixture.componentInstance.swiping()).toBeFalse();
        });

        it('down closes the viewer', () => {
            const { stage } = open('url-2');
            const a = finger(stage, 1);

            a.down(200, 200);
            a.move(205, 200 + SWIPE_CLOSE_PX + 30);
            a.up(205, 200 + SWIPE_CLOSE_PX + 30);

            expect(service.current()).toBeNull();
        });

        it('a diagonal drag is neither navigation nor close', () => {
            const { stage } = open('url-2');
            const a = finger(stage, 1);

            a.down(200, 200);
            a.move(200 - 100, 200 + 100);
            a.up(200 - 100, 200 + 100);

            expect(service.item()?.key).toBe('url-2');
        });

        it('does not turn into a click on the backdrop afterwards', () => {
            const { stage } = open('url-2');
            const a = finger(stage, 1);

            a.down(200, 300);
            a.move(150, 300);
            a.up(150, 300);
            stage.click();

            expect(service.current()).not.toBeNull();
        });

        it('while zoomed in a drag pans the picture instead of changing it', () => {
            const { fixture, stage } = open('url-2');
            fixture.componentInstance.setZoom(2);
            const a = finger(stage, 1);

            a.down(200, 300);
            a.move(120, 300);
            a.up(120, 300);

            expect(service.item()?.key).toBe('url-2');
            expect(fixture.componentInstance.panX()).toBe(-80);
        });
    });

    describe('pinch', () => {
        it('two fingers apart zoom in, together zoom out, within the limits', () => {
            const { fixture, stage } = open();
            const a = finger(stage, 1);
            const b = finger(stage, 2);

            a.down(180, 300);
            b.down(220, 300);
            a.move(160, 300);
            b.move(240, 300);
            expect(fixture.componentInstance.zoom()).toBe(2);

            a.move(190, 300);
            b.move(210, 300);
            expect(fixture.componentInstance.zoom()).toBe(1);

            a.move(0, 300);
            b.move(4000, 300);
            expect(fixture.componentInstance.zoom()).toBe(ZOOM_MAX);
        });

        it('does not navigate or close when the fingers lift', () => {
            const { fixture, stage } = open();
            const a = finger(stage, 1);
            const b = finger(stage, 2);

            a.down(180, 300);
            b.down(220, 300);
            a.move(100, 340);
            b.move(300, 340);
            a.up(100, 340);
            b.up(300, 340);
            fixture.detectChanges();

            expect(service.item()?.key).toBe('url-2');
        });

        it('lands exactly on the fitted picture when pinched back to nothing', () => {
            const { fixture, stage } = open();
            const a = finger(stage, 1);
            const b = finger(stage, 2);

            a.down(100, 300);
            b.down(300, 300);
            a.move(199, 300);
            b.move(201, 300);
            a.up(199, 300);
            b.up(201, 300);

            expect(fixture.componentInstance.zoom()).toBe(1);
            expect(fixture.componentInstance.panX()).toBe(0);
        });
    });

    describe('double tap', () => {
        it('two quick taps zoom in, two more zoom out', () => {
            const { fixture, stage } = open();
            const a = finger(stage, 1);

            a.down(200, 300);
            a.up(200, 300);
            a.down(204, 302);
            a.up(204, 302);
            expect(fixture.componentInstance.zoom()).toBe(2.5);

            a.down(200, 300);
            a.up(200, 300);
            a.down(200, 300);
            a.up(200, 300);
            expect(fixture.componentInstance.zoom()).toBe(1);
        });

        it('taps far apart are two single taps', () => {
            const { fixture, stage } = open();
            const a = finger(stage, 1);

            a.down(50, 300);
            a.up(50, 300);
            a.down(300, 300);
            a.up(300, 300);

            expect(fixture.componentInstance.zoom()).toBe(1);
        });

        it('a touch double tap that also raises dblclick toggles once, not twice', () => {
            const { fixture, stage } = open();
            const a = finger(stage, 1);

            a.down(200, 300);
            a.up(200, 300);
            a.down(200, 300);
            a.up(200, 300);
            (fixture.nativeElement as HTMLElement)
                .querySelector('.picture')!
                .dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));

            expect(fixture.componentInstance.zoom()).toBe(2.5);
        });
    });

    it('marks the zoom buttons so a narrow screen can drop them in favour of pinch and double tap', () => {
        const { fixture } = open();
        const root = fixture.nativeElement as HTMLElement;

        expect(root.querySelectorAll('.zoom-tool').length).toBe(2);
        expect(root.querySelector('.tool.prev')).not.toBeNull();
    });
});
