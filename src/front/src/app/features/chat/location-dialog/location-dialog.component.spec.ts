import { HttpErrorResponse } from '@angular/common/http';
import { Component, input, output } from '@angular/core';
import { ComponentFixture, fakeAsync, TestBed, tick } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { Observable, of, Subject, throwError } from 'rxjs';

import { MapPoint } from '../../../core/maps/map-geo';
import { MapSearchApiService, PlaceResult } from '../../../core/maps/map-search-api.service';
import { LocationPayload } from '../../../core/models/message-payload';
import { MapViewComponent } from '../../../shared/ui/map-view/map-view.component';
import { horizontalOverflow, mountInFrame, PHONE_WIDTHS } from '../../../testing/narrow-frame';
import { DROPPED_PIN_LABEL, LocationDialogComponent, SEARCH_DEBOUNCE_MS } from './location-dialog.component';

type Success = (position: GeolocationPosition) => void;
type Failure = (error: GeolocationPositionError) => void;

/** Stands in for the Leaflet map: same inputs and output, nothing drawn. */
@Component({ selector: 'app-map-view', template: '' })
class StubMapComponent {
    readonly point = input<MapPoint | null>(null);
    readonly zoom = input(15);
    readonly pickable = input(false);
    readonly label = input<string | null>(null);
    readonly picked = output<MapPoint>();
}

const PLACES: PlaceResult[] = [
    { title: 'Maidan', address: 'Maidan, Kyiv, Ukraine', lat: 50.4501, lon: 30.5234 },
    { title: 'Lavra', address: 'Lavra, Kyiv, Ukraine', lat: 50.4346, lon: 30.5576 },
];

describe('LocationDialogComponent', () => {
    let fixture: ComponentFixture<LocationDialogComponent>;
    let getCurrentPosition: jasmine.Spy;
    let search: jasmine.Spy<(q: string) => Observable<PlaceResult[]>>;

    function mockGeolocation(behaviour: (ok: Success, fail: Failure) => void): void {
        getCurrentPosition = jasmine.createSpy('getCurrentPosition').and.callFake(behaviour);
        spyOnProperty(navigator, 'geolocation', 'get').and.returnValue({
            getCurrentPosition,
        } as unknown as Geolocation);
    }

    const fix = (lat: number, lon: number, accuracy = 30) =>
        ({ coords: { latitude: lat, longitude: lon, accuracy } }) as GeolocationPosition;

    function create(): HTMLElement {
        fixture = TestBed.createComponent(LocationDialogComponent);
        fixture.detectChanges();
        return fixture.nativeElement as HTMLElement;
    }

    async function press(host: HTMLElement, label: string): Promise<void> {
        const button = Array.from(host.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
            b.textContent!.includes(label)
        )!;
        button.click();
        await fixture.whenStable();
        fixture.detectChanges();
    }

    function type(host: HTMLElement, selector: string, value: string): void {
        const input = host.querySelector<HTMLInputElement>(selector)!;
        input.value = value;
        input.dispatchEvent(new Event('input'));
        fixture.detectChanges();
    }

    function keydown(host: HTMLElement, key: string): KeyboardEvent {
        const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
        host.querySelector('#location-search')!.dispatchEvent(event);
        fixture.detectChanges();
        return event;
    }

    /** What the map reports for a tap or a drag; the wiring from the real output is tested separately. */
    function pickOnMap(point: MapPoint): void {
        fixture.componentInstance.onMapPick(point);
        fixture.detectChanges();
    }

    /** The map component is deferred, so it exists only once the block has loaded. */
    async function mapComponent(): Promise<StubMapComponent> {
        await fixture.whenStable();
        fixture.detectChanges();
        return fixture.debugElement.query(By.directive(StubMapComponent)).componentInstance as StubMapComponent;
    }

    beforeEach(() => {
        search = jasmine.createSpy('search').and.callFake(() => of(PLACES));
        TestBed.configureTestingModule({
            imports: [LocationDialogComponent],
            providers: [{ provide: MapSearchApiService, useValue: { search } }],
        });
        TestBed.overrideComponent(LocationDialogComponent, {
            remove: { imports: [MapViewComponent] },
            add: { imports: [StubMapComponent] },
        });
    });

    it('asks for nothing until the user presses the button', () => {
        mockGeolocation(() => undefined);
        create();
        expect(getCurrentPosition).not.toHaveBeenCalled();
        expect(search).not.toHaveBeenCalled();
    });

    it('starts with nothing chosen and Send disabled', async () => {
        const host = create();
        await fixture.whenStable();
        fixture.detectChanges();
        const send = Array.from(host.querySelectorAll('button')).find((b) => b.textContent!.includes('Send'))!;
        expect(send.disabled).toBeTrue();
        expect(host.querySelector('.preview')).toBeNull();
    });

    it('states the privacy route in one plain line', () => {
        const host = create();
        expect(host.textContent).toContain(
            'Map tiles and searches go through this server to OpenStreetMap; the location you send is end-to-end encrypted.'
        );
    });

    describe('the current location', () => {
        it('previews the fix with its accuracy, then sends it with the title', async () => {
            mockGeolocation((ok) => ok(fix(50.4501234, 30.5234567)));
            const host = create();
            const sent: LocationPayload[] = [];
            fixture.componentInstance.submitted.subscribe((l) => sent.push(l));

            await press(host, 'Use my current location');
            expect(host.querySelector('.preview .coords')!.textContent).toContain('50.45012, 30.52346');
            expect(host.querySelector('.preview')!.textContent).toContain('Accurate to about 30 m');

            fixture.componentInstance.onLabelInput('Cafe');
            await press(host, 'Send');

            expect(sent).toEqual([{ lat: 50.450123, lon: 30.523457, accuracy: 30, label: 'Cafe' }]);
        });

        const outcomes: [string, number, string][] = [
            ['denied', 1, 'denied'],
            ['unavailable', 2, 'could not be determined'],
            ['timeout', 3, 'took too long'],
        ];
        for (const [name, code, text] of outcomes) {
            it(`explains a ${name} outcome inline, does not retry, and does not block choosing a place`, async () => {
                mockGeolocation((_, fail) => fail({ code } as GeolocationPositionError));
                const host = create();

                await press(host, 'Use my current location');

                expect(host.querySelector('.locate .error')!.textContent).toContain(text);
                expect(getCurrentPosition).toHaveBeenCalledTimes(1);

                // The map and the coordinates field still work after the refusal.
                pickOnMap({ lat: 10, lon: 20 });
                expect(fixture.componentInstance.canSend()).toBeTrue();
                type(host, 'input[inputmode="decimal"]', '11, 21');
                expect(fixture.componentInstance.point()).toEqual({ lat: 11, lon: 21 });
            });
        }

        it('says so when the browser has no geolocation, and the map still works', async () => {
            spyOnProperty(navigator, 'geolocation', 'get').and.returnValue(undefined as never);
            const host = create();
            await press(host, 'Use my current location');
            expect(host.querySelector('.locate .error')!.textContent).toContain('does not offer location access');
            pickOnMap({ lat: 1, lon: 2 });
            expect(fixture.componentInstance.canSend()).toBeTrue();
        });

        it('refuses to send while sending is blocked', async () => {
            mockGeolocation((ok) => ok(fix(1, 2)));
            const host = create();
            fixture.componentRef.setInput('blockedReason', 'Blocked.');
            const sent: LocationPayload[] = [];
            fixture.componentInstance.submitted.subscribe((l) => sent.push(l));

            await press(host, 'Use my current location');
            fixture.componentInstance.send();

            expect(sent).toEqual([]);
            expect(host.textContent).toContain('Blocked.');
        });
    });

    describe('choosing on the map', () => {
        it('a tap or drag sets the point, fills the coordinates field and offers "Dropped pin" as the title', () => {
            const host = create();
            pickOnMap({ lat: 48.858844, lon: 2.294351 });

            expect(fixture.componentInstance.point()).toEqual({ lat: 48.858844, lon: 2.294351 });
            expect(host.querySelector<HTMLInputElement>('input[inputmode="decimal"]')!.value).toBe(
                '48.858844, 2.294351'
            );
            expect(fixture.componentInstance.label()).toBe(DROPPED_PIN_LABEL);
        });

        it('has no accuracy for a place that is not a GPS fix, and the payload says so', async () => {
            mockGeolocation((ok) => ok(fix(1, 2, 25)));
            const host = create();
            const sent: LocationPayload[] = [];
            fixture.componentInstance.submitted.subscribe((l) => sent.push(l));

            await press(host, 'Use my current location');
            expect(fixture.componentInstance.accuracy()).toBe(25);

            pickOnMap({ lat: 3, lon: 4 });
            expect(fixture.componentInstance.accuracy()).toBeNull();
            expect(host.querySelector('.preview')!.textContent).not.toContain('Accurate');

            fixture.componentInstance.send();
            expect(sent[0]).toEqual({ lat: 3, lon: 4, accuracy: null, label: DROPPED_PIN_LABEL });
        });

        it('never overwrites a title the user typed', () => {
            create();
            pickOnMap({ lat: 1, lon: 1 });
            fixture.componentInstance.onLabelInput('Our spot');
            pickOnMap({ lat: 2, lon: 2 });
            expect(fixture.componentInstance.label()).toBe('Our spot');
        });

        it('hands the map the chosen point so the marker follows the field, and listens to its picks', async () => {
            const host = create();
            const map = await mapComponent();
            expect(map.pickable()).toBeTrue();
            expect(map.point()).toBeNull();

            type(host, 'input[inputmode="decimal"]', '12.5, -40.25');
            expect(map.point()).toEqual({ lat: 12.5, lon: -40.25 });

            map.picked.emit({ lat: 1.5, lon: 2.5 });
            fixture.detectChanges();
            expect(fixture.componentInstance.point()).toEqual({ lat: 1.5, lon: 2.5 });
            expect(map.point()).toEqual({ lat: 1.5, lon: 2.5 });
        });
    });

    describe('coordinates field', () => {
        it('sets the point from a pasted pair and clears the error', () => {
            const host = create();
            type(host, 'input[inputmode="decimal"]', '(50.4501; 30.5234)');
            expect(fixture.componentInstance.point()).toEqual({ lat: 50.4501, lon: 30.5234 });
            expect(host.querySelector('#location-coord-error')).toBeNull();
            expect(fixture.componentInstance.canSend()).toBeTrue();
        });

        const bad: [string, string][] = [
            ['91, 10', 'Latitude must be between -90 and 90'],
            ['10, 181', 'Longitude must be between -180 and 180'],
            ['somewhere', 'Use the form'],
        ];
        for (const [text, message] of bad) {
            it(`rejects "${text}" inline and does not send`, () => {
                const host = create();
                type(host, 'input[inputmode="decimal"]', text);
                const error = host.querySelector('#location-coord-error')!;
                expect(error.textContent).toContain(message);
                expect(host.querySelector('input[inputmode="decimal"]')!.getAttribute('aria-invalid')).toBe('true');
                expect(fixture.componentInstance.point()).toBeNull();
                expect(fixture.componentInstance.canSend()).toBeFalse();
            });
        }

        it('keeps the last good place selectable while the field holds a typo, but blocks Send until it is fixed', () => {
            const host = create();
            type(host, 'input[inputmode="decimal"]', '10, 20');
            type(host, 'input[inputmode="decimal"]', '10, 2000');
            expect(fixture.componentInstance.canSend()).toBeFalse();
            type(host, 'input[inputmode="decimal"]', '10, 21');
            expect(fixture.componentInstance.canSend()).toBeTrue();
            expect(fixture.componentInstance.point()).toEqual({ lat: 10, lon: 21 });
        });
    });

    describe('search', () => {
        it('waits for typing to stop, then searches once for what was typed', fakeAsync(() => {
            const host = create();
            type(host, '#location-search', 'Ma');
            type(host, '#location-search', 'Mai');
            tick(SEARCH_DEBOUNCE_MS - 50);
            type(host, '#location-search', 'Maidan');
            tick(SEARCH_DEBOUNCE_MS - 50);
            expect(search).not.toHaveBeenCalled();
            tick(60);
            fixture.detectChanges();

            expect(search).toHaveBeenCalledTimes(1);
            expect(search).toHaveBeenCalledWith('Maidan');
            expect(host.querySelectorAll('[role="option"]')).toHaveSize(2);
        }));

        it('does not search for one or two characters', fakeAsync(() => {
            const host = create();
            type(host, '#location-search', 'ab');
            tick(SEARCH_DEBOUNCE_MS * 2);
            expect(search).not.toHaveBeenCalled();
            expect(host.querySelector('[role="listbox"]')).toBeNull();
        }));

        it('shows a loading note while waiting and drops a response that was superseded', fakeAsync(() => {
            const first = new Subject<PlaceResult[]>();
            search.and.returnValues(first, of([PLACES[1]]));
            const host = create();

            type(host, '#location-search', 'Maidan');
            tick(SEARCH_DEBOUNCE_MS);
            fixture.detectChanges();
            expect(host.querySelector('.status')!.textContent).toContain('Searching');

            type(host, '#location-search', 'Lavra');
            tick(SEARCH_DEBOUNCE_MS);
            first.next(PLACES);
            fixture.detectChanges();

            const titles = Array.from(host.querySelectorAll('.result-title')).map((e) => e.textContent);
            expect(titles).toEqual(['Lavra']);
        }));

        it('selects with the keyboard: arrows move, Enter picks, and the title is prefilled', fakeAsync(() => {
            const host = create();
            type(host, '#location-search', 'Kyiv');
            tick(SEARCH_DEBOUNCE_MS);
            fixture.detectChanges();

            keydown(host, 'ArrowDown');
            keydown(host, 'ArrowDown');
            const input = host.querySelector('#location-search')!;
            expect(input.getAttribute('aria-activedescendant')).toBe('location-result-1');
            expect(host.querySelector('#location-result-1')!.getAttribute('aria-selected')).toBe('true');
            keydown(host, 'ArrowUp');
            keydown(host, 'ArrowUp');
            expect(input.getAttribute('aria-activedescendant')).toBe('location-result-1');
            keydown(host, 'ArrowDown');
            expect(input.getAttribute('aria-activedescendant')).toBe('location-result-0');

            const enter = keydown(host, 'Enter');
            expect(enter.defaultPrevented).toBeTrue();

            expect(fixture.componentInstance.point()).toEqual({ lat: 50.4501, lon: 30.5234 });
            expect(fixture.componentInstance.label()).toBe('Maidan');
            expect(host.querySelector('[role="listbox"]')).toBeNull();
        }));

        it('picks a result by click', fakeAsync(() => {
            const host = create();
            type(host, '#location-search', 'Kyiv');
            tick(SEARCH_DEBOUNCE_MS);
            fixture.detectChanges();

            host.querySelectorAll<HTMLElement>('[role="option"]')[1].click();
            fixture.detectChanges();

            expect(fixture.componentInstance.point()).toEqual({ lat: 50.4346, lon: 30.5576 });
            expect(host.querySelector<HTMLInputElement>('input[inputmode="decimal"]')!.value).toBe(
                '50.434600, 30.557600'
            );
        }));

        it('closes the list on Escape without closing the dialog', fakeAsync(() => {
            const host = create();
            type(host, '#location-search', 'Kyiv');
            tick(SEARCH_DEBOUNCE_MS);
            fixture.detectChanges();

            const escape = keydown(host, 'Escape');

            expect(escape.defaultPrevented).toBeTrue();
            expect(host.querySelector('[role="listbox"]')).toBeNull();
        }));

        it('does not repeat a search it already has the answer to', fakeAsync(() => {
            const host = create();
            type(host, '#location-search', 'Kyiv');
            tick(SEARCH_DEBOUNCE_MS);
            type(host, '#location-search', 'Kyi');
            type(host, '#location-search', 'kyiv');
            tick(SEARCH_DEBOUNCE_MS);
            expect(search).toHaveBeenCalledTimes(1);
        }));

        it('says when nothing was found', fakeAsync(() => {
            search.and.returnValue(of([]));
            const host = create();
            type(host, '#location-search', 'qqqqqq');
            tick(SEARCH_DEBOUNCE_MS);
            fixture.detectChanges();
            expect(host.querySelector('.status')!.textContent).toContain('No places found');
        }));

        it('reports a failed search inline and leaves the map and coordinates usable', fakeAsync(() => {
            search.and.returnValue(throwError(() => new HttpErrorResponse({ status: 502 })));
            const host = create();
            type(host, '#location-search', 'Kyiv');
            tick(SEARCH_DEBOUNCE_MS);
            fixture.detectChanges();

            expect(host.textContent).toContain('Search is unavailable right now');
            pickOnMap({ lat: 5, lon: 6 });
            expect(fixture.componentInstance.canSend()).toBeTrue();
        }));

        it('tells a rate limit apart from an outage', fakeAsync(() => {
            search.and.returnValue(throwError(() => new HttpErrorResponse({ status: 429 })));
            const host = create();
            type(host, '#location-search', 'Kyiv');
            tick(SEARCH_DEBOUNCE_MS);
            fixture.detectChanges();
            expect(host.textContent).toContain('Too many searches');
        }));
    });

    describe('layout', () => {
        for (const width of PHONE_WIDTHS) {
            it(`has no horizontal overflow at ${width}px, with a result list and an error showing`, fakeAsync(() => {
                const host = create();
                type(host, '#location-search', 'Kyiv');
                tick(SEARCH_DEBOUNCE_MS);
                type(host, 'input[inputmode="decimal"]', '999, 0');
                fixture.detectChanges();
                pickOnMap({ lat: 50.450123, lon: 30.523457 });
                fixture.componentInstance.onLabelInput('A rather long title for a place somewhere far away from here');
                fixture.detectChanges();

                const frame = mountInFrame(host, width, 1400);
                try {
                    expect(horizontalOverflow(frame, host)).withContext(`${width}px`).toEqual([]);
                } finally {
                    frame.dispose();
                }
            }));
        }
    });
});
