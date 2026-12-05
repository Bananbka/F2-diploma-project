import { ComponentFixture, TestBed } from '@angular/core/testing';

import { RgbaEditorComponent } from './rgba-editor.component';

describe('RgbaEditorComponent', () => {
    let fixture: ComponentFixture<RgbaEditorComponent>;
    let root: HTMLElement;
    let emitted: string[];
    let resets: number;

    function setup(color: string | null, warning: string | null = null): void {
        fixture = TestBed.createComponent(RgbaEditorComponent);
        fixture.componentRef.setInput('label', 'Your bubble');
        fixture.componentRef.setInput('color', color);
        fixture.componentRef.setInput('fallback', '#a358f9');
        fixture.componentRef.setInput('warning', warning);
        root = fixture.nativeElement as HTMLElement;
        emitted = [];
        resets = 0;
        fixture.componentInstance.colorChange.subscribe((c) => emitted.push(c));
        fixture.componentInstance.reset.subscribe(() => resets++);
        fixture.detectChanges();
    }

    const opacity = (): HTMLInputElement => root.querySelector<HTMLInputElement>('input.slider')!;
    const percentField = (): HTMLInputElement => root.querySelector<HTMLInputElement>('input.num')!;
    const hexField = (): HTMLInputElement => root.querySelector<HTMLInputElement>('input.hex')!;
    const square = (): HTMLElement => root.querySelector<HTMLElement>('.square')!;
    const hue = (): HTMLElement => root.querySelector<HTMLElement>('.hue')!;
    const press = (el: HTMLElement, key: string, shiftKey = false): void => {
        el.dispatchEvent(new KeyboardEvent('keydown', { key, shiftKey, bubbles: true, cancelable: true }));
    };

    beforeEach(() => TestBed.configureTestingModule({ imports: [RgbaEditorComponent] }));

    it('has a colour square, a hue slider and ONE opacity control, with no red/green/blue controls', () => {
        setup('#3b82f680');
        expect(square().getAttribute('role')).toBe('slider');
        expect(hue().getAttribute('role')).toBe('slider');
        expect(root.querySelectorAll('input[type="range"]').length).toBe(1);
        expect(root.querySelectorAll('input[type="number"]').length).toBe(1);
        expect(root.querySelector('label[for="' + opacity().id + '"]')).not.toBeNull();
        expect(root.querySelector('label[for="' + hexField().id + '"]')).not.toBeNull();
        expect(square().getAttribute('aria-label')).toContain('Your bubble');
        expect(hue().getAttribute('aria-label')).toContain('Your bubble');
        expect(hexField().value).toBe('#3b82f680');
    });

    it('shows opacity as a percentage', () => {
        setup('#3b82f680');
        expect(opacity().value).toBe('50');
        expect(percentField().value).toBe('50');
    });

    it('shows the default colour, fully opaque, while none is chosen, with Reset disabled', () => {
        setup(null);
        expect(hexField().value).toBe('#a358f9');
        expect(opacity().value).toBe('100');
        expect(root.querySelector<HTMLButtonElement>('.reset')!.disabled).toBeTrue();
    });

    it('moves saturation and brightness from the arrow keys on the square', () => {
        setup('#ff0000');
        press(square(), 'ArrowDown');
        expect(emitted.at(-1)).toBe('#fa0000');
        press(square(), 'ArrowLeft');
        expect(emitted.at(-1)).toBe('#ff0505');
    });

    it('moves the hue from the arrow keys and keeps the opacity', () => {
        setup('#ff000080');
        press(hue(), 'ArrowRight', true);
        const out = emitted.at(-1)!;
        expect(out).toMatch(/^#ff[0-9a-f]{2}0080$/);
        expect(out).not.toBe('#ff000080');
    });

    it('changes only the opacity from the slider, and is opaque again at 100', () => {
        setup('#3b82f6');
        opacity().value = '30';
        opacity().dispatchEvent(new Event('input'));
        expect(emitted).toEqual(['#3b82f64d']);

        fixture.componentRef.setInput('color', '#3b82f64d');
        fixture.detectChanges();
        opacity().value = '100';
        opacity().dispatchEvent(new Event('input'));
        expect(emitted[1]).toBe('#3b82f6');
    });

    it('clamps an opacity typed out of range', () => {
        setup('#3b82f6');
        percentField().value = '999';
        percentField().dispatchEvent(new Event('change'));
        expect(emitted).toEqual(['#3b82f6']);
        percentField().value = '-5';
        percentField().dispatchEvent(new Event('change'));
        expect(emitted[1]).toBe('#3b82f600');
    });

    it('keeps the hue of a transparent or grey colour instead of snapping back to red', () => {
        setup('#3b82f6');
        opacity().value = '0';
        opacity().dispatchEvent(new Event('input'));
        fixture.componentRef.setInput('color', emitted.at(-1)!);
        fixture.detectChanges();
        press(square(), 'ArrowDown');
        expect(emitted.at(-1)).toMatch(/^#[0-9a-f]{6}00$/);
        expect(emitted.at(-1)!.slice(0, 7)).not.toBe('#ff0000');
    });

    it('applies a valid hex as it is typed, with or without the hash and in either length', () => {
        setup(null);
        hexField().value = '112233';
        hexField().dispatchEvent(new Event('input'));
        hexField().value = '#aabbcc80';
        hexField().dispatchEvent(new Event('input'));
        expect(emitted).toEqual(['#112233', '#aabbcc80']);
    });

    it('flags an invalid hex without emitting, and settles on the real value when the field is left', () => {
        setup('#3b82f6');
        hexField().value = '#3b82';
        hexField().dispatchEvent(new Event('input'));
        fixture.detectChanges();
        expect(emitted).toEqual([]);
        expect(hexField().getAttribute('aria-invalid')).toBe('true');
        expect(root.querySelector('.hex-help')!.textContent).toContain('#rrggbbaa');

        hexField().dispatchEvent(new Event('blur'));
        fixture.detectChanges();
        expect(hexField().value).toBe('#3b82f6');
        expect(hexField().getAttribute('aria-invalid')).toBe('false');
    });

    it('resets to the default through its button', () => {
        setup('#3b82f680');
        const button = root.querySelector<HTMLButtonElement>('.reset')!;
        expect(button.disabled).toBeFalse();
        expect(button.getAttribute('aria-label')).toBe('Reset Your bubble colour to default');
        button.click();
        expect(resets).toBe(1);
    });

    it('paints the swatch over a checkerboard so transparency is visible', () => {
        setup('#3b82f640');
        const check = root.querySelector<HTMLElement>('.check')!;
        expect(getComputedStyle(check).backgroundImage).toContain('linear-gradient');
        expect(check.querySelector<HTMLElement>('.fill')!.style.background).toContain('rgba(59, 130, 246, 0.25');
    });

    it('always renders the warning line, so showing one does not move the layout', () => {
        setup('#3b82f6');
        const line = root.querySelector<HTMLElement>('.warning')!;
        const before = line.getBoundingClientRect().height;
        expect(line.textContent!.trim()).toBe('');

        fixture.componentRef.setInput('warning', 'Hard to read.');
        fixture.detectChanges();
        expect(line.textContent).toContain('Hard to read.');
        expect(line.getAttribute('role')).toBe('status');
        expect(line.getBoundingClientRect().height).toBe(before);
    });

    it('can be driven from the keyboard: every control is focusable', () => {
        setup('#3b82f6');
        const controls = root.querySelectorAll<HTMLElement>('input, button, [role="slider"]');
        expect(controls.length).toBe(6);
        for (const el of Array.from(controls)) {
            expect(el.tabIndex).toBeGreaterThanOrEqual(0);
        }
        expect(root.querySelector('[role="group"]')!.getAttribute('aria-label')).toContain('Your bubble');
    });
});
