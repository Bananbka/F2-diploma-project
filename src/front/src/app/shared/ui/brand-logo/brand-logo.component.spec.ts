import { TestBed } from '@angular/core/testing';

import { BrandLogoComponent } from './brand-logo.component';

describe('BrandLogoComponent', () => {
    it('shows the mark beside the wordmark text, with the ampersand as its own accent span', () => {
        const fixture = TestBed.createComponent(BrandLogoComponent);
        fixture.componentRef.setInput('size', 28);
        fixture.detectChanges();
        const host = fixture.nativeElement as HTMLElement;

        expect(host.querySelector('.wordmark')!.textContent).toBe('Mess&Gags');
        expect(host.querySelector('.amp')!.textContent).toBe('&');
        const img = host.querySelector('img')!;
        expect(img.getAttribute('width')).toBe('28');
        // The text carries the name, so the picture must not be announced a second time.
        expect(img.getAttribute('aria-hidden')).toBe('true');
    });
});
