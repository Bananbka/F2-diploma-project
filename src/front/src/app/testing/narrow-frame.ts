/**
 * Layout tests at a phone's width, in a real browser.
 *
 * Karma runs in a window whose width is the runner's, and media queries answer to that. An `<iframe>`
 * has a viewport of its own, so a component's DOM moved into one is laid out against the iframe's width
 * and every `@media (width < ...)` in its stylesheet answers for the phone. The component's styles (the
 * `<style>` elements Angular put in the document head, and the global stylesheet) are copied across;
 * the nodes keep their event listeners, so the component still works.
 *
 * Call it after the component has rendered everything it is going to: styles of a child created later
 * are not in the copy.
 */
export interface NarrowFrame {
    readonly document: Document;
    readonly window: Window;
    dispose(): void;
}

export function mountInFrame(element: HTMLElement, width: number, height = 700): NarrowFrame {
    const frame = document.createElement('iframe');
    // visibility, not display: a hidden frame has no layout to measure.
    frame.style.cssText = `position:fixed;top:0;left:0;width:${width}px;height:${height}px;border:0;visibility:hidden`;
    document.body.appendChild(frame);

    const doc = frame.contentDocument!;
    doc.open();
    doc.write('<!doctype html><html><head></head><body style="margin:0"></body></html>');
    doc.close();

    for (const node of Array.from(document.head.querySelectorAll('style, link[rel="stylesheet"]'))) {
        if (node instanceof HTMLLinkElement) {
            // A copied <link> loads after the measurements are taken. The global stylesheet (tokens, the
            // box-sizing reset, the root font size) is needed for them to mean anything, so it is read
            // synchronously and inlined.
            const request = new XMLHttpRequest();
            request.open('GET', node.href, false);
            request.send();
            const style = doc.createElement('style');
            style.textContent = request.status === 200 ? request.responseText : '';
            doc.head.appendChild(style);
        } else {
            doc.head.appendChild(node.cloneNode(true));
        }
    }
    // Measurements are taken at once, so an entrance animation must not be caught half way.
    const still = doc.createElement('style');
    still.textContent = '*,*::before,*::after{animation:none!important;transition:none!important}';
    doc.head.appendChild(still);
    doc.body.appendChild(element);

    return {
        document: doc,
        window: frame.contentWindow!,
        dispose: () => frame.remove(),
    };
}

/** True when the element takes part in layout (not `display: none`). */
export function isShown(element: Element | null): boolean {
    return !!element && (element as HTMLElement).getClientRects().length > 0;
}

/** The phone widths the layout is checked at: the narrowest supported, two common ones, and a large phone. */
export const PHONE_WIDTHS = [320, 360, 390, 412] as const;

function describeElement(element: Element): string {
    const classes = element.classList.length ? `.${Array.from(element.classList).join('.')}` : '';
    return `${element.tagName.toLowerCase()}${classes}`;
}

/**
 * What makes a frame scroll or clip sideways, as a list of readable culprits (empty means none).
 * Flags the page itself, any element that has become a horizontal scroller and actually scrolls, and any
 * element that sticks out of the viewport without an ancestor that clips it. Truncated text
 * (`overflow: hidden` + ellipsis) is deliberately not a finding.
 */
export function horizontalOverflow(frame: NarrowFrame, root: ParentNode = frame.document.body): string[] {
    const doc = frame.document;
    const view = frame.window;
    const found: string[] = [];
    const page = doc.documentElement;
    if (page.scrollWidth > page.clientWidth) {
        found.push(`page scrollWidth ${page.scrollWidth} > ${page.clientWidth}`);
    }
    const clipped = (element: Element): boolean => {
        for (let parent = element.parentElement; parent; parent = parent.parentElement) {
            const overflow = view.getComputedStyle(parent).overflowX;
            if (overflow !== 'visible') {
                return true;
            }
        }
        return false;
    };
    for (const element of Array.from(root.querySelectorAll<HTMLElement>('*'))) {
        if (!isShown(element)) {
            continue;
        }
        const style = view.getComputedStyle(element);
        if (style.position === 'fixed' && style.visibility === 'hidden') {
            continue;
        }
        if ((style.overflowX === 'auto' || style.overflowX === 'scroll') && element.scrollWidth > element.clientWidth) {
            found.push(
                `${describeElement(element)} scrolls sideways (${element.scrollWidth} > ${element.clientWidth})`
            );
            continue;
        }
        const box = element.getBoundingClientRect();
        if (box.width > 0 && (box.right > view.innerWidth + 1 || box.left < -1) && !clipped(element)) {
            found.push(`${describeElement(element)} spans ${Math.round(box.left)}..${Math.round(box.right)}`);
        }
    }
    return found;
}
