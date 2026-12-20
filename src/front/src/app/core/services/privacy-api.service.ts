import { HttpClient } from '@angular/common/http';
import { inject, Injectable } from '@angular/core';
import { map, Observable } from 'rxjs';

import { SuccessResponse } from '../models/api.model';
import { ConfigService } from './config.service';

/** `GET /profile/privacy`: the four switches, defaults already filled in by the server. */
export interface PrivacySettings {
    show_online: boolean;
    show_typing: boolean;
    send_read_receipts: boolean;
    find_by_phone: boolean;
}

/** `PATCH /profile/privacy` takes any subset of the four booleans and rejects anything else. */
export type PrivacySettingsPatch = Partial<PrivacySettings>;

/**
 * `POST /profile/export`: the server's half of the data archive. Messages and attachments are
 * deliberately not in it; the client reads those itself and decrypts them locally.
 */
export interface ServerExportDocument {
    exported_at: string;
    format_version: number;
    account: Record<string, unknown>;
    privacy_settings: Record<string, unknown>;
    appearance: Record<string, unknown> | null;
    contacts: Record<string, unknown>[];
    folders: Record<string, unknown>[];
    blocked: Record<string, unknown>[];
    devices: Record<string, unknown>[];
    memberships: Record<string, unknown>[];
    sign_in_history: Record<string, unknown>[];
}

/**
 * The GDPR endpoints under `/profile`: privacy switches, contact details, terms acceptance and the
 * data export. Every one that changes something sensitive re-asks for the password in the body.
 */
@Injectable({ providedIn: 'root' })
export class PrivacyApiService {
    private readonly http = inject(HttpClient);
    private readonly configService = inject(ConfigService);

    private get url(): string {
        return this.configService.apiUrl + 'profile/';
    }

    getPrivacy(): Observable<PrivacySettings> {
        return this.http.get<SuccessResponse<PrivacySettings>>(`${this.url}privacy`).pipe(map((r) => r.data));
    }

    patchPrivacy(patch: PrivacySettingsPatch): Observable<PrivacySettings> {
        return this.http.patch<SuccessResponse<PrivacySettings>>(`${this.url}privacy`, patch).pipe(map((r) => r.data));
    }

    /** Sends a 6-digit code to `newEmail`. The current address keeps working until it is confirmed. */
    requestEmailChange(newEmail: string, password: string): Observable<unknown> {
        return this.http
            .post<SuccessResponse<unknown>>(`${this.url}email/change-request`, { new_email: newEmail, password })
            .pipe(map((r) => r.data));
    }

    confirmEmailChange(code: string): Observable<unknown> {
        return this.http
            .post<SuccessResponse<unknown>>(`${this.url}email/change-confirm`, { code })
            .pipe(map((r) => r.data));
    }

    /** Set (`E.164`) or remove (`null`) the phone number. */
    setPhone(phoneNumber: string | null, password: string): Observable<unknown> {
        return this.http
            .put<SuccessResponse<unknown>>(`${this.url}phone`, { phone_number: phoneNumber, password })
            .pipe(map((r) => r.data));
    }

    requestExport(password: string): Observable<ServerExportDocument> {
        return this.http
            .post<SuccessResponse<ServerExportDocument>>(`${this.url}export`, { password })
            .pipe(map((r) => r.data));
    }
}
