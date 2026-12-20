import { HttpErrorResponse } from '@angular/common/http';
import { signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';

import { WrongPasswordError } from '../../../core/services/crypto-errors';
import { SessionService } from '../../../core/services/session.service';
import { SettingsService } from '../settings.service';
import { ChangePasswordComponent } from './change-password.component';

describe('ChangePasswordComponent (Security tab)', () => {
    let fixture: ComponentFixture<ChangePasswordComponent>;
    let component: ChangePasswordComponent;
    let root: HTMLElement;
    let session: jasmine.SpyObj<SessionService>;

    beforeEach(() => {
        session = jasmine.createSpyObj<SessionService>('SessionService', ['changePassword']);
        (session as unknown as { user: unknown }).user = signal({ username: 'ada' });
        session.changePassword.and.resolveTo();
        TestBed.configureTestingModule({
            imports: [ChangePasswordComponent],
            providers: [{ provide: SessionService, useValue: session }],
        });
        fixture = TestBed.createComponent(ChangePasswordComponent);
        component = fixture.componentInstance;
        root = fixture.nativeElement as HTMLElement;
        fixture.detectChanges();
    });

    function fill(oldPassword: string, newPassword: string, confirm: string): void {
        component.form.setValue({ oldPassword, newPassword, confirm });
    }

    /** What a keystroke does: the DOM value changes and an InputEvent with an inputType is dispatched. */
    function typeInto(id: string, value: string): void {
        const input = root.querySelector<HTMLInputElement>('#' + id)!;
        input.value = value;
        input.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: value }));
    }

    /** What a password manager does: it sets the value and fires a bare `input` Event. */
    function autofill(id: string, value: string): void {
        const input = root.querySelector<HTMLInputElement>('#' + id)!;
        input.value = value;
        input.dispatchEvent(new Event('input', { bubbles: true }));
    }

    it('has no page header of its own any more', () => {
        expect(root.querySelector('header')).toBeNull();
        expect(root.querySelector('.back')).toBeNull();
    });

    it('leaves a gap between the notice and the form without a one-off rule', () => {
        const notice = root.querySelector<HTMLElement>('.notice')!;
        const form = root.querySelector<HTMLElement>('form')!;
        const gap = form.getBoundingClientRect().top - notice.getBoundingClientRect().bottom;
        expect(gap).toBeGreaterThan(0);
    });

    it('does not submit a mismatched or too-short password', async () => {
        fill('old-password-123', 'short', 'short');
        await component.submit();
        fill('old-password-123', 'a-long-new-password', 'a-different-one');
        await component.submit();

        expect(session.changePassword).not.toHaveBeenCalled();
    });

    it('changes the password, shows the result, and returns to a blank form on Done', async () => {
        fill('old-password-123', 'a-long-new-password', 'a-long-new-password');
        await component.submit();
        fixture.detectChanges();

        expect(session.changePassword).toHaveBeenCalledWith('old-password-123', 'a-long-new-password');
        expect(root.textContent).toContain('Password changed');

        (root.querySelector('.submit') as HTMLButtonElement).click();
        fixture.detectChanges();
        expect(component.phase()).toBe('input');
        expect(component.form.getRawValue().newPassword).toBe('');
    });

    it('says so when the current password is wrong', async () => {
        session.changePassword.and.rejectWith(
            new HttpErrorResponse({ status: 401, error: { error_code: 'INVALID_PASSWORD' } })
        );
        fill('wrong-password-1', 'a-long-new-password', 'a-long-new-password');
        await component.submit();
        fixture.detectChanges();

        expect(root.querySelector('.hint.is-error')?.textContent).toContain('not your current password');
        expect(component.phase()).toBe('input');
    });

    it('does not blame the password for an expired session (401 with another code)', async () => {
        session.changePassword.and.rejectWith(
            new HttpErrorResponse({ status: 401, error: { error_code: 'SESSION_EXPIRED' } })
        );
        fill('wrong-password-1', 'a-long-new-password', 'a-long-new-password');
        await component.submit();
        fixture.detectChanges();

        expect(root.textContent).not.toContain('not your current password');
        expect(root.textContent).toContain('Could not change the password');
    });

    it('counts typed passwords as unsaved changes for the settings dialog, until submitted', async () => {
        const settings = TestBed.inject(SettingsService);
        expect(settings.hasUnsavedChanges()).toBeFalse();

        typeInto('newPassword', 'x');
        expect(settings.hasUnsavedChanges()).toBeTrue();

        fill('old-password-123', 'a-long-new-password', 'a-long-new-password');
        await component.submit();
        component.reset();
        expect(settings.hasUnsavedChanges()).toBeFalse();
    });

    it('shows a locally detected wrong current password inline on that field, not as the generic failure', async () => {
        session.changePassword.and.rejectWith(new WrongPasswordError());
        fill('wrong-password-1', 'a-long-new-password', 'a-long-new-password');
        await component.submit();
        fixture.detectChanges();

        const hint = root.querySelector('#oldPassword')!.closest('.field')!.querySelector('.hint.is-error');
        expect(hint?.textContent).toContain('That is not your current password.');
        expect(root.textContent).not.toContain('Could not change the password');
        expect(component.phase()).toBe('input');
    });

    it('does not ask to discard when only the browser autofilled the current password', () => {
        const settings = TestBed.inject(SettingsService);
        autofill('oldPassword', 'saved-password-123');
        expect(component.form.controls.oldPassword.value).toBe('saved-password-123');
        expect(component.form.dirty).toBeTrue();
        expect(settings.hasUnsavedChanges()).toBeFalse();
    });

    it('still asks once the user types, even after an autofill', () => {
        const settings = TestBed.inject(SettingsService);
        autofill('oldPassword', 'saved-password-123');
        typeInto('newPassword', 'a-long-new-password');
        expect(settings.hasUnsavedChanges()).toBeTrue();
    });

    it('names the account to the password manager with a hidden, read-only username', () => {
        const user = root.querySelector<HTMLInputElement>('input[autocomplete="username"]')!;
        expect(user.value).toBe('ada');
        expect(user.readOnly).toBeTrue();
    });

    it('is pristine after a successful change, so closing Settings does not ask to discard', async () => {
        const settings = TestBed.inject(SettingsService);
        fill('old-password-123', 'a-long-new-password', 'a-long-new-password');
        component.form.markAsDirty();
        await component.submit();

        expect(component.phase()).toBe('done');
        expect(component.form.dirty).toBeFalse();
        expect(component.form.getRawValue().oldPassword).toBe('');
        expect(settings.hasUnsavedChanges()).toBeFalse();
    });
});
