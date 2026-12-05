import { Injectable, signal } from '@angular/core';

import { Folder } from '../../core/services/folder-api.service';

export interface FolderDialogRequest {
    /** The folder to edit, or null to create one. */
    folder: Folder | null;
    /** Where focus lands first. */
    focus: 'name' | 'chats';
    /** Chats a NEW folder starts with (ignored when editing). */
    preselected: readonly string[];
}

/**
 * Which folder dialog is open over the chat shell, if any.
 *
 * The dialog used to live inside the navigation rail, but the rail can be absent (only "All chats"
 * and no folders) while the chat row's "Add to folder > Create new folder" still has to open it. The
 * shell renders it from here, so the rail and the sidebar are equal openers.
 */
@Injectable({ providedIn: 'root' })
export class FolderDialogService {
    readonly request = signal<FolderDialogRequest | null>(null);

    open(options: { folder?: Folder | null; focus?: 'name' | 'chats'; preselected?: readonly string[] } = {}): void {
        this.request.set({
            folder: options.folder ?? null,
            focus: options.focus ?? 'name',
            preselected: options.preselected ?? [],
        });
    }

    close(): void {
        this.request.set(null);
    }
}
