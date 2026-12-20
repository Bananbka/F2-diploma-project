import {
    afterNextRender,
    ChangeDetectionStrategy,
    Component,
    computed,
    ElementRef,
    inject,
    signal,
} from '@angular/core';
import { FormBuilder, ReactiveFormsModule, Validators } from '@angular/forms';
import { Router } from '@angular/router';
import { Hash, LucideAngularModule, ShieldOff, X } from 'lucide-angular';
import { firstValueFrom } from 'rxjs';

import { UserSearchResult } from '../../../core/models/chat.model';
import { ChatApiService } from '../../../core/services/chat-api.service';
import { ChatStoreService } from '../../../core/services/chat-store.service';
import { formSnapshot } from '../../../shared/forms/form-signal';
import { applyServerErrors, errorTextFor } from '../../../shared/forms/server-errors';
import { EmojiButtonComponent } from '../../../shared/ui/emoji-field/emoji-button.component';
import { trapTab } from '../../../shared/ui/focus-trap';
import { PeoplePickerComponent } from '../../../shared/ui/people-picker/people-picker.component';
import { CreateDialogService } from '../create-dialog.service';

@Component({
    selector: 'app-create-channel',
    imports: [ReactiveFormsModule, LucideAngularModule, PeoplePickerComponent, EmojiButtonComponent],
    templateUrl: './create-channel.component.html',
    styleUrl: './create-channel.component.scss',
    changeDetection: ChangeDetectionStrategy.OnPush,
})
export class CreateChannelComponent {
    private readonly chatApi = inject(ChatApiService);
    private readonly store = inject(ChatStoreService);
    private readonly router = inject(Router);
    private readonly fb = inject(FormBuilder);
    private readonly dialogs = inject(CreateDialogService);
    private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
    private readonly opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;

    constructor() {
        afterNextRender(() => this.host.nativeElement.querySelector<HTMLElement>('#title')?.focus());
    }

    readonly selected = signal<UserSearchResult[]>([]);
    readonly submitting = signal(false);
    readonly error = signal<string | null>(null);

    readonly form = this.fb.nonNullable.group({
        title: ['', [Validators.required, Validators.maxLength(255)]],
        description: [''],
    });

    private readonly snapshot = formSnapshot(this.form);

    readonly slug = computed(() => this.snapshot().value.title.trim().toLowerCase().replace(/\s+/g, '-'));
    readonly titleMissing = computed(() => this.snapshot().value.title.trim().length === 0);
    readonly canCreate = computed(() => this.snapshot().valid && !this.submitting());

    titleError(): string | null {
        return errorTextFor(this.form.controls.title, {
            required: 'Give the channel a name.',
            maxlength: 'Keep this to 255 characters or fewer.',
        });
    }

    readonly closeIcon = X;
    readonly hashIcon = Hash;
    readonly shieldOffIcon = ShieldOff;

    async create(): Promise<void> {
        if (!this.canCreate()) {
            this.form.markAllAsTouched();
            return;
        }

        this.submitting.set(true);
        this.error.set(null);

        const { title, description } = this.form.getRawValue();

        try {
            const chat = await firstValueFrom(
                this.chatApi.createChannel(
                    title,
                    description,
                    this.selected().map((p) => p.id)
                )
            );

            await this.store.loadChats();
            this.dialogs.close();
            await this.router.navigate(['/chats', chat.id]);
        } catch (error) {
            this.error.set(applyServerErrors(this.form, error) ?? 'Could not create the channel.');
        } finally {
            this.submitting.set(false);
        }
    }

    cancel(): void {
        this.dialogs.close();
        this.opener?.focus();
    }

    /** Escape closes this dialog only; Tab is kept inside it. */
    onKeydown(event: KeyboardEvent): void {
        if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            this.cancel();
            return;
        }
        trapTab(event, this.host.nativeElement);
    }
}
