import { HttpErrorResponse } from '@angular/common/http';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { of, throwError } from 'rxjs';

import { PrivacyApiService } from '../../../../core/services/privacy-api.service';
import { SessionService } from '../../../../core/services/session.service';
import { PhoneDialogComponent } from './phone-dialog.component';

describe('PhoneDialogComponent', () => {
    let fixture: ComponentFixture<PhoneDialogComponent>;
    let component: PhoneDialogComponent;
    let root: HTMLElement;
    let api: jasmine.SpyObj<PrivacyApiService>;
    let session: jasmine.SpyObj<SessionService>;

    function create(current: string | null): void {
        fixture = TestBed.createComponent(PhoneDialogComponent);
        fixture.componentRef.setInput('current', current);
        component = fixture.componentInstance;
        root = fixture.nativeElement as HTMLElement;
        fixture.detectChanges();
    }

    beforeEach(() => {
        api = jasmine.createSpyObj<PrivacyApiService>('PrivacyApiService', ['setPhone']);
        api.setPhone.and.returnValue(of(null));
        session = jasmine.createSpyObj<SessionService>('SessionService', ['refreshUser']);
        session.refreshUser.and.resolveTo();
        TestBed.configureTestingModule({
            imports: [PhoneDialogComponent],
            providers: [
                { provide: PrivacyApiService, useValue: api },
                { provide: SessionService, useValue: session },
            ],
        });
    });

    it('adds a number: E.164 only, with the password', async () => {
        create(null);
        expect(root.textContent).toContain('Add phone number');
        expect(root.textContent).not.toContain('Remove number');

        component.phone.setValue('0501234567');
        component.password.setValue('pw');
        expect(component.phone.invalid).toBeTrue();

        component.phone.setValue('+380501234567');
        const closed = jasmine.createSpy('closed');
        component.closed.subscribe(closed);
        await component.save();

        expect(api.setPhone).toHaveBeenCalledWith('+380501234567', 'pw');
        expect(session.refreshUser).toHaveBeenCalled();
        expect(closed).toHaveBeenCalled();
    });

    it('changes a number and offers to remove it, sending null with the password', async () => {
        create('+380501234567');
        expect(root.textContent).toContain('Change phone number');
        expect(root.textContent).toContain('+380501234567');
        expect(root.textContent).toContain('Remove number');

        component.password.setValue('pw');
        await component.remove();

        expect(api.setPhone).toHaveBeenCalledWith(null, 'pw');
    });

    it('will not remove without a password', async () => {
        create('+380501234567');
        await component.remove();

        expect(api.setPhone).not.toHaveBeenCalled();
        expect(component.error()).toContain('password');
    });

    it('explains a number that is taken and a wrong password, and stays open', async () => {
        create(null);
        component.phone.setValue('+380501234567');
        component.password.setValue('pw');
        const closed = jasmine.createSpy('closed');
        component.closed.subscribe(closed);

        api.setPhone.and.returnValue(
            throwError(() => new HttpErrorResponse({ status: 409, error: { error_code: 'PHONE_TAKEN' } }))
        );
        await component.save();
        expect(component.error()).toContain('already in use');

        api.setPhone.and.returnValue(throwError(() => new HttpErrorResponse({ status: 401 })));
        await component.save();
        expect(component.error()).toContain('not your current password');
        expect(closed).not.toHaveBeenCalled();
        expect(session.refreshUser).not.toHaveBeenCalled();
    });
});
