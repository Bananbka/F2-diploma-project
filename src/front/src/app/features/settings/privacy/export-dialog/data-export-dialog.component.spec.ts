import { HttpErrorResponse } from '@angular/common/http';
import { ComponentFixture, TestBed } from '@angular/core/testing';

import { ExportCancelledError } from '../../../../core/services/chat-export.service';
import {
    DataExportProgress,
    DataExportResult,
    DataExportService,
} from '../../../../core/services/data-export.service';
import { DataExportDialogComponent } from './data-export-dialog.component';

describe('DataExportDialogComponent', () => {
    let fixture: ComponentFixture<DataExportDialogComponent>;
    let component: DataExportDialogComponent;
    let root: HTMLElement;
    let exporter: jasmine.SpyObj<DataExportService>;

    const result: DataExportResult = {
        blob: new Blob([new Uint8Array(2048)]),
        fileName: 'messgags-data-2026-12-20.zip',
        chatCount: 12,
        messageCount: 3841,
        unreadableCount: 2,
        attachmentCount: 5,
        attachmentFailures: 0,
        chatFailures: 0,
    };

    beforeEach(() => {
        exporter = jasmine.createSpyObj<DataExportService>('DataExportService', ['run', 'save']);
        TestBed.configureTestingModule({
            imports: [DataExportDialogComponent],
            providers: [{ provide: DataExportService, useValue: exporter }],
        });
        fixture = TestBed.createComponent(DataExportDialogComponent);
        component = fixture.componentInstance;
        root = fixture.nativeElement as HTMLElement;
        fixture.detectChanges();
    });

    it('starts on step 1, listing what is included and asking for the password', () => {
        expect(root.textContent).toContain('Step 1 of 3');
        expect(root.textContent).toContain('Devices and sign-in history with IP');
        expect(root.textContent).toContain('decrypted on this device');
        expect(root.querySelector<HTMLButtonElement>('button[type="submit"]')!.disabled).toBeTrue();
    });

    it('walks through preparing to ready, with the stages following the real progress', async () => {
        let report!: (p: DataExportProgress) => void;
        let finish!: (r: DataExportResult) => void;
        exporter.run.and.callFake((_password, onProgress) => {
            report = onProgress!;
            return new Promise<DataExportResult>((resolve) => (finish = resolve));
        });

        component.password.setValue('pw');
        const pending = component.prepare();
        fixture.detectChanges();
        expect(exporter.run.calls.mostRecent().args[0]).toBe('pw');
        expect(root.textContent).toContain('Step 2 of 3');
        expect(root.querySelector('[role="progressbar"]')).toBeTruthy();

        report({ stage: 'messages', done: 7, total: 12 });
        fixture.detectChanges();
        const rows = [...root.querySelectorAll('.stage')].map((li) => li.textContent!.replace(/\s+/g, ' ').trim());
        expect(rows[0]).toContain('✓');
        expect(rows[3]).toContain('Chats and messages');
        expect(rows[3]).toContain('7 of 12');
        expect(rows[4]).toContain('○');

        finish(result);
        await pending;
        fixture.detectChanges();
        expect(root.textContent).toContain('Step 3 of 3');
        expect(root.textContent).toContain('messgags-data-2026-12-20.zip');
        expect(root.textContent).toContain('12 chats');
        expect(root.textContent).toContain('2 messages could not be decrypted');
        expect(root.textContent).toContain('not uploaded anywhere');

        root.querySelectorAll<HTMLButtonElement>('.btn')[1].click();
        expect(exporter.save).toHaveBeenCalledWith(result.blob, result.fileName);
    });

    it('goes back to step 1 with a clear message when the password is wrong', async () => {
        exporter.run.and.rejectWith(new HttpErrorResponse({ status: 401 }));
        component.password.setValue('wrong');
        await component.prepare();
        fixture.detectChanges();

        expect(component.phase()).toBe('confirm');
        expect(root.querySelector('[role="alert"]')!.textContent).toContain('not your password');
    });

    it('explains the hourly limit', async () => {
        exporter.run.and.rejectWith(new HttpErrorResponse({ status: 429 }));
        component.password.setValue('pw');
        await component.prepare();

        expect(component.error()).toContain('few times an hour');
    });

    it('stops the work on Cancel and does not show a result for it', async () => {
        let signal!: AbortSignal;
        exporter.run.and.callFake((_p, _on, abort) => {
            signal = abort!;
            return new Promise<DataExportResult>((_resolve, reject) => {
                abort!.addEventListener('abort', () => reject(new ExportCancelledError()));
            });
        });
        const closed = jasmine.createSpy('closed');
        component.closed.subscribe(closed);
        component.password.setValue('pw');
        const pending = component.prepare();
        component.close();
        await pending;

        expect(signal.aborted).toBeTrue();
        expect(closed).toHaveBeenCalled();
        expect(component.result()).toBeNull();
        expect(component.error()).toBeNull();
    });

    it('is not dismissed by a click on the scrim while it works', async () => {
        exporter.run.and.returnValue(new Promise<DataExportResult>(() => undefined));
        const closed = jasmine.createSpy('closed');
        component.closed.subscribe(closed);
        component.password.setValue('pw');
        void component.prepare();
        fixture.detectChanges();

        root.querySelector<HTMLElement>('.backdrop')!.click();
        expect(closed).not.toHaveBeenCalled();
    });
});
