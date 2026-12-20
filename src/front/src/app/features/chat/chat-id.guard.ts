import { inject } from '@angular/core';
import { CanActivateFn, Router } from '@angular/router';

import { ToastService } from '../../core/services/toast.service';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Chat ids are UUIDs. Anything else in `:chatId` can never name a chat, so it goes to the chat list
 * with a notice instead of a conversation pane that waits for nothing.
 */
export const chatIdGuard: CanActivateFn = (route) => {
    if (UUID.test(String(route.params['chatId'] ?? ''))) {
        return true;
    }
    inject(ToastService).error('That chat link is not valid.');
    return inject(Router).parseUrl('/chats');
};
