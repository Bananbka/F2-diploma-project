import {
    afterNextRender,
    ChangeDetectionStrategy,
    Component,
    computed,
    DestroyRef,
    ElementRef,
    inject,
    Injector,
    input,
    signal,
    viewChild,
} from '@angular/core';
import { CircleHelp, LucideAngularModule } from 'lucide-angular';

import { HelpService } from '../../../core/help/help.service';
import { HelpSlug } from '../../../core/help/help-article.model';
import { HELP_TOPICS, HelpTopicKey } from '../../../core/help/help-topics';

/** Space kept between the popover and the viewport's edge, in px. */
const EDGE = 8;
const GAP = 8;
const CLOSE_DELAY_MS = 150;

let nextId = 0;

/**
 * A small "?" that explains the thing beside it in one or two sentences and, when there is more to say,
 * offers "Learn more", which opens the help centre on that article.
 *
 * Name a registered topic (`<app-help-tip key="devices" />`; wording and target live in `HELP_TOPICS`, so
 * a typo does not compile) or give `topic`, `text` and `slug` yourself.
 *
 * Opens on mouse hover, on keyboard focus and on click or tap; a click or tap *pins* it open, so it
 * stays while the pointer moves away, and a second one closes it. Escape, a press outside, scrolling or
 * Tab moving focus away closes it. The popover is drawn in the browser's top layer (the Popover API), so
 * a dialog's `overflow` or a transformed ancestor cannot clip it, and is placed by hand inside the
 * viewport: it flips above the button when there is no room below and never overflows either side.
 */
@Component({
    selector: 'app-help-tip',
    imports: [LucideAngularModule],
    templateUrl: './help-tip.component.html',
    styleUrl: './help-tip.component.scss',
    changeDetection: ChangeDetectionStrategy.OnPush,
    host: {
        '(pointerenter)': 'onPointerEnter($event)',
        '(pointerleave)': 'onPointerLeave($event)',
        '(focusout)': 'onFocusOut($event)',
    },
})
export class HelpTipComponent {
    readonly key = input<HelpTopicKey>();
    readonly topic = input<string>();
    readonly text = input<string>();
    readonly slug = input<HelpSlug | null>(null);

    private readonly help = inject(HelpService);
    private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
    private readonly injector = inject(Injector);
    private readonly trigger = viewChild<ElementRef<HTMLButtonElement>>('trigger');
    private readonly popover = viewChild<ElementRef<HTMLElement>>('pop');

    readonly id = `help-tip-${nextId++}`;
    readonly icon = CircleHelp;
    readonly open = signal(false);

    readonly resolved = computed(() => {
        const entry = this.key() ? HELP_TOPICS[this.key()!] : null;
        return {
            topic: this.topic() ?? entry?.topic ?? 'this',
            text: this.text() ?? entry?.text ?? '',
            slug: this.slug() ?? entry?.slug ?? null,
        };
    });

    private pinned = false;
    private closeTimer: ReturnType<typeof setTimeout> | null = null;
    private stopListening: (() => void) | null = null;

    constructor() {
        inject(DestroyRef).onDestroy(() => {
            this.clearTimer();
            this.stopListening?.();
        });
    }

    onClick(): void {
        if (this.open() && this.pinned) {
            this.close();
        } else {
            this.pinned = true;
            this.show();
        }
    }

    onFocus(event: FocusEvent): void {
        // A mouse press also focuses the button; only keyboard focus should open it by itself, the
        // click that follows does the rest.
        let keyboard = false;
        try {
            keyboard = (event.target as HTMLElement).matches(':focus-visible');
        } catch {
            keyboard = false;
        }
        if (keyboard) {
            this.show();
        }
    }

    onPointerEnter(event: PointerEvent): void {
        // Touch has no hover; its tap arrives as a click and pins the tip.
        if (event.pointerType === 'mouse') {
            this.clearTimer();
            this.show();
        }
    }

    onPointerLeave(event: PointerEvent): void {
        if (event.pointerType === 'mouse' && !this.pinned) {
            this.clearTimer();
            this.closeTimer = setTimeout(() => this.close(), CLOSE_DELAY_MS);
        }
    }

    onFocusOut(event: FocusEvent): void {
        const next = event.relatedTarget;
        if (this.open() && next instanceof Node && !this.host.nativeElement.contains(next)) {
            this.close();
        }
    }

    learnMore(): void {
        const slug = this.resolved().slug;
        this.close();
        if (slug) {
            this.help.open(slug);
        }
    }

    /** Escape hands focus back to the button when it was inside the popover. */
    private close(restoreFocus = false): void {
        this.clearTimer();
        this.pinned = false;
        this.stopListening?.();
        this.stopListening = null;
        const pop = this.popover()?.nativeElement;
        const hadFocus = !!pop && pop.contains(pop.ownerDocument.activeElement);
        try {
            pop?.hidePopover?.();
        } catch {
            // Already hidden.
        }
        this.open.set(false);
        if (restoreFocus || hadFocus) {
            this.trigger()?.nativeElement.focus({ preventScroll: true });
        }
    }

    private show(): void {
        this.clearTimer();
        if (this.open()) {
            return;
        }
        this.open.set(true);
        // The popover element exists only once the view has updated.
        afterNextRender(
            () => {
                const pop = this.popover()?.nativeElement;
                if (!pop || !this.open()) {
                    return;
                }
                try {
                    pop.showPopover?.();
                } catch {
                    // Not supported, or already showing: the fixed positioning below still works.
                }
                this.place();
                this.listen();
            },
            { injector: this.injector }
        );
    }

    private place(): void {
        const trigger = this.trigger()?.nativeElement;
        const pop = this.popover()?.nativeElement;
        if (!trigger || !pop) {
            return;
        }
        const doc = trigger.ownerDocument;
        const view = doc.defaultView!;
        const viewportWidth = doc.documentElement.clientWidth || view.innerWidth;
        const viewportHeight = view.innerHeight;

        const width = Math.min(18 * 16, viewportWidth - 2 * EDGE);
        pop.style.width = `${width}px`;
        const height = pop.offsetHeight;
        const anchor = trigger.getBoundingClientRect();

        const left = Math.min(Math.max(anchor.left + anchor.width / 2 - width / 2, EDGE), viewportWidth - width - EDGE);
        let top = anchor.bottom + GAP;
        if (top + height > viewportHeight - EDGE && anchor.top - GAP - height >= EDGE) {
            top = anchor.top - GAP - height;
        }
        top = Math.max(EDGE, Math.min(top, viewportHeight - height - EDGE));
        pop.style.left = `${left}px`;
        pop.style.top = `${top}px`;
    }

    private listen(): void {
        this.stopListening?.();
        const doc = this.host.nativeElement.ownerDocument;
        const view = doc.defaultView!;

        const onKeydown = (event: KeyboardEvent) => {
            if (event.key === 'Escape') {
                // Consumed here, so the dialog the tip sits in does not also close.
                event.preventDefault();
                event.stopPropagation();
                this.close(true);
            }
        };
        const onPointerDown = (event: Event) => {
            if (!this.host.nativeElement.contains(event.target as Node)) {
                this.close();
            }
        };
        const onScroll = (event: Event) => {
            const pop = this.popover()?.nativeElement;
            if (!pop || !(event.target instanceof Node) || !pop.contains(event.target)) {
                this.close();
            }
        };
        const onResize = () => this.place();

        doc.addEventListener('keydown', onKeydown, true);
        doc.addEventListener('pointerdown', onPointerDown, true);
        doc.addEventListener('scroll', onScroll, true);
        view.addEventListener('resize', onResize);
        this.stopListening = () => {
            doc.removeEventListener('keydown', onKeydown, true);
            doc.removeEventListener('pointerdown', onPointerDown, true);
            doc.removeEventListener('scroll', onScroll, true);
            view.removeEventListener('resize', onResize);
        };
    }

    private clearTimer(): void {
        if (this.closeTimer) {
            clearTimeout(this.closeTimer);
            this.closeTimer = null;
        }
    }
}
