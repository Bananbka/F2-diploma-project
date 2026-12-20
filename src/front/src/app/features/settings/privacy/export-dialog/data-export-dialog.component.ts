import { HttpErrorResponse } from '@angular/common/http';
import {
    afterNextRender,
    ChangeDetectionStrategy,
    Component,
    computed,
    DestroyRef,
    ElementRef,
    inject,
    Injector,
    output,
    signal,
    viewChild,
} from '@angular/core';
import { FormControl, ReactiveFormsModule, Validators } from '@angular/forms';
import { FileText, LucideAngularModule } from 'lucide-angular';

import { ZipLimitError } from '../../../../core/export/zip-writer';
import { ExportCancelledError } from '../../../../core/services/chat-export.service';
import {
    DataExportProgress,
    DataExportResult,
    DataExportService,
} from '../../../../core/services/data-export.service';
import { formatBytes } from '../../../../shared/utils/format';

type StageMark = 'done' | 'current' | 'pending';

interface StageRow {
    label: string;
    mark: StageMark;
    note: string;
}

/** What goes into the archive, in the order the design lists it. */
export const EXPORT_CONTENTS: readonly string[] = [
    'Profile: name, email, phone, bio, avatar',
    'Contacts and folders',
    'Devices and sign-in history with IP',
    'Chat memberships and roles',
    'Your messages and attachments',
    'Settings and blocked people',
];

/** Weights of the stages in the progress bar. */
const BAR = { server: 10, messages: 50, attachments: 35 } as const;

/**
 * "Download my data" in three steps: confirm with the password, prepare, save.
 *
 * Preparing is `DataExportService.run`: one request to the server for the account data, then the
 * user's own messages and attachments are read and decrypted on this device. The dialog cannot be
 * dismissed by a stray click while it works; Cancel stops the work. Nothing here persists the archive:
 * it lives in memory until the user saves it or closes the dialog.
 */
@Component({
    selector: 'app-data-export-dialog',
    imports: [ReactiveFormsModule, LucideAngularModule],
    templateUrl: './data-export-dialog.component.html',
    styleUrl: './data-export-dialog.component.scss',
    changeDetection: ChangeDetectionStrategy.OnPush,
})
export class DataExportDialogComponent {
    private readonly exporter = inject(DataExportService);
    private readonly injector = inject(Injector);

    private readonly passwordField = viewChild<ElementRef<HTMLInputElement>>('passwordInput');
    private abort: AbortController | null = null;

    readonly closed = output<void>();

    readonly contents = EXPORT_CONTENTS;
    readonly fileIcon = FileText;
    readonly phase = signal<'confirm' | 'working' | 'done'>('confirm');
    readonly progress = signal<DataExportProgress>({ stage: 'server', done: 0, total: null });
    readonly result = signal<DataExportResult | null>(null);
    readonly error = signal<string | null>(null);
    readonly password = new FormControl('', { nonNullable: true, validators: [Validators.required] });

    readonly stageNumber = computed(() => (this.phase() === 'confirm' ? 1 : this.phase() === 'working' ? 2 : 3));

    readonly stages = computed<StageRow[]>(() => {
        const { stage, done, total } = this.progress();
        const server: StageMark = stage === 'server' ? 'current' : 'done';
        const messages: StageMark = stage === 'server' ? 'pending' : stage === 'messages' ? 'current' : 'done';
        const files: StageMark = stage === 'attachments' ? 'current' : stage === 'packing' ? 'done' : 'pending';
        const count = (mark: StageMark, own: DataExportStageName) =>
            mark === 'current' && stage === own && total ? `${done} of ${total}` : '';
        return [
            { label: 'Profile and settings', mark: server, note: '' },
            { label: 'Contacts, folders, devices', mark: server, note: '' },
            { label: 'Sign-in history', mark: server, note: '' },
            { label: 'Chats and messages', mark: messages, note: count(messages, 'messages') },
            { label: 'Attachments', mark: files, note: count(files, 'attachments') },
        ];
    });

    readonly percent = computed(() => {
        const { stage, done, total } = this.progress();
        const part = total ? Math.min(1, done / total) : 0;
        switch (stage) {
            case 'server':
                return 2;
            case 'messages':
                return Math.round(BAR.server + BAR.messages * part);
            case 'attachments':
                return Math.round(BAR.server + BAR.messages + BAR.attachments * part);
            default:
                return 97;
        }
    });

    readonly sizeLabel = computed(() => {
        const size = this.result()?.blob.size ?? 0;
        return formatBytes(Math.max(size, 1024));
    });

    readonly caveats = computed(() => {
        const r = this.result();
        if (!r) {
            return [];
        }
        const notes: string[] = [];
        if (r.unreadableCount > 0) {
            notes.push(
                `${plural(r.unreadableCount, 'message')} could not be decrypted on this device and ${r.unreadableCount === 1 ? 'is' : 'are'} marked in the file.`
            );
        }
        if (r.attachmentFailures > 0) {
            notes.push(`${plural(r.attachmentFailures, 'attachment')} could not be fetched and ${r.attachmentFailures === 1 ? 'is' : 'are'} marked in the file.`);
        }
        if (r.chatFailures > 0) {
            notes.push(`${plural(r.chatFailures, 'chat')} could not be read and ${r.chatFailures === 1 ? 'is' : 'are'} marked in the file.`);
        }
        return notes;
    });

    constructor() {
        afterNextRender(() => this.passwordField()?.nativeElement.focus(), { injector: this.injector });
        inject(DestroyRef).onDestroy(() => this.abort?.abort());
    }

    onKeydown(event: KeyboardEvent): void {
        if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            this.close();
        }
    }

    onBackdrop(): void {
        // A click outside never throws away running work.
        if (this.phase() !== 'working') {
            this.close();
        }
    }

    /** Close; while preparing this is Cancel, and stops the work. */
    close(): void {
        this.abort?.abort();
        this.password.reset('');
        this.result.set(null);
        this.closed.emit();
    }

    async prepare(): Promise<void> {
        if (this.password.invalid || this.phase() === 'working') {
            this.password.markAsTouched();
            return;
        }
        this.error.set(null);
        this.progress.set({ stage: 'server', done: 0, total: null });
        this.phase.set('working');
        this.abort = new AbortController();
        const signal = this.abort.signal;

        try {
            const result = await this.exporter.run(this.password.value, (p) => this.progress.set(p), signal);
            if (signal.aborted) {
                return;
            }
            this.password.reset('');
            this.result.set(result);
            this.phase.set('done');
        } catch (error) {
            if (error instanceof ExportCancelledError || signal.aborted) {
                return;
            }
            this.error.set(this.errorText(error));
            this.phase.set('confirm');
            afterNextRender(() => this.passwordField()?.nativeElement.focus(), { injector: this.injector });
        } finally {
            this.abort = null;
        }
    }

    save(): void {
        const result = this.result();
        if (result) {
            this.exporter.save(result.blob, result.fileName);
        }
    }

    private errorText(error: unknown): string {
        if (error instanceof ZipLimitError) {
            return `${error.message} Nothing was saved.`;
        }
        if (error instanceof HttpErrorResponse) {
            if (error.status === 401) {
                return 'That is not your password.';
            }
            if (error.status === 429) {
                return 'You can only prepare an archive a few times an hour. Try again later.';
            }
        }
        return 'Could not prepare the archive. Nothing was saved.';
    }
}

type DataExportStageName = DataExportProgress['stage'];

function plural(count: number, noun: string): string {
    return `${count} ${noun}${count === 1 ? '' : 's'}`;
}
