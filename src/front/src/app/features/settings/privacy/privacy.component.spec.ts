import { signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { of, throwError } from 'rxjs';

import { LEGAL_VERSION } from '../../../core/legal/legal-version';
import { MAPS_AUTO_KEY } from '../../../core/maps/map-preference.service';
import { UserProfile } from '../../../core/models/chat.model';
import { BlockApiService } from '../../../core/services/block-api.service';
import { BrowserDataService } from '../../../core/services/browser-data.service';
import { DataExportService } from '../../../core/services/data-export.service';
import { PrivacyApiService, PrivacySettings } from '../../../core/services/privacy-api.service';
import { SessionService } from '../../../core/services/session.service';
import { ConfirmService } from '../../../shared/ui/confirm-dialog/confirm.service';
import { maskEmail, PrivacyComponent } from './privacy.component';

const USER: UserProfile = {
    id: 'me',
    full_name: 'Iryna Koval',
    username: 'iryna_k',
    email: 'iryna@gmail.com',
    phone_number: null,
    public_key: '',
    bio: null,
    avatar_url: null,
    is_active: true,
    terms_version: LEGAL_VERSION,
    terms_accepted_at: '2026-11-02T10:00:00Z',
};

const DEFAULTS: PrivacySettings = {
    show_online: true,
    show_typing: true,
    send_read_receipts: true,
    find_by_phone: false,
};

describe('maskEmail', () => {
    it('keeps the first and last character of the name and the whole domain', () => {
        expect(maskEmail('natalia9@gmail.com')).toBe('n***9@gmail.com');
        expect(maskEmail('ab@x.org')).toBe('a***@x.org');
        expect(maskEmail('nonsense')).toBe('nonsense');
    });
});

describe('PrivacyComponent (Privacy & data tab)', () => {
    let fixture: ComponentFixture<PrivacyComponent>;
    let component: PrivacyComponent;
    let root: HTMLElement;
    let user: ReturnType<typeof signal<UserProfile | null>>;
    let privacyApi: jasmine.SpyObj<PrivacyApiService>;
    let blockApi: jasmine.SpyObj<BlockApiService>;
    let session: jasmine.SpyObj<SessionService>;
    let browserData: jasmine.SpyObj<BrowserDataService>;
    let confirm: jasmine.SpyObj<ConfirmService>;

    async function create(profile: UserProfile = USER): Promise<void> {
        user.set(profile);
        fixture = TestBed.createComponent(PrivacyComponent);
        component = fixture.componentInstance;
        root = fixture.nativeElement as HTMLElement;
        fixture.detectChanges();
        await fixture.whenStable();
        fixture.detectChanges();
    }

    const text = () => root.textContent!.replace(/\s+/g, ' ');
    const rowFor = (title: string) =>
        [...root.querySelectorAll<HTMLElement>('.row')].find((row) => row.textContent!.includes(title))!;
    const buttonIn = (row: HTMLElement, label: string) =>
        [...row.querySelectorAll<HTMLElement>('button, a')].find((b) => b.textContent!.trim() === label)!;

    beforeEach(() => {
        localStorage.removeItem(MAPS_AUTO_KEY);
        user = signal<UserProfile | null>(USER);
        privacyApi = jasmine.createSpyObj<PrivacyApiService>('PrivacyApiService', ['getPrivacy', 'patchPrivacy']);
        privacyApi.getPrivacy.and.returnValue(of({ ...DEFAULTS }));
        privacyApi.patchPrivacy.and.callFake((patch) => of({ ...DEFAULTS, ...patch }));
        blockApi = jasmine.createSpyObj<BlockApiService>('BlockApiService', ['list', 'block', 'unblock']);
        blockApi.list.and.returnValue(
            of([
                { id: 'u1', full_name: 'Ostap Melnyk', username: 'ostap_m', avatar_url: null },
                { id: 'u2', full_name: 'Daryna K.', username: 'daryna', avatar_url: null },
            ])
        );
        blockApi.unblock.and.returnValue(of(null));
        session = jasmine.createSpyObj<SessionService>('SessionService', ['acceptTerms'], { user });
        session.acceptTerms.and.resolveTo();
        browserData = jasmine.createSpyObj<BrowserDataService>('BrowserDataService', ['forgetAndReload', 'reloadTo']);
        confirm = jasmine.createSpyObj<ConfirmService>('ConfirmService', ['ask']);
        confirm.ask.and.resolveTo(true);

        TestBed.configureTestingModule({
            imports: [PrivacyComponent],
            providers: [
                provideRouter([]),
                { provide: PrivacyApiService, useValue: privacyApi },
                { provide: BlockApiService, useValue: blockApi },
                { provide: SessionService, useValue: session },
                { provide: BrowserDataService, useValue: browserData },
                { provide: ConfirmService, useValue: confirm },
                { provide: DataExportService, useValue: jasmine.createSpyObj('DataExportService', ['run', 'save']) },
            ],
        });
    });

    afterEach(() => localStorage.removeItem(MAPS_AUTO_KEY));

    it('lays out the design: eight sections in order, and nothing with no backend', async () => {
        await create();
        const headings = [...root.querySelectorAll('h3.section')].map((h) => h.textContent!.trim());
        expect(headings).toEqual([
            'Your data',
            'What others can see',
            'Who can find you',
            'Contact details',
            'Maps',
            'Blocked',
            'This browser',
            'Danger zone',
        ]);
        expect(text()).not.toContain('Mute');
        expect(text()).not.toContain('Reactions');
    });

    it('shows the privacy notice version and the date it was accepted', async () => {
        await create();
        expect(rowFor('Privacy notice').textContent).toContain(`Version ${LEGAL_VERSION}, 20 Dec 2026.`);
        expect(rowFor('Privacy notice').textContent).toContain('You accepted it on 2 Nov 2026.');
        expect(root.querySelector('.panel .row-btn.is-primary')).toBeNull();
    });

    describe('switches', () => {
        it('reflect the saved values and are real switches', async () => {
            await create();
            const switches = root.querySelectorAll<HTMLButtonElement>('button[role="switch"]');
            expect(switches.length).toBe(5);
            const state = [...switches].map((s) => s.getAttribute('aria-checked'));
            expect(state).toEqual(['true', 'true', 'true', 'false', 'false']);
        });

        it('save a change at once through PATCH /profile/privacy', async () => {
            await create();
            const online = rowFor('Show when I am online').querySelector<HTMLButtonElement>('[role="switch"]')!;
            online.click();
            await fixture.whenStable();
            fixture.detectChanges();

            expect(privacyApi.patchPrivacy).toHaveBeenCalledWith({ show_online: false });
            expect(online.getAttribute('aria-checked')).toBe('false');
        });

        it('put the switch back and say so when the server refuses', async () => {
            await create();
            privacyApi.patchPrivacy.and.returnValue(throwError(() => new Error('nope')));
            const phone = rowFor('Find me by phone number').querySelector<HTMLButtonElement>('[role="switch"]')!;
            phone.click();
            await fixture.whenStable();
            fixture.detectChanges();

            expect(phone.getAttribute('aria-checked')).toBe('false');
            expect(root.querySelector('[role="alert"]')!.textContent).toContain('put back');
        });
    });

    describe('contact details', () => {
        it('shows a masked email as verified and offers Add for a missing phone', async () => {
            await create();
            expect(rowFor('Email').textContent).toContain('i***a@gmail.com · verified');
            expect(rowFor('Phone').textContent).toContain('Optional. Not set.');
            expect(buttonIn(rowFor('Phone'), 'Add')).toBeTruthy();
        });

        it('offers Change for an existing phone, and opens the matching dialogs', async () => {
            await create({ ...USER, phone_number: '+380501234567' });
            expect(rowFor('Phone').textContent).toContain('+380501234567');
            buttonIn(rowFor('Phone'), 'Change').click();
            fixture.detectChanges();
            expect(root.querySelector('app-phone-dialog')).toBeTruthy();

            component.closeDialog();
            fixture.detectChanges();
            buttonIn(rowFor('Email'), 'Change').click();
            fixture.detectChanges();
            expect(root.querySelector('app-email-change-dialog')).toBeTruthy();
        });
    });

    describe('maps', () => {
        it('is off by default and stored on this device when turned on', async () => {
            await create();
            const maps = rowFor('Load maps automatically').querySelector<HTMLButtonElement>('[role="switch"]')!;
            expect(maps.getAttribute('aria-checked')).toBe('false');

            maps.click();
            fixture.detectChanges();
            expect(maps.getAttribute('aria-checked')).toBe('true');
            expect(localStorage.getItem(MAPS_AUTO_KEY)).toBe('1');

            maps.click();
            expect(localStorage.getItem(MAPS_AUTO_KEY)).toBeNull();
        });
    });

    describe('blocked', () => {
        it('lists the people the server returns and unblocks one', async () => {
            await create();
            expect(text()).toContain('Ostap Melnyk');
            expect(text()).toContain('@daryna');

            buttonIn(rowFor('Ostap Melnyk'), 'Unblock').click();
            await fixture.whenStable();
            fixture.detectChanges();

            expect(blockApi.unblock).toHaveBeenCalledWith('u1');
            expect(text()).not.toContain('Ostap Melnyk');
            expect(text()).toContain('Daryna K.');
        });

        it('says so when no one is blocked', async () => {
            blockApi.list.and.returnValue(of([]));
            await create();
            expect(text()).toContain('No one is blocked');
        });
    });

    describe('this browser', () => {
        it('asks first, then forgets and reloads', async () => {
            await create();
            buttonIn(rowFor('Forget this browser'), 'Forget').click();
            await fixture.whenStable();

            expect(confirm.ask).toHaveBeenCalled();
            expect(browserData.forgetAndReload).toHaveBeenCalled();
        });

        it('does nothing when the user declines', async () => {
            confirm.ask.and.resolveTo(false);
            await create();
            buttonIn(rowFor('Forget this browser'), 'Forget').click();
            await fixture.whenStable();

            expect(browserData.forgetAndReload).not.toHaveBeenCalled();
        });
    });

    describe('dialogs', () => {
        it('opens the download dialog and the delete dialog, and the danger button looks the same as the dialog one', async () => {
            await create();
            buttonIn(rowFor('Download my data'), 'Download').click();
            fixture.detectChanges();
            expect(root.querySelector('app-data-export-dialog')).toBeTruthy();

            component.closeDialog();
            fixture.detectChanges();
            const row = buttonIn(rowFor('Delete account'), 'Delete');
            expect(row.classList).toContain('is-danger');
            row.click();
            fixture.detectChanges();
            expect(root.querySelector('app-delete-account-dialog')).toBeTruthy();

            const rowStyle = getComputedStyle(row);
            const dialogStyle = getComputedStyle(root.querySelector('app-delete-account-dialog .btn.is-danger')!);
            expect(dialogStyle.color).toBe(rowStyle.color);
            expect(dialogStyle.borderTopColor).toBe(rowStyle.borderTopColor);
            expect(dialogStyle.backgroundColor).toBe(rowStyle.backgroundColor);
            expect(parseFloat(dialogStyle.height)).toBeGreaterThan(parseFloat(rowStyle.height));
        });

        it('swaps to the archive when the delete dialog asks for a copy first', async () => {
            await create();
            buttonIn(rowFor('Delete account'), 'Delete').click();
            fixture.detectChanges();
            root.querySelector<HTMLButtonElement>('app-delete-account-dialog .copy .link')!.click();
            fixture.detectChanges();

            expect(root.querySelector('app-delete-account-dialog')).toBeNull();
            expect(root.querySelector('app-data-export-dialog')).toBeTruthy();
        });
    });

    describe('terms prompt for an existing account', () => {
        const old: UserProfile = { ...USER, terms_version: null, terms_accepted_at: null };

        it('is not shown to an account that accepted the current version', async () => {
            await create();
            expect(text()).not.toContain('Review the Privacy Notice and Terms of Use');
        });

        it('is shown without an acceptance, says it is not accepted, and accepts through the session', async () => {
            await create(old);
            expect(text()).toContain('Review the Privacy Notice and Terms of Use');
            expect(rowFor('Privacy notice').textContent).toContain('You have not accepted it yet.');

            buttonIn(rowFor('Review the Privacy Notice'), 'Accept').click();
            await fixture.whenStable();
            expect(session.acceptTerms).toHaveBeenCalled();
        });

        it('can be dismissed', async () => {
            await create(old);
            buttonIn(rowFor('Review the Privacy Notice'), 'Not now').click();
            fixture.detectChanges();

            expect(text()).not.toContain('Review the Privacy Notice and Terms of Use');
            expect(session.acceptTerms).not.toHaveBeenCalled();
        });

        it('says so when recording the acceptance fails and keeps the prompt', async () => {
            session.acceptTerms.and.rejectWith(new Error('x'));
            await create(old);
            buttonIn(rowFor('Review the Privacy Notice'), 'Accept').click();
            await fixture.whenStable();
            fixture.detectChanges();

            expect(text()).toContain('Could not record that');
            expect(text()).toContain('Review the Privacy Notice and Terms of Use');
        });
    });
});
