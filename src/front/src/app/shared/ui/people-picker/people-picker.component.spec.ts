import { fakeAsync, TestBed, tick } from '@angular/core/testing';

import { UserSearchResult } from '../../../core/models/chat.model';
import { DirectoryService } from '../../../core/services/directory.service';
import { PeoplePickerComponent } from './people-picker.component';

const ann = { id: 'u1', full_name: 'Ann', username: 'ann', avatar_url: null } as UserSearchResult;

describe('PeoplePickerComponent', () => {
    let directory: jasmine.SpyObj<DirectoryService>;

    function create() {
        const fixture = TestBed.createComponent(PeoplePickerComponent);
        fixture.detectChanges();
        return fixture;
    }

    beforeEach(() => {
        directory = jasmine.createSpyObj<DirectoryService>('DirectoryService', ['search']);
        directory.search.and.resolveTo([ann]);
        TestBed.configureTestingModule({
            imports: [PeoplePickerComponent],
            providers: [{ provide: DirectoryService, useValue: directory }],
        });
    });

    it('does not search for a query that is too short and shows the idle hint', () => {
        const fixture = create();
        fixture.componentInstance.onQuery('a');
        fixture.detectChanges();
        expect(directory.search).not.toHaveBeenCalled();
        expect((fixture.nativeElement as HTMLElement).querySelector('.muted')?.textContent).toContain('Type at least');
    });

    it('debounces the search and lists the matches', fakeAsync(() => {
        const fixture = create();
        fixture.componentInstance.onQuery('an');
        fixture.componentInstance.onQuery('ann');
        tick(250);
        fixture.detectChanges();
        expect(directory.search).toHaveBeenCalledOnceWith('ann', 20);
        expect((fixture.nativeElement as HTMLElement).querySelectorAll('.person').length).toBe(1);
    }));

    it('toggles a person in and out of the two-way selection', () => {
        const fixture = create();
        fixture.componentInstance.toggle(ann);
        expect(fixture.componentInstance.selected()).toEqual([ann]);
        fixture.componentInstance.toggle(ann);
        expect(fixture.componentInstance.selected()).toEqual([]);
    });
});
