import { HttpErrorResponse } from '@angular/common/http';
import { ComponentFixture, fakeAsync, TestBed, tick } from '@angular/core/testing';
import { of, throwError } from 'rxjs';

import { PrivacyApiService } from '../../../../core/services/privacy-api.service';
import { SessionService } from '../../../../core/services/session.service';
import { EmailChangeDialogComponent, RESEND_SECONDS } from './email-change-dialog.component';

describe('EmailChangeDialogComponent', () => {
    let fixture: ComponentFixture<EmailChangeDialogComponent>;
    let component: EmailChangeDialogComponent;
    let root: HTMLElement;
    let api: jasmine.SpyObj<PrivacyApiService>;
    let session: jasmine.SpyObj<SessionService>;

    beforeEach(() => {
        api = jasmine.createSpyObj<PrivacyApiService>('PrivacyApiService', ['requestEmailChange', 'confirmEmailChange']);
        api.requestEmailChange.and.returnValue(of(null));
        api.confirmEmailChange.and.returnValue(of(null));
        session = jasmine.createSpyObj<SessionService>('SessionService', ['refreshUser'], {
            user: (() => ({ email: 'old@example.com' })) as never,
        });
        session.refreshUser.and.resolveTo();

        TestBed.configureTestingModule({
            imports: [EmailChangeDialogComponent],
            providers: [
                { provide: PrivacyApiService, useValue: api },
                { provide: SessionService, useValue: session },
            ],
        });
        fixture = TestBed.createComponent(EmailChangeDialogComponent);
        component = fixture.componentInstance;
        root = fixture.nativeElement as HTMLElement;
        fixture.detectChanges();
    });

    function fillStepOne(email = 'new@example.com', password = 'pw'): void {
        component.newEmail.setValue(email);
        component.password.setValue(password);
        fixture.detectChanges();
    }

    it('starts on step 1 and keeps Send code disabled until both fields are valid', () => {
        expect(root.textContent).toContain('step 1 of 2');
        const submit = root.querySelector<HTMLButtonElement>('button[type="submit"]')!;
        expect(submit.disabled).toBeTrue();

        fillStepOne();
        expect(submit.disabled).toBeFalse();
    });

    it('sends the new address with the password and moves to the code step', async () => {
        fillStepOne();
        await component.sendCode();
        fixture.detectChanges();

        expect(api.requestEmailChange).toHaveBeenCalledWith('new@example.com', 'pw');
        expect(root.textContent).toContain('step 2 of 2');
        expect(root.textContent).toContain('new@example.com');
        expect(root.querySelectorAll('.box').length).toBe(6);
    });

    it('refuses to "change" to the address already in use, without a request', async () => {
        fillStepOne('OLD@example.com');
        await component.sendCode();

        expect(api.requestEmailChange).not.toHaveBeenCalled();
        expect(component.error()).toContain('already your email');
    });

    it('maps server refusals to wording that does not blame the wrong thing', async () => {
        fillStepOne();
        api.requestEmailChange.and.returnValue(throwError(() => new HttpErrorResponse({ status: 401 })));
        await component.sendCode();
        expect(component.error()).toContain('not your current password');

        api.requestEmailChange.and.returnValue(
            throwError(() => new HttpErrorResponse({ status: 409, error: { error_code: 'EMAIL_TAKEN' } }))
        );
        await component.sendCode();
        expect(component.error()).toContain('already in use');

        api.requestEmailChange.and.returnValue(throwError(() => new HttpErrorResponse({ status: 429 })));
        await component.sendCode();
        expect(component.error()).toContain('Too many attempts');
        expect(component.step()).toBe(1);
    });

    it('shows the typed digits in the boxes and enables Confirm only for a full code', async () => {
        fillStepOne();
        await component.sendCode();
        fixture.detectChanges();

        component.code.setValue('48a2');
        fixture.detectChanges();
        expect(component.code.value).toBe('482');
        expect([...root.querySelectorAll('.box')].map((b) => b.textContent!.trim()).join('')).toBe('482');
        expect(root.querySelector<HTMLButtonElement>('button[type="submit"]')!.disabled).toBeTrue();

        component.code.setValue('482913');
        fixture.detectChanges();
        expect(root.querySelector<HTMLButtonElement>('button[type="submit"]')!.disabled).toBeFalse();
    });

    it('confirms the code, refreshes the profile and closes', async () => {
        const closed = jasmine.createSpy('closed');
        component.closed.subscribe(closed);
        fillStepOne();
        await component.sendCode();
        component.code.setValue('482913');
        await component.confirm();

        expect(api.confirmEmailChange).toHaveBeenCalledWith('482913');
        expect(session.refreshUser).toHaveBeenCalled();
        expect(closed).toHaveBeenCalled();
    });

    it('says a wrong code is wrong and stays open', async () => {
        const closed = jasmine.createSpy('closed');
        component.closed.subscribe(closed);
        fillStepOne();
        await component.sendCode();
        component.code.setValue('000000');
        api.confirmEmailChange.and.returnValue(
            throwError(() => new HttpErrorResponse({ status: 400, error: { error_code: 'INVALID_OTP' } }))
        );
        await component.confirm();

        expect(component.error()).toContain('wrong or has expired');
        expect(closed).not.toHaveBeenCalled();
        expect(session.refreshUser).not.toHaveBeenCalled();
    });

    it('goes back to step 1 with what was typed', async () => {
        fillStepOne();
        await component.sendCode();
        component.back();
        fixture.detectChanges();

        expect(component.step()).toBe(1);
        expect(component.newEmail.value).toBe('new@example.com');
    });

    it('holds Send again for the cooldown, counting down, then allows it', fakeAsync(() => {
        fillStepOne();
        void component.sendCode();
        tick();
        fixture.detectChanges();
        expect(component.cooldown()).toBe(RESEND_SECONDS);
        expect(component.resendLabel()).toBe('Send again (1:00)');

        void component.resend();
        tick();
        expect(api.requestEmailChange).toHaveBeenCalledTimes(1);

        tick(RESEND_SECONDS * 1000);
        expect(component.cooldown()).toBe(0);
        expect(component.resendLabel()).toBe('Send again');
        void component.resend();
        tick();
        expect(api.requestEmailChange).toHaveBeenCalledTimes(2);
        component.close();
        fixture.destroy();
    }));
});
