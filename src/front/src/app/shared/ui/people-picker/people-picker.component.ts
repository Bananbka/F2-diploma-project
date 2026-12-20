import { ChangeDetectionStrategy, Component, computed, DestroyRef, inject, input, model, signal } from '@angular/core';
import { Check, LucideAngularModule, Search } from 'lucide-angular';

import { UserSearchResult } from '../../../core/models/chat.model';
import { isSearchableQuery, USER_SEARCH_MIN_LENGTH } from '../../../core/models/user-search';
import { DirectoryService } from '../../../core/services/directory.service';
import { AvatarComponent } from '../avatar/avatar.component';

/**
 * Search people by username and pick any number of them: a search box, the chosen people as
 * removable chips, and the matching rows with a tick. The two creation dialogs (group, channel) were
 * carrying identical copies of this; the chosen list is a two-way `selected` model so the host still
 * owns the value it submits.
 */
@Component({
    selector: 'app-people-picker',
    imports: [LucideAngularModule, AvatarComponent],
    templateUrl: './people-picker.component.html',
    styleUrl: './people-picker.component.scss',
    changeDetection: ChangeDetectionStrategy.OnPush,
})
export class PeoplePickerComponent {
    private readonly directory = inject(DirectoryService);

    /** What to say while the query is too short to search. */
    readonly idleHint = input(`Type at least ${USER_SEARCH_MIN_LENGTH} characters to find people.`);
    readonly selected = model<UserSearchResult[]>([]);

    readonly query = signal('');
    readonly searchable = computed(() => isSearchableQuery(this.query()));
    readonly results = signal<UserSearchResult[]>([]);
    readonly searching = signal(false);

    readonly searchIcon = Search;
    readonly checkIcon = Check;

    private searchTimer: ReturnType<typeof setTimeout> | null = null;

    constructor() {
        inject(DestroyRef).onDestroy(() => this.clearTimer());
    }

    onQuery(value: string): void {
        this.query.set(value);
        this.clearTimer();

        if (!isSearchableQuery(value)) {
            this.results.set([]);
            return;
        }

        this.searchTimer = setTimeout(async () => {
            this.searching.set(true);
            try {
                this.results.set(await this.directory.search(value.trim(), 20));
            } catch {
                this.results.set([]);
            } finally {
                this.searching.set(false);
            }
        }, 250);
    }

    isSelected(person: UserSearchResult): boolean {
        return this.selected().some((p) => p.id === person.id);
    }

    toggle(person: UserSearchResult): void {
        this.selected.update((current) =>
            current.some((p) => p.id === person.id) ? current.filter((p) => p.id !== person.id) : [...current, person]
        );
    }

    private clearTimer(): void {
        if (this.searchTimer) {
            clearTimeout(this.searchTimer);
            this.searchTimer = null;
        }
    }
}
