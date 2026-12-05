import { HttpClient, provideHttpClient, withInterceptors } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { Router } from '@angular/router';
import { throwError } from 'rxjs';

import { AuthApiService } from '../services/auth-api.service';
import { KeyStoreService } from '../services/key-store.service';
import { MessageService } from '../services/message.service';
import { SessionService } from '../services/session.service';
import { WebSocketService } from '../services/websocket.service';
import { refreshInterceptor } from './refresh.interceptor';

describe('refreshInterceptor', () => {
    let http: HttpClient;
    let backend: HttpTestingController;
    let keyStore: jasmine.SpyObj<KeyStoreService>;
    let messages: jasmine.SpyObj<MessageService>;
    let ws: jasmine.SpyObj<WebSocketService>;
    let authApi: jasmine.SpyObj<AuthApiService>;

    beforeEach(() => {
        keyStore = jasmine.createSpyObj<KeyStoreService>('KeyStoreService', ['lock']);
        keyStore.lock.and.resolveTo();
        messages = jasmine.createSpyObj<MessageService>('MessageService', ['forgetOpened']);
        ws = jasmine.createSpyObj<WebSocketService>('WebSocketService', ['forgetCursor']);
        authApi = jasmine.createSpyObj<AuthApiService>('AuthApiService', ['refresh']);
        authApi.refresh.and.returnValue(throwError(() => new Error('refresh refused')));

        TestBed.configureTestingModule({
            providers: [
                provideHttpClient(withInterceptors([refreshInterceptor])),
                provideHttpClientTesting(),
                { provide: AuthApiService, useValue: authApi },
                { provide: KeyStoreService, useValue: keyStore },
                { provide: MessageService, useValue: messages },
                { provide: WebSocketService, useValue: ws },
                { provide: SessionService, useValue: { isRestored: () => false } },
                { provide: Router, useValue: jasmine.createSpyObj<Router>('Router', ['navigate']) },
            ],
        });
        http = TestBed.inject(HttpClient);
        backend = TestBed.inject(HttpTestingController);
    });

    it('drops keys, retained plaintext and the socket cursor when the refresh is refused', async () => {
        const result = new Promise((resolve) => http.get('/api/chats').subscribe({ error: resolve }));
        backend.expectOne('/api/chats').flush({}, { status: 401, statusText: 'Unauthorized' });
        await result;

        expect(keyStore.lock).toHaveBeenCalledTimes(1);
        expect(messages.forgetOpened).toHaveBeenCalledTimes(1);
        expect(ws.forgetCursor).toHaveBeenCalledTimes(1);
    });
});
