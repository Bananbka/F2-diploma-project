import { fakeAsync, TestBed, tick } from '@angular/core/testing';

import { DISMISS_AFTER_MS, ToastService } from '../../../core/services/toast.service';
import { ToastHostComponent } from './toast-host.component';

describe('ToastHostComponent', () => {
    let toast: ToastService;

    function render() {
        const fixture = TestBed.createComponent(ToastHostComponent);
        fixture.detectChanges();
        return fixture;
    }

    beforeEach(() => {
        TestBed.configureTestingModule({ imports: [ToastHostComponent] });
        toast = TestBed.inject(ToastService);
    });

    it('renders an error as role=alert with a verb label and the real timer duration', fakeAsync(() => {
        toast.error('Could not save');
        const fixture = render();
        const el = fixture.nativeElement.querySelector('.toast') as HTMLElement;
        expect(el.getAttribute('role')).toBe('alert');
        expect(el.querySelector('.sl-label')?.textContent).toBe('Failed');
        expect(el.querySelector('.sl-text')?.textContent).toBe('Could not save');
        expect(el.style.getPropertyValue('--sl-duration')).toBe(`${DISMISS_AFTER_MS}ms`);
        expect(el.querySelector('.sl-sweep')).not.toBeNull();
        tick(DISMISS_AFTER_MS);
    }));

    it('renders info as role=status with the action as a text link that runs once', fakeAsync(() => {
        const run = jasmine.createSpy('run');
        toast.info('Chat archived', { label: 'Undo', run });
        const fixture = render();
        const el = fixture.nativeElement.querySelector('.toast') as HTMLElement;
        expect(el.getAttribute('role')).toBe('status');
        (el.querySelector('.sl-link') as HTMLButtonElement).click();
        expect(run).toHaveBeenCalledTimes(1);
        expect(toast.toasts().length).toBe(0);
    }));

    it('dismisses after the duration, but not while paused', fakeAsync(() => {
        toast.info('Hello');
        const id = toast.toasts()[0].id;
        tick(DISMISS_AFTER_MS - 1000);
        toast.pause(id);
        tick(DISMISS_AFTER_MS * 2);
        expect(toast.toasts().length).toBe(1);
        toast.resume(id);
        tick(999);
        expect(toast.toasts().length).toBe(1);
        tick(1);
        expect(toast.toasts().length).toBe(0);
    }));
});
