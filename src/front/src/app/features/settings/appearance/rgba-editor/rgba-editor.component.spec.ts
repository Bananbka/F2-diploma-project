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

    const slider = (key: string): HTMLInputElement =>
        root.querySelector<HTMLInputElement>(`input.slider[id$="-${key}"]`)!;
    const hexField = (): HTMLInputElement => root.querySelector<HTMLInputElement>('input.hex')!;

    beforeEach(() => TestBed.configureTestingModule({ imports: [RgbaEditorComponent] }));

    it('shows four labelled sliders and four number fields, plus a hex field', () => {
        setup('#3b82f680');
        expect(root.querySelectorAll('input[type="range"]').length).toBe(4);
        expect(root.querySelectorAll('input[type="number"]').length).toBe(4);
        for (const key of ['r', 'g', 'b', 'a']) {
            const input = slider(key);
            expect(root.querySelector(`label[for="${input.id}"]`))
                .withContext(key)
                .not.toBeNull();
        }
        expect(hexField().value).toBe('#3b82f680');
        expect(root.querySelector(`label[for="${hexField().id}"]`)).not.toBeNull();
    });

    it('reflects the colour: channels, opacity as a percentage', () => {
        setup('#3b82f680');
        expect(slider('r').value).toBe('59');
        expect(slider('g').value).toBe('130');
        expect(slider('b').value).toBe('246');
        expect(slider('a').value).toBe('50');
        const numbers = Array.from(root.querySelectorAll<HTMLInputElement>('input.num')).map((n) => n.value);
        expect(numbers).toEqual(['59', '130', '246', '50']);
    });

    it('shows the default colour, fully opaque, while none is chosen, with Reset disabled', () => {
        setup(null);
        expect(hexField().value).toBe('#a358f9');
        expect(slider('a').value).toBe('100');
        expect(root.querySelector<HTMLButtonElement>('.reset')!.disabled).toBeTrue();
    });

    it('emits the whole colour when a slider moves', () => {
        setup('#3b82f6');
        slider('r').value = '10';
        slider('r').dispatchEvent(new Event('input'));
        expect(emitted).toEqual(['#0a82f6']);
    });

    it('makes the colour translucent from the opacity slider, and opaque again at 100', () => {
        setup('#3b82f6');
        slider('a').value = '30';
        slider('a').dispatchEvent(new Event('input'));
        expect(emitted).toEqual(['#3b82f64d']);

        fixture.componentRef.setInput('color', '#3b82f64d');
        fixture.detectChanges();
        slider('a').value = '100';
        slider('a').dispatchEvent(new Event('input'));
        expect(emitted[1]).toBe('#3b82f6');
    });

    it('clamps a number typed out of range', () => {
        setup('#3b82f6');
        const num = root.querySelectorAll<HTMLInputElement>('input.num')[0];
        num.value = '999';
        num.dispatchEvent(new Event('change'));
        expect(emitted).toEqual(['#ff82f6']);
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

    it('can be driven from the keyboard: every control is a native focusable input or button', () => {
        setup('#3b82f6');
        const controls = root.querySelectorAll<HTMLElement>('input, button');
        expect(controls.length).toBe(10);
        for (const el of Array.from(controls)) {
            expect(el.tabIndex).toBeGreaterThanOrEqual(0);
        }
        expect(root.querySelector('[role="group"]')!.getAttribute('aria-label')).toContain('Your bubble');
    });
});
