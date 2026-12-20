import { Component } from '@angular/core';
import { TestBed } from '@angular/core/testing';

import { SkeletonComponent } from './skeleton.component';
import { SkeletonRegionComponent } from './skeleton-region.component';

@Component({
    imports: [SkeletonComponent, SkeletonRegionComponent],
    template: `
        <app-skeleton-region
            [delay]="delay"
            label="Loading chats…"
        >
            <app-skeleton shape="circle" />
            <app-skeleton
                shape="line"
                [lines]="3"
            />
            <app-skeleton
                shape="bubble"
                align="end"
                width="40%"
                height="3rem"
            />
        </app-skeleton-region>
    `,
})
class HostComponent {
    delay = 150;
}

describe('Skeleton primitive', () => {
    function render(): HTMLElement {
        const fixture = TestBed.createComponent(HostComponent);
        fixture.detectChanges();
        document.body.appendChild(fixture.nativeElement);
        return fixture.nativeElement as HTMLElement;
    }

    it('marks the region busy and announces it once, hiding the shapes from assistive tech', () => {
        const host = render();
        const region = host.querySelector('app-skeleton-region')!;
        expect(region.getAttribute('aria-busy')).toBe('true');
        expect(region.getAttribute('role')).toBe('status');
        expect(region.querySelector('.sr-only')?.textContent).toBe('Loading chats…');
        const shapes = host.querySelectorAll('app-skeleton');
        expect(shapes.length).toBe(3);
        shapes.forEach((shape) => expect(shape.getAttribute('aria-hidden')).toBe('true'));
        host.remove();
    });

    it('renders the shape, size and line count it is given', () => {
        const host = render();
        const [circle, lines, bubble] = Array.from(host.querySelectorAll<HTMLElement>('app-skeleton'));
        expect(circle.classList).toContain('shape-circle');
        expect(circle.style.width).toBe('2.5rem');
        expect(lines.querySelectorAll('.bar').length).toBe(3);
        expect(lines.querySelectorAll<HTMLElement>('.bar')[2].style.width).toBe('60%');
        expect(bubble.classList).toContain('is-end');
        expect(bubble.style.width).toBe('40%');
        expect(bubble.style.height).toBe('3rem');
        host.remove();
    });

    it('waits the configured delay before showing, and the default is about 150 ms', () => {
        const host = render();
        const region = host.querySelector<HTMLElement>('app-skeleton-region')!;
        expect(region.style.getPropertyValue('--skeleton-delay')).toBe('150ms');
        const style = getComputedStyle(region);
        expect(style.animationDelay).toBe('0.15s');
        expect(parseFloat(style.opacity)).toBe(0);
        host.remove();
    });

    it('ships a reduced-motion rule that turns the shimmer off', () => {
        const host = render();
        const css = Array.from(document.querySelectorAll('style'))
            .map((el) => el.textContent ?? '')
            .join('\n');
        expect(css).toMatch(/prefers-reduced-motion:\s*reduce[\s\S]*animation:\s*none/);
        host.remove();
    });
});
