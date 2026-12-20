import { HttpErrorResponse } from '@angular/common/http';
import { ComponentFixture, TestBed } from '@angular/core/testing';

import { BrowserDataService } from '../../../../core/services/browser-data.service';
import { SessionService } from '../../../../core/services/session.service';
import { SettingsService } from '../../settings.service';
import { DeleteAccountDialogComponent } from './delete-account-dialog.component';

describe('DeleteAccountDialogComponent', () => {
    let fixture: ComponentFixture<DeleteAccountDialogComponent>;
    let component: DeleteAccountDialogComponent;
    let root: HTMLElement;
    let session: jasmine.SpyObj<SessionService>;
    let browserData: jasmine.SpyObj<BrowserDataService>;
    let settings: SettingsService;

    const dialog = () => root.querySelector<HTMLElement>('[role="dialog"]');
    const confirmButton = () => root.querySelector<HTMLButtonElement>('.btn.is-danger')!;

    beforeEach(() => {
        session = jasmine.createSpyObj<SessionService>('SessionService', ['deleteAccount']);
        session.deleteAccount.and.resolveTo();
        browserData = jasmine.createSpyObj<BrowserDataService>('BrowserDataService', ['reloadTo']);

        TestBed.configureTestingModule({
            imports: [DeleteAccountDialogComponent],
            providers: [
                { provide: SessionService, useValue: session },
                { provide: BrowserDataService, useValue: browserData },
            ],
        });
        settings = TestBed.inject(SettingsService);

        fixture = TestBed.createComponent(DeleteAccountDialogComponent);
        component = fixture.componentInstance;
        root = fixture.nativeElement as HTMLElement;
        fixture.detectChanges();
    });

    function type(password: string): void {
        const input = root.querySelector<HTMLInputElement>('#deletePassword')!;
        input.value = password;
        input.dispatchEvent(new Event('input'));
        fixture.detectChanges();
    }

    it('is a labelled modal that states the consequences, with the dangerous button disabled until a password is typed', () => {
        expect(dialog()!.getAttribute('aria-modal')).toBe('true');
        expect(dialog()!.textContent).toContain('This is permanent and cannot be undone');
        expect(confirmButton().disabled).toBeTrue();

        type('hunter2');
        expect(confirmButton().disabled).toBeFalse();
    });

    it('offers keeping or deleting messages, keeping them by default', () => {
        const radios = root.querySelectorAll<HTMLInputElement>('input[type="radio"]');
        expect(radios.length).toBe(2);
        expect(radios[0].checked).toBeTrue();
        expect(radios[1].checked).toBeFalse();
        expect(root.textContent).toContain('Keep them');
        expect(root.textContent).toContain('Delete all my messages');
    });

    it('sends the default choice, and the browser-forget box, with the password', async () => {
        type('correct horse');
        await component.confirm();

        expect(session.deleteAccount).toHaveBeenCalledWith('correct horse', false, true);
    });

    it('sends delete_messages when the user chooses to delete their messages, and lets them leave the box unticked', async () => {
        root.querySelectorAll<HTMLInputElement>('input[type="radio"]')[1].click();
        root.querySelector<HTMLInputElement>('.check input')!.click();
        fixture.detectChanges();
        type('pw');
        await component.confirm();

        expect(session.deleteAccount).toHaveBeenCalledWith('pw', true, false);
    });

    it('closes settings and loads the login page afresh after deleting', async () => {
        settings.open('privacy');
        type('pw');
        await component.confirm();

        expect(settings.isOpen()).toBeFalse();
        expect(browserData.reloadTo).toHaveBeenCalledWith('/login');
    });

    it('keeps the dialog open and says nothing was deleted on a wrong password', async () => {
        session.deleteAccount.and.rejectWith(new HttpErrorResponse({ status: 401 }));
        type('wrong');
        await component.confirm();
        fixture.detectChanges();

        expect(dialog()).toBeTruthy();
        expect(root.querySelector('[role="alert"]')?.textContent).toContain('has not been deleted');
        expect(browserData.reloadTo).not.toHaveBeenCalled();
    });

    it('explains rate limiting and generic failures', async () => {
        type('x');
        session.deleteAccount.and.rejectWith(new HttpErrorResponse({ status: 429 }));
        await component.confirm();
        expect(component.error()).toContain('Too many attempts');

        session.deleteAccount.and.rejectWith(new HttpErrorResponse({ status: 500 }));
        await component.confirm();
        expect(component.error()).toContain('Nothing was changed');
    });

    it('cannot be dismissed while the request is in flight', async () => {
        let finish!: () => void;
        session.deleteAccount.and.returnValue(new Promise<void>((resolve) => (finish = resolve)));
        const closed = jasmine.createSpy('closed');
        component.closed.subscribe(closed);
        type('pw');
        const pending = component.confirm();
        component.close();
        expect(closed).not.toHaveBeenCalled();

        finish();
        await pending;
    });

    it('closes on Escape without letting the key reach the settings dialog', () => {
        const closed = jasmine.createSpy('closed');
        component.closed.subscribe(closed);
        const event = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
        spyOn(event, 'stopPropagation').and.callThrough();
        dialog()!.dispatchEvent(event);

        expect(closed).toHaveBeenCalled();
        expect(event.defaultPrevented).toBeTrue();
        expect(event.stopPropagation).toHaveBeenCalled();
    });

    it('can hand over to the data download', () => {
        const requested = jasmine.createSpy('requested');
        component.exportRequested.subscribe(requested);
        root.querySelector<HTMLButtonElement>('.copy .link')!.click();

        expect(requested).toHaveBeenCalled();
    });

    it('uses the same danger button look as the settings row, only larger', () => {
        // Both come from `ui.outline-action(true, ...)`; the dialog button is the large variant.
        const button = confirmButton();
        const style = getComputedStyle(button);
        expect(parseFloat(style.height)).toBeGreaterThan(36);
    });
});
