import { ComponentFixture, TestBed } from '@angular/core/testing';

import { MessageAttachment } from '../../../core/models/crypto.model';
import { AttachmentBatchService } from '../../../core/services/attachment-batch.service';
import { PinnedPreview } from '../../../core/services/chat-store.service';
import { PinnedThumbComponent } from './pinned-thumb.component';

describe('PinnedThumbComponent', () => {
    let fixture: ComponentFixture<PinnedThumbComponent>;
    let fetch: jasmine.Spy;

    const photo = (key: string | undefined): PinnedPreview => ({
        kind: 'photo',
        label: '1234',
        attachment: {
            url: 'k.jpg',
            name: 'a.jpg',
            size: 1,
            content_type: 'image/jpeg',
            kind: 'image',
            decryptionKey: key,
        } as MessageAttachment,
    });

    function render(preview: PinnedPreview): HTMLElement {
        fixture = TestBed.createComponent(PinnedThumbComponent);
        fixture.componentRef.setInput('preview', preview);
        fixture.componentRef.setInput('chatId', 'c1');
        fixture.detectChanges();
        return fixture.nativeElement as HTMLElement;
    }

    beforeEach(() => {
        fetch = jasmine.createSpy('fetch');
        TestBed.configureTestingModule({ providers: [{ provide: AttachmentBatchService, useValue: { fetch } }] });
    });

    it('shows a placeholder of the final size while a captioned photo decrypts', () => {
        fetch.and.returnValue(new Promise(() => undefined));
        const root = render(photo('a2V5'));
        expect(root.getAttribute('aria-busy')).toBe('true');
        expect(root.querySelector('app-skeleton')).not.toBeNull();
    });

    it('falls back to the icon when decryption fails', async () => {
        fetch.and.rejectWith(new Error('nope'));
        const root = render(photo('a2V5'));
        await fixture.whenStable();
        fixture.detectChanges();
        expect(root.querySelector('lucide-icon')).not.toBeNull();
        expect(root.querySelector('img')).toBeNull();
        expect(root.getAttribute('aria-busy')).toBeNull();
    });

    it('shows the icon when the photo has no key to open it', () => {
        const root = render(photo(undefined));
        expect(fetch).not.toHaveBeenCalled();
        expect(root.querySelector('lucide-icon')).not.toBeNull();
    });

    it('draws nothing for plain text', () => {
        const root = render({ kind: 'text', label: 'hi', attachment: null });
        expect(root.querySelector('img, lucide-icon, app-skeleton')).toBeNull();
    });
});
