import { Type } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';

import { BrowserDataService } from '../../../core/services/browser-data.service';
import { DataExportService } from '../../../core/services/data-export.service';
import { PrivacyApiService } from '../../../core/services/privacy-api.service';
import { SessionService } from '../../../core/services/session.service';
import { DeleteAccountDialogComponent } from './delete-dialog/delete-account-dialog.component';
import { EmailChangeDialogComponent } from './email-dialog/email-change-dialog.component';
import { DataExportDialogComponent } from './export-dialog/data-export-dialog.component';
import { PhoneDialogComponent } from './phone-dialog/phone-dialog.component';

/**
 * Regression: these dialogs once used `(ngSubmit)` on a `<form>` with no `[formGroup]`, so Angular never
 * handled the submit and the browser did a native GET (a page reload). Their specs called the handler
 * methods directly, which bypassed the form entirely. These dispatch a real `submit` event instead.
 */
describe('Privacy dialogs: native form submission', () => {
    beforeEach(() => {
        TestBed.configureTestingModule({
            providers: [
                {
                    provide: SessionService,
                    useValue: jasmine.createSpyObj('SessionService', ['deleteAccount', 'refreshUser']),
                },
                { provide: BrowserDataService, useValue: jasmine.createSpyObj('BrowserDataService', ['reloadTo']) },
                { provide: DataExportService, useValue: jasmine.createSpyObj('DataExportService', ['run', 'save']) },
                {
                    provide: PrivacyApiService,
                    useValue: jasmine.createSpyObj('PrivacyApiService', [
                        'setPhone',
                        'requestEmailChange',
                        'confirmEmailChange',
                    ]),
                },
            ],
        });
    });

    function mount<T extends object>(
        type: Type<T>,
        handler: keyof T & string
    ): { fixture: ComponentFixture<T>; spy: jasmine.Spy } {
        const fixture = TestBed.createComponent(type);
        const spy = spyOn(fixture.componentInstance as never, handler as never).and.resolveTo(
            undefined as never
        ) as jasmine.Spy;
        fixture.detectChanges();
        return { fixture, spy };
    }

    function submitForm(form: HTMLFormElement): SubmitEvent {
        const event = new Event('submit', { bubbles: true, cancelable: true }) as SubmitEvent;
        form.dispatchEvent(event);
        return event;
    }

    const cases: [string, Type<object>, string][] = [
        ['delete account', DeleteAccountDialogComponent, 'confirm'],
        ['data export', DataExportDialogComponent, 'prepare'],
        ['email change step 1', EmailChangeDialogComponent, 'sendCode'],
        ['phone', PhoneDialogComponent, 'save'],
    ];

    for (const [name, type, handler] of cases) {
        it(`${name}: a real submit runs the handler and never reaches the browser's native submit`, () => {
            const { fixture, spy } = mount(type, handler as never);
            const forms = (fixture.nativeElement as HTMLElement).querySelectorAll('form');
            expect(forms.length).toBe(1);

            const event = submitForm(forms[0]);

            expect(spy).toHaveBeenCalledTimes(1);
            expect(event.defaultPrevented).toBeTrue();
        });
    }

    it('email change step 2: a real submit runs confirm and is prevented', () => {
        const { fixture, spy } = mount(EmailChangeDialogComponent, 'confirm');
        fixture.componentInstance.step.set(2);
        fixture.detectChanges();

        const forms = (fixture.nativeElement as HTMLElement).querySelectorAll('form');
        expect(forms.length).toBe(1);
        const event = submitForm(forms[0]);

        expect(spy).toHaveBeenCalledTimes(1);
        expect(event.defaultPrevented).toBeTrue();
    });

    it('clicking the submit button runs the confirm handler, and the password field belongs to the dialog form', () => {
        const { fixture, spy } = mount(DeleteAccountDialogComponent, 'confirm');
        const root = fixture.nativeElement as HTMLElement;
        const input = root.querySelector<HTMLInputElement>('#deletePassword')!;
        input.value = 'pw';
        input.dispatchEvent(new Event('input'));
        fixture.detectChanges();

        expect(input.form).toBe(root.querySelector('form'));

        // Implicit submission (Enter) fires a click on the form's default button, which then submits.
        root.querySelector<HTMLButtonElement>('button[type="submit"]')!.click();

        expect(spy).toHaveBeenCalledTimes(1);
    });
});
