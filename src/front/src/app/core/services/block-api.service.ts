import { HttpClient } from '@angular/common/http';
import { inject, Injectable } from '@angular/core';
import { map, Observable } from 'rxjs';

import { SuccessResponse } from '../models/api.model';
import { ConfigService } from './config.service';

/** The public projection `GET /users/blocked` returns for each blocked person. */
export interface BlockedUser {
    id: string;
    full_name: string;
    username: string;
    avatar_url: string | null;
}

/** `POST /users/block`, `DELETE /users/block/{id}` (both idempotent) and `GET /users/blocked`. */
@Injectable({ providedIn: 'root' })
export class BlockApiService {
    private readonly http = inject(HttpClient);
    private readonly configService = inject(ConfigService);

    private get url(): string {
        return this.configService.apiUrl + 'users/';
    }

    list(): Observable<BlockedUser[]> {
        return this.http.get<SuccessResponse<BlockedUser[]>>(`${this.url}blocked`).pipe(map((r) => r.data));
    }

    block(userId: string): Observable<unknown> {
        return this.http.post<SuccessResponse<unknown>>(`${this.url}block`, { user_id: userId }).pipe(map((r) => r.data));
    }

    unblock(userId: string): Observable<unknown> {
        return this.http.delete<SuccessResponse<unknown>>(`${this.url}block/${userId}`).pipe(map((r) => r.data));
    }
}
