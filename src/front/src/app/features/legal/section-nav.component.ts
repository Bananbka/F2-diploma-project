import {
    afterNextRender,
    ChangeDetectionStrategy,
    Component,
    DestroyRef,
    inject,
    input,
    signal,
} from '@angular/core';

export interface SectionPoint {
    id: string;
    title: string;
}

/**
 * A slim rail of points, one per `[data-section]` element inside `scope`, for moving around a long
 * page. The active point follows the reading position through an IntersectionObserver (no scroll
 * listeners); a click scrolls smoothly unless the user prefers reduced motion. Shared by both legal pages.
 */
@Component({
    selector: 'app-section-nav',
    templateUrl: './section-nav.component.html',
    styleUrl: './section-nav.component.scss',
    changeDetection: ChangeDetectionStrategy.OnPush,
})
export class SectionNavComponent {
    /** The element whose descendants are scanned for sections. */
    readonly scope = input.required<HTMLElement>();
    /** The scrolling ancestor; the viewport when omitted. */
    readonly root = input<HTMLElement | null>(null);

    readonly points = signal<SectionPoint[]>([]);
    readonly active = signal<string | null>(null);

    constructor() {
        const destroyRef = inject(DestroyRef);
        afterNextRender(() => {
            const sections = Array.from(this.scope().querySelectorAll<HTMLElement>('[data-section][id]'));
            this.points.set(
                sections.map((el) => ({
                    id: el.id,
                    title: el.querySelector('h2')?.textContent?.trim() ?? el.id,
                }))
            );
            this.active.set(sections[0]?.id ?? null);

            if (typeof IntersectionObserver === 'undefined') return;
            const visible = new Set<string>();
            const observer = new IntersectionObserver(
                (entries) => {
                    for (const entry of entries) {
                        if (entry.isIntersecting) visible.add(entry.target.id);
                        else visible.delete(entry.target.id);
                    }
                    const first = sections.find((el) => visible.has(el.id));
                    if (first) this.active.set(first.id);
                },
                // Only the band near the top of the viewport counts as "being read".
                { root: this.root(), rootMargin: '0px 0px -65% 0px' }
            );
            sections.forEach((el) => observer.observe(el));
            destroyRef.onDestroy(() => observer.disconnect());
        });
    }

    go(event: Event, id: string): void {
        event.preventDefault();
        const target = this.scope().querySelector<HTMLElement>(`[id="${id}"]`);
        if (!target) return;
        this.active.set(id);
        const reduce = typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
        target.scrollIntoView({ behavior: reduce ? 'auto' : 'smooth', block: 'start' });
    }
}
