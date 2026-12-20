import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';

import { BlockApiService } from './block-api.service';
import { ConfigService } from './config.service';
import { PrivacyApiService } from './privacy-api.service';
import { ProfileApiService } from './profile-api.service';

/** The shapes of the GDPR HTTP contract, as the plan states them. */
describe('GDPR API contract', () => {
    let http: HttpTestingController;
    const api = '/api/';

    beforeEach(() => {
        TestBed.configureTestingModule({
            providers: [
                provideHttpClient(),
                provideHttpClientTesting(),
                { provide: ConfigService, useValue: { apiUrl: api } },
            ],
        });
        http = TestBed.inject(HttpTestingController);
    });

    afterEach(() => http.verify());

    const envelope = (data: unknown) => ({ status: 'success', data });

    it('GET and PATCH /profile/privacy', () => {
        const privacy = TestBed.inject(PrivacyApiService);
        let got: unknown;
        privacy.getPrivacy().subscribe((value) => (got = value));
        http.expectOne({ method: 'GET', url: `${api}profile/privacy` }).flush(envelope({ show_online: true }));
        expect(got).toEqual({ show_online: true } as never);

        privacy.patchPrivacy({ find_by_phone: true }).subscribe();
        const patch = http.expectOne({ method: 'PATCH', url: `${api}profile/privacy` });
        expect(patch.request.body).toEqual({ find_by_phone: true });
        patch.flush(envelope({}));
    });

    it('email change is two steps: request with the password, then confirm with the code', () => {
        const privacy = TestBed.inject(PrivacyApiService);
        privacy.requestEmailChange('new@example.com', 'pw').subscribe();
        const request = http.expectOne({ method: 'POST', url: `${api}profile/email/change-request` });
        expect(request.request.body).toEqual({ new_email: 'new@example.com', password: 'pw' });
        request.flush(envelope(null));

        privacy.confirmEmailChange('123456').subscribe();
        const confirm = http.expectOne({ method: 'POST', url: `${api}profile/email/change-confirm` });
        expect(confirm.request.body).toEqual({ code: '123456' });
        confirm.flush(envelope(null));
    });

    it('PUT /profile/phone sets a number, or null removes it, always with the password', () => {
        const privacy = TestBed.inject(PrivacyApiService);
        privacy.setPhone('+380501234567', 'pw').subscribe();
        const set = http.expectOne({ method: 'PUT', url: `${api}profile/phone` });
        expect(set.request.body).toEqual({ phone_number: '+380501234567', password: 'pw' });
        set.flush(envelope(null));

        privacy.setPhone(null, 'pw').subscribe();
        const remove = http.expectOne({ method: 'PUT', url: `${api}profile/phone` });
        expect(remove.request.body).toEqual({ phone_number: null, password: 'pw' });
        remove.flush(envelope(null));
    });

    it('POST /profile/terms and POST /profile/export', () => {
        const privacy = TestBed.inject(PrivacyApiService);
        TestBed.inject(ProfileApiService).acceptTerms('1.0').subscribe();
        const terms = http.expectOne({ method: 'POST', url: `${api}profile/terms` });
        expect(terms.request.body).toEqual({ version: '1.0' });
        terms.flush(envelope(null));

        privacy.requestExport('pw').subscribe();
        const exported = http.expectOne({ method: 'POST', url: `${api}profile/export` });
        expect(exported.request.body).toEqual({ password: 'pw' });
        exported.flush(envelope({ format_version: 1 }));
    });

    it('blocking: POST /users/block, DELETE /users/block/{id}, GET /users/blocked', () => {
        const blocks = TestBed.inject(BlockApiService);
        blocks.block('u1').subscribe();
        const block = http.expectOne({ method: 'POST', url: `${api}users/block` });
        expect(block.request.body).toEqual({ user_id: 'u1' });
        block.flush(envelope(null));

        blocks.unblock('u1').subscribe();
        http.expectOne({ method: 'DELETE', url: `${api}users/block/u1` }).flush(envelope(null));

        blocks.list().subscribe();
        http.expectOne({ method: 'GET', url: `${api}users/blocked` }).flush(envelope([]));
    });

    it('DELETE /profile carries the password and the message choice in the body', () => {
        const profile = TestBed.inject(ProfileApiService);
        profile.deleteAccount('pw', true).subscribe();
        const request = http.expectOne({ method: 'DELETE', url: `${api}profile` });
        expect(request.request.body).toEqual({ password: 'pw', delete_messages: true });
        request.flush(envelope(null));

        profile.deleteAccount('pw').subscribe();
        const keep = http.expectOne({ method: 'DELETE', url: `${api}profile` });
        expect(keep.request.body).toEqual({ password: 'pw', delete_messages: false });
        keep.flush(envelope(null));
    });
});
