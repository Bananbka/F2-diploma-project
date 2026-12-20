import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter, Router } from '@angular/router';

import { SessionService } from '../../../core/services/session.service';
import { RegisterComponent } from './register.component';

describe('RegisterComponent (age and consent)', () => {
    let fixture: ComponentFixture<RegisterComponent>;
    let component: RegisterComponent;
    let root: HTMLElement;
    let session: jasmine.SpyObj<SessionService>;
    let navigate: jasmine.Spy;

    const submitButton = () => root.querySelector<HTMLButtonElement>('button.submit')!;
    const boxes = () => root.querySelectorAll<HTMLInputElement>('.consent input[type="checkbox"]');

    function fillRequired(): void {
        component.form.patchValue({
            fullName: 'Iryna Koval',
            username: 'iryna_k',
            email: 'iryna@example.com',
            password: 'correct horse battery',
        });
        fixture.detectChanges();
    }

    beforeEach(() => {
        session = jasmine.createSpyObj<SessionService>('SessionService', ['register']);
        session.register.and.resolveTo();
        TestBed.configureTestingModule({
            imports: [RegisterComponent],
            providers: [provideRouter([]), { provide: SessionService, useValue: session }],
        });
        navigate = spyOn(TestBed.inject(Router), 'navigate').and.resolveTo(true);
        fixture = TestBed.createComponent(RegisterComponent);
        component = fixture.componentInstance;
        root = fixture.nativeElement as HTMLElement;
        fixture.detectChanges();
    });

    it('shows two unticked boxes, and blocks creating the account with a visible reason', () => {
        expect(boxes().length).toBe(2);
        expect([...boxes()].every((box) => !box.checked)).toBeTrue();
        expect(root.textContent).toContain('I am 16 or older.');
        expect(root.textContent).toContain('Tick both boxes to continue.');

        fillRequired();
        expect(submitButton().disabled).toBeTrue();
    });

    it('stays blocked with only one box ticked', () => {
        fillRequired();
        boxes()[0].click();
        fixture.detectChanges();

        expect(submitButton().disabled).toBeTrue();
        expect(root.textContent).toContain('Tick both boxes to continue.');
    });

    it('enables the button and drops the hint once both are ticked', () => {
        fillRequired();
        boxes()[0].click();
        boxes()[1].click();
        fixture.detectChanges();

        expect(submitButton().disabled).toBeFalse();
        expect(root.textContent).not.toContain('Tick both boxes to continue.');
    });

    it('links the Privacy Notice and the Terms of Use, opening them in a new tab so the form is kept', () => {
        const links = [...root.querySelectorAll<HTMLAnchorElement>('a')].filter((a) =>
            /^\/(privacy|terms)$/.test(a.getAttribute('href') ?? '')
        );
        expect(links.length).toBeGreaterThanOrEqual(5);
        for (const link of links) {
            expect(link.target).toBe('_blank');
        }
        expect(links.map((l) => l.getAttribute('href'))).toContain('/privacy');
        expect(links.map((l) => l.getAttribute('href'))).toContain('/terms');
    });

    it('does not require a phone number, but still checks its shape when one is typed', () => {
        fillRequired();
        expect(component.form.controls.phoneNumber.valid).toBeTrue();
        expect(root.querySelector('label[for="phone"]')!.textContent).toContain('optional');

        component.form.controls.phoneNumber.setValue('0501234567');
        expect(component.form.controls.phoneNumber.valid).toBeFalse();
        component.form.controls.phoneNumber.setValue('+380501234567');
        expect(component.form.controls.phoneNumber.valid).toBeTrue();
    });

    it('creates the account with the consent and leaves for the verify page', async () => {
        fillRequired();
        boxes()[0].click();
        boxes()[1].click();
        fixture.detectChanges();

        await component.submit();

        expect(session.register).toHaveBeenCalledWith(
            jasmine.objectContaining({
                email: 'iryna@example.com',
                phoneNumber: '',
                confirmAge: true,
                acceptedTerms: true,
            })
        );
        expect(navigate).toHaveBeenCalledWith(['/verify'], { queryParams: { email: 'iryna@example.com' } });
    });

    it('does not submit without the consent, whatever else is filled in', async () => {
        fillRequired();
        await component.submit();

        expect(session.register).not.toHaveBeenCalled();
    });
});
