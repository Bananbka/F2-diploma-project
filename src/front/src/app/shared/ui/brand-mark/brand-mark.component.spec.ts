import { ComponentFixture, TestBed } from '@angular/core/testing';

import { BrandMarkComponent } from './brand-mark.component';

describe('BrandMarkComponent', () => {
    let fixture: ComponentFixture<BrandMarkComponent>;

    function render(inputs: Record<string, unknown> = {}): HTMLImageElement {
        fixture = TestBed.createComponent(BrandMarkComponent);
        for (const [key, value] of Object.entries(inputs)) {
            fixture.componentRef.setInput(key, value);
        }
        fixture.detectChanges();
        return (fixture.nativeElement as HTMLElement).querySelector('img')!;
    }

    it('renders the transparent mark at the requested size', () => {
        const img = render({ size: 48 });
        expect(img.getAttribute('src')).toBe('/logo/mark.svg');
        expect(img.getAttribute('width')).toBe('48');
        expect(img.getAttribute('height')).toBe('48');
    });

    it('shows the wordmark only when asked, keeping the mark decorative', () => {
        render({ wordmark: true });
        expect((fixture.nativeElement as HTMLElement).querySelector('.wordmark')?.textContent).toBe('Mess&Gags');
        render();
        expect((fixture.nativeElement as HTMLElement).querySelector('.wordmark')).toBeNull();
    });

    it('is decorative by default: hidden from assistive technology', () => {
        const img = render();
        expect(img.getAttribute('aria-hidden')).toBe('true');
        expect(img.getAttribute('alt')).toBe('');
        expect(img.getAttribute('role')).toBe('presentation');
    });

    it('becomes a labelled image when it is not decorative', () => {
        const img = render({ decorative: false });
        expect(img.getAttribute('role')).toBe('img');
        expect(img.getAttribute('alt')).toBe('Mess&Gags');
        expect(img.hasAttribute('aria-hidden')).toBeFalse();
    });
});
