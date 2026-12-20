import { signal } from '@angular/core';
import { ComponentFixture, fakeAsync, TestBed, tick } from '@angular/core/testing';
import { of } from 'rxjs';

import { MessageAttachment } from '../../../core/models/crypto.model';
import { ChatPanelStoreService } from '../../../core/services/chat-panel-store.service';
import { PickerRecentsService } from '../../../core/services/picker-recents.service';
import { ProfileApiService, UploadedFile } from '../../../core/services/profile-api.service';
import {
    MicFailure,
    MicPermissionState,
    RecordingState,
    VoiceRecorderService,
} from '../../../core/services/voice-recorder.service';
import { loadEmojiSearchData } from '../../../shared/emoji/emoji-autocomplete';
import { horizontalOverflow, isShown, mountInFrame, NarrowFrame, PHONE_WIDTHS } from '../../../testing/narrow-frame';
import { ComposedMessage, ComposerComponent } from './composer.component';

/**
 * A hand-rolled fake rather than `jasmine.createSpyObj` for the whole service: the component reads
 * `recordingState`/`currentAmplitude`/`permission` as *signals*, which a spy object cannot produce,
 * while `start`/`stop`/`cancel`/`forceRelease` are plain spied methods.
 */
function fakeVoiceRecorder(): jasmine.SpyObj<VoiceRecorderService> & {
    recordingState: ReturnType<typeof signal<RecordingState>>;
    permission: ReturnType<typeof signal<MicPermissionState>>;
    lastFailure: ReturnType<typeof signal<MicFailure | null>>;
} {
    const fake = jasmine.createSpyObj<VoiceRecorderService>('VoiceRecorderService', [
        'start',
        'stop',
        'cancel',
        'forceRelease',
    ]);
    (fake as unknown as { recordingState: unknown }).recordingState = signal<RecordingState>('idle');
    (fake as unknown as { permission: unknown }).permission = signal<MicPermissionState>('idle');
    (fake as unknown as { currentAmplitude: unknown }).currentAmplitude = signal(0);
    (fake as unknown as { lastFailure: unknown }).lastFailure = signal<MicFailure | null>(null);
    fake.start.and.resolveTo(undefined);
    fake.stop.and.resolveTo({ blob: new Blob(['audio']), durationMs: 1200 });
    return fake as unknown as jasmine.SpyObj<VoiceRecorderService> & {
        recordingState: ReturnType<typeof signal<RecordingState>>;
        permission: ReturnType<typeof signal<MicPermissionState>>;
        lastFailure: ReturnType<typeof signal<MicFailure | null>>;
    };
}

function uploaded(url = 'https://files.test/a.png'): UploadedFile {
    return { url, name: 'a.png', size: 10, content_type: 'image/png' };
}

describe('ComposerComponent', () => {
    let fixture: ComponentFixture<ComposerComponent>;
    let profileApi: jasmine.SpyObj<ProfileApiService>;
    let voiceRecorder: ReturnType<typeof fakeVoiceRecorder>;
    const frames: NarrowFrame[] = [];
    let recents: { emoji: ReturnType<typeof signal<string[]>>; addEmoji: jasmine.Spy };

    function create(): HTMLElement {
        fixture = TestBed.createComponent(ComposerComponent);
        // Pinned: the runner's own window width must not decide which layout a spec exercises.
        fixture.componentInstance.compact.set(false);
        fixture.detectChanges();
        return fixture.nativeElement as HTMLElement;
    }

    /** The phone layout, rendered in an iframe of the given width so its media queries and grid are real. */
    function createCompact(width: number): { host: HTMLElement; frame: NarrowFrame } {
        fixture = TestBed.createComponent(ComposerComponent);
        fixture.componentInstance.compact.set(true);
        fixture.detectChanges();
        const host = fixture.nativeElement as HTMLElement;
        const frame = mountInFrame(host, width);
        frames.push(frame);
        return { host, frame };
    }

    afterEach(() => frames.splice(0).forEach((frame) => frame.dispose()));

    beforeEach(async () => {
        profileApi = jasmine.createSpyObj<ProfileApiService>('ProfileApiService', ['upload']);
        profileApi.upload.and.returnValue(of(uploaded()));

        voiceRecorder = fakeVoiceRecorder();
        recents = { emoji: signal<string[]>([]), addEmoji: jasmine.createSpy('addEmoji') };

        await TestBed.configureTestingModule({
            imports: [ComposerComponent],
            providers: [
                { provide: ProfileApiService, useValue: profileApi },
                { provide: VoiceRecorderService, useValue: voiceRecorder },
                { provide: PickerRecentsService, useValue: recents },
            ],
        }).compileComponents();
    });

    describe('read-only conversation (deleted peer)', () => {
        function strip(host: HTMLElement): HTMLElement | null {
            return host.querySelector('.strip');
        }

        it('shows a neutral explanatory notice, not the red alarm', () => {
            const host = create();
            fixture.componentRef.setInput('canSend', false);
            fixture.componentRef.setInput('readOnly', true);
            fixture.componentRef.setInput('blockedReason', 'The other person deleted their account.');
            fixture.detectChanges();

            const notice = strip(host);
            expect(notice?.textContent).toContain('The other person deleted their account.');
            expect(notice?.classList.contains('is-danger')).toBeFalse();
            expect(notice?.getAttribute('role')).toBe('status');
        });

        it('disables the box and the send action', () => {
            const host = create();
            fixture.componentRef.setInput('canSend', false);
            fixture.componentRef.setInput('readOnly', true);
            fixture.detectChanges();

            const area = host.querySelector('textarea') as HTMLTextAreaElement;
            expect(area.disabled).toBeTrue();
            expect(area.placeholder).toBe('Read-only conversation');

            fixture.componentInstance.text.set('hello');
            const spy = jasmine.createSpy('submitted');
            fixture.componentInstance.submitted.subscribe(spy);
            fixture.componentInstance.send();
            expect(spy).not.toHaveBeenCalled();
        });

        it('keeps the red alarm for a block that is not read-only', () => {
            const host = create();
            fixture.componentRef.setInput('canSend', false);
            fixture.componentRef.setInput('blockedReason', 'Blocked: the member set could not be verified.');
            fixture.detectChanges();

            expect(strip(host)?.classList.contains('is-danger')).toBeTrue();
            expect((host.querySelector('textarea') as HTMLTextAreaElement).placeholder).toBe('Sending is blocked');
        });
    });

    describe('channel (richContent = false) — no attachments', () => {
        const file = () => new File(['x'], 'a.png', { type: 'image/png' });

        function createChannel(): HTMLElement {
            const host = create();
            fixture.componentRef.setInput('richContent', false);
            fixture.detectChanges();
            return host;
        }

        it('does not offer the attach button or the microphone', () => {
            const host = createChannel();

            expect(host.querySelector('[title="Attach a file"]')).toBeNull();
            expect(host.querySelector('.mic-trigger')).toBeNull();
        });

        it('refuses a dropped or pasted file with the reason instead of uploading it', async () => {
            createChannel();

            await fixture.componentInstance.stageFiles([file()]);

            expect(profileApi.upload).not.toHaveBeenCalled();
            expect(fixture.componentInstance.uploadError()).toBe('Channels cannot carry attachments yet.');
        });

        it('does not start a recording even when called directly', async () => {
            createChannel();

            await fixture.componentInstance.startRecording();

            expect(voiceRecorder.start).not.toHaveBeenCalled();
        });

        it('does not send a sticker, which is an attachment', () => {
            createChannel();
            const spy = jasmine.createSpy('submitted');
            fixture.componentInstance.submitted.subscribe(spy);

            const sent = fixture.componentInstance.sendSticker({
                id: 's1',
                image_url: 'https://x/s.webp',
                emoji: '🙂',
            } as never);

            expect(sent).toBeFalse();
            expect(spy).not.toHaveBeenCalled();
        });

        it('does not submit a post that somehow carries an attachment', () => {
            createChannel();
            fixture.componentInstance.staged.set([{ file: { url: 'u', name: 'n' } as never, previewUrl: null }]);
            const spy = jasmine.createSpy('submitted');
            fixture.componentInstance.submitted.subscribe(spy);

            fixture.componentInstance.send();

            expect(spy).not.toHaveBeenCalled();
        });

        it('still sends plain text', () => {
            createChannel();
            fixture.componentInstance.text.set('hello');
            const spy = jasmine.createSpy('submitted');
            fixture.componentInstance.submitted.subscribe(spy);

            fixture.componentInstance.send();

            expect(spy).toHaveBeenCalledWith({ text: 'hello', attachments: [] });
        });
    });

    describe('send()', () => {
        it('does nothing when there is no text and no attachment', () => {
            const host = create();
            const spy = jasmine.createSpy('submitted');
            fixture.componentInstance.submitted.subscribe(spy);

            fixture.componentInstance.send();

            expect(spy).not.toHaveBeenCalled();
            expect(host).toBeTruthy();
        });

        it('does nothing while sending is blocked, even with text staged', () => {
            create();
            fixture.componentRef.setInput('canSend', false);
            fixture.componentInstance.text.set('hello');
            fixture.detectChanges();

            const spy = jasmine.createSpy('submitted');
            fixture.componentInstance.submitted.subscribe(spy);
            fixture.componentInstance.send();

            expect(spy).not.toHaveBeenCalled();
        });

        it('emits the trimmed text and attachments, then clears the composer', () => {
            create();
            fixture.componentInstance.text.set('  hello  ');
            fixture.detectChanges();

            let emitted: ComposedMessage | undefined;
            fixture.componentInstance.submitted.subscribe((value) => (emitted = value));
            fixture.componentInstance.send();

            expect(emitted).toEqual({ text: 'hello', attachments: [] });
            expect(fixture.componentInstance.text()).toBe('');
        });
    });

    /**
     * CLAUDE.md's "Lessons from the media/UI features branch" flags this exact shape of regression:
     * a per-trigger `editing()` guard was added to the file-attach button, then had to be
     * separately re-added to the sticker-tray and mic buttons because nothing enforces it
     * structurally. These pin every trigger's guard down so a future trigger that forgets it fails
     * a test rather than shipping silently.
     */
    describe('editing() guards every composer trigger — see CLAUDE.md "Lessons"', () => {
        it('disables the smiley (emoji and stickers) trigger while editing', () => {
            const host = create();
            fixture.componentRef.setInput('editing', true);
            fixture.detectChanges();

            const trigger = host.querySelector<HTMLButtonElement>('.emoji-trigger');
            expect(trigger?.disabled).toBe(true);
        });

        it('disables the mic trigger while editing', () => {
            const host = create();
            fixture.componentRef.setInput('editing', true);
            fixture.detectChanges();

            const trigger = host.querySelector<HTMLButtonElement>('.mic-trigger');
            expect(trigger?.disabled).toBe(true);
        });

        it('disables the file-attach trigger while sending is blocked (existing guard, kept as a baseline)', () => {
            const host = create();
            fixture.componentRef.setInput('canSend', false);
            fixture.detectChanges();

            const trigger = host.querySelector<HTMLButtonElement>('.side[title="Attach a file"]');
            expect(trigger?.disabled).toBe(true);
        });

        it('sendSticker() sends only the sticker and leaves the typed draft in the composer', () => {
            create();
            fixture.componentInstance.text.set('half-written thought');
            const spy = jasmine.createSpy('submitted');
            fixture.componentInstance.submitted.subscribe(spy);

            const sent = fixture.componentInstance.sendSticker({
                id: 's1',
                pack_id: 'pack',
                image_url: 'https://files.test/s.webp',
                emoji: '🙂',
            } as never);

            expect(sent).toBeTrue();
            expect(spy.calls.mostRecent().args[0].text).toBe('');
            expect(spy.calls.mostRecent().args[0].attachments[0].kind).toBe('sticker');
            expect(fixture.componentInstance.text()).toBe('half-written thought');
        });

        it('sendSticker() is a no-op while editing, even if called directly (defense in depth behind the disabled button)', () => {
            create();
            fixture.componentRef.setInput('editing', true);
            fixture.detectChanges();

            const spy = jasmine.createSpy('submitted');
            fixture.componentInstance.submitted.subscribe(spy);

            fixture.componentInstance.sendSticker({
                id: 's1',
                pack_id: 'pack',
                image_url: 'https://files.test/s.webp',
                emoji: '😀',
                position: 0,
            });

            expect(spy).not.toHaveBeenCalled();
        });

        it('sendSticker() is a no-op while sending is blocked', () => {
            create();
            fixture.componentRef.setInput('canSend', false);
            fixture.detectChanges();

            const spy = jasmine.createSpy('submitted');
            fixture.componentInstance.submitted.subscribe(spy);

            fixture.componentInstance.sendSticker({
                id: 's1',
                pack_id: 'pack',
                image_url: 'https://files.test/s.webp',
                emoji: '😀',
                position: 0,
            });

            expect(spy).not.toHaveBeenCalled();
        });

        it('startRecording() refuses to even ask for the mic while editing', async () => {
            create();
            fixture.componentRef.setInput('editing', true);
            fixture.detectChanges();

            await fixture.componentInstance.startRecording();

            expect(voiceRecorder.start).not.toHaveBeenCalled();
        });

        /**
         * The asymmetric case CLAUDE.md calls out by name: editing can start to a *different*
         * message while a voice note is already mid-recording, since the mic button's own
         * `editing()` guard was only checked at the moment recording started. `confirmRecording`
         * must re-check at the point of sending, not just at the point of starting.
         */
        it('confirmRecording() refuses — and discards the recording — if editing started after recording began', async () => {
            create();
            // Recording starts while editing() is still false.
            await fixture.componentInstance.startRecording();
            expect(voiceRecorder.start).toHaveBeenCalledTimes(1);

            // Editing begins mid-recording (mirrors `ChatViewComponent.startEdit` switching the
            // composer into edit mode without having cancelled this recording itself).
            fixture.componentRef.setInput('editing', true);
            fixture.detectChanges();

            const spy = jasmine.createSpy('submitted');
            fixture.componentInstance.submitted.subscribe(spy);

            await fixture.componentInstance.confirmRecording();

            expect(spy).not.toHaveBeenCalled();
            expect(voiceRecorder.cancel).toHaveBeenCalled();
            expect(voiceRecorder.stop).not.toHaveBeenCalled();
            expect(fixture.componentInstance.micError()).toContain("Can't send a voice note while editing");
        });
    });

    describe('voice recording start double-tap guard', () => {
        it('ignores a second tap while the first start() is still in flight', async () => {
            create();
            let resolveStart!: () => void;
            voiceRecorder.start.and.returnValue(new Promise<void>((resolve) => (resolveStart = resolve)));

            const first = fixture.componentInstance.startRecording();
            const second = fixture.componentInstance.startRecording();

            resolveStart();
            await Promise.all([first, second]);

            expect(voiceRecorder.start).toHaveBeenCalledTimes(1);
        });
    });

    describe('staged attachment lifecycle', () => {
        it('stages an uploaded file with an inferred kind and a preview url for an image', async () => {
            const host = create();
            const file = new File(['bytes'], 'photo.png', { type: 'image/png' });

            await fixture.componentInstance.stageFiles([file]);
            fixture.detectChanges();

            const staged = fixture.componentInstance.staged();
            expect(staged.length).toBe(1);
            expect(staged[0].file.kind).toBe('image');
            expect(staged[0].file.decryptionKey).toBeDefined();
            expect(staged[0].previewUrl).toMatch(/^blob:/);
            expect(host.querySelector('.staged-tile')).not.toBeNull();
        });

        it('does not build a preview url for a plain file attachment', async () => {
            create();
            const file = new File(['bytes'], 'doc.pdf', { type: 'application/pdf' });

            await fixture.componentInstance.stageFiles([file]);

            const staged = fixture.componentInstance.staged();
            expect(staged[0].file.kind).toBe('file');
            expect(staged[0].previewUrl).toBeNull();
        });

        it('removeAttachment revokes the preview url and drops the entry', async () => {
            create();
            const file = new File(['bytes'], 'photo.png', { type: 'image/png' });
            await fixture.componentInstance.stageFiles([file]);
            fixture.detectChanges();

            const url = fixture.componentInstance.staged()[0].file.url;
            const revokeSpy = spyOn(URL, 'revokeObjectURL');

            fixture.componentInstance.removeAttachment(url);

            expect(revokeSpy).toHaveBeenCalled();
            expect(fixture.componentInstance.staged().length).toBe(0);
        });

        it('surfaces an upload failure without leaving the uploading flag stuck on', async () => {
            create();
            profileApi.upload.and.throwError('network error');
            const file = new File(['bytes'], 'photo.png', { type: 'image/png' });

            await fixture.componentInstance.stageFiles([file]);

            expect(fixture.componentInstance.uploading()).toBe(false);
            expect(fixture.componentInstance.uploadError()).toBeTruthy();
        });
    });

    describe('chat font scale', () => {
        it('scales the side buttons, their icons and the send button with --chat-font-scale', () => {
            const host = create();
            const side = host.querySelector('.side') as HTMLElement;
            const icon = side.querySelector('lucide-icon') as HTMLElement;
            const baseButton = parseFloat(getComputedStyle(side).width);
            const baseIcon = parseFloat(getComputedStyle(icon).width);

            host.style.setProperty('--chat-font-scale', '2');
            expect(parseFloat(getComputedStyle(side).width)).toBeCloseTo(baseButton * 2, 1);
            expect(parseFloat(getComputedStyle(side).height)).toBeCloseTo(baseButton * 2, 1);
            expect(parseFloat(getComputedStyle(icon).width)).toBeCloseTo(baseIcon * 2, 1);
        });
    });

    describe('row layout', () => {
        let panel: ChatPanelStoreService;

        beforeEach(() => {
            localStorage.removeItem('chat-panel-open');
            panel = TestBed.inject(ChatPanelStoreService);
            panel.close();
        });

        afterEach(() => localStorage.removeItem('chat-panel-open'));

        function rowOrder(host: HTMLElement): string[] {
            return Array.from(host.querySelector('.row')!.children).map((el) => {
                if (el.classList.contains('more-wrap')) {
                    return 'more';
                }
                if (el.classList.contains('input')) {
                    return 'input';
                }
                if (el.classList.contains('emoji-trigger')) {
                    return 'emoji';
                }
                if (el.classList.contains('mic-trigger')) {
                    return 'mic';
                }
                if (el.classList.contains('send')) {
                    return 'send';
                }
                return 'attach';
            });
        }

        it('is attach, more, input, smiley, then the mic when there is nothing to send', () => {
            const host = create();

            expect(rowOrder(host)).toEqual(['attach', 'more', 'input', 'emoji', 'mic']);
        });

        it('swaps the mic for Send in the same slot once there is text', () => {
            const host = create();
            fixture.componentInstance.text.set('hi');
            fixture.detectChanges();

            expect(rowOrder(host)).toEqual(['attach', 'more', 'input', 'emoji', 'send']);
            expect(host.querySelector('.mic-trigger')).toBeNull();
        });

        it('also shows Send when only an attachment is staged', () => {
            const host = create();
            fixture.componentInstance.staged.set([{ file: { ...uploaded(), kind: 'file' }, previewUrl: null }]);
            fixture.detectChanges();

            expect(rowOrder(host)).toEqual(['attach', 'more', 'input', 'emoji', 'send']);
        });

        it('has no separate sticker button and no emoji popover', () => {
            const host = create();

            expect(host.querySelector('.sticker-trigger')).toBeNull();
            expect(host.querySelectorAll('.emoji-trigger').length).toBe(1);
            expect(host.querySelector('app-emoji-picker')).toBeNull();
            expect(host.querySelector('app-sticker-picker')).toBeNull();
        });

        it('keeps Send disabled while sending is blocked', () => {
            const host = create();
            fixture.componentRef.setInput('canSend', false);
            fixture.componentInstance.text.set('hi');
            fixture.detectChanges();

            expect(host.querySelector<HTMLButtonElement>('.send')?.disabled).toBeTrue();
        });

        it('smiley toggles the panel on the picker and reflects it in aria-pressed', () => {
            const host = create();
            const smiley = host.querySelector<HTMLButtonElement>('.emoji-trigger')!;
            expect(smiley.getAttribute('aria-pressed')).toBe('false');
            expect(smiley.getAttribute('aria-label')).toBe('Emoji and stickers');

            smiley.click();
            fixture.detectChanges();
            expect(panel.open()).toBeTrue();
            expect(panel.view()).toBe('picker');
            expect(smiley.getAttribute('aria-pressed')).toBe('true');

            smiley.click();
            fixture.detectChanges();
            expect(panel.open()).toBeFalse();
            expect(smiley.getAttribute('aria-pressed')).toBe('false');
        });

        it('is not pressed while the panel shows chat info', () => {
            const host = create();
            panel.showProfile();
            fixture.detectChanges();

            expect(host.querySelector('.emoji-trigger')?.getAttribute('aria-pressed')).toBe('false');
        });

        it('Enter sends and Shift+Enter does not', () => {
            const host = create();
            const spy = jasmine.createSpy('submitted');
            fixture.componentInstance.submitted.subscribe(spy);
            fixture.componentInstance.text.set('hey');
            fixture.detectChanges();
            const box = host.querySelector('textarea')!;

            box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', shiftKey: true, cancelable: true }));
            expect(spy).not.toHaveBeenCalled();

            box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', cancelable: true }));
            expect(spy).toHaveBeenCalledTimes(1);
        });
    });

    describe('emoji insertion', () => {
        const GRIN = '😀';

        function area(host: HTMLElement): HTMLTextAreaElement {
            return host.querySelector('textarea') as HTMLTextAreaElement;
        }

        function typeInto(host: HTMLElement, value: string, caretStart: number, caretEnd = caretStart): void {
            const element = area(host);
            element.focus();
            element.value = value;
            element.dispatchEvent(new Event('input'));
            element.setSelectionRange(caretStart, caretEnd);
            fixture.detectChanges();
        }

        it('inserts at the caret and puts the caret after it, focus back on the box', () => {
            const host = create();
            typeInto(host, 'helloworld', 5);

            // The panel's picker takes focus away from the box; its caret must survive the round trip.
            (document.activeElement as HTMLElement | null)?.blur();
            expect(fixture.componentInstance.insertEmoji(GRIN)).toBeTrue();

            expect(fixture.componentInstance.text()).toBe(`hello${GRIN}world`);
            expect(area(host).value).toBe(`hello${GRIN}world`);
            expect(area(host).selectionStart).toBe(5 + GRIN.length);
            expect(area(host).selectionEnd).toBe(area(host).selectionStart);
            expect(document.activeElement).toBe(area(host));
        });

        it('replaces the selected range', () => {
            create();
            const host = fixture.nativeElement as HTMLElement;
            typeInto(host, 'say XX now', 4, 6);

            expect(fixture.componentInstance.insertEmoji(GRIN)).toBeTrue();

            expect(fixture.componentInstance.text()).toBe(`say ${GRIN} now`);
        });

        it('appends when the box has never been focused', () => {
            const host = create();
            fixture.componentInstance.text.set('abc');
            fixture.detectChanges();

            expect(fixture.componentInstance.insertEmoji(GRIN)).toBeTrue();
            expect(fixture.componentInstance.text()).toBe(`abc${GRIN}`);
            expect(area(host).value).toBe(`abc${GRIN}`);
        });

        it('does not submit anything by itself', () => {
            create();
            const spy = jasmine.createSpy('submitted');
            fixture.componentInstance.submitted.subscribe(spy);

            fixture.componentInstance.insertEmoji(GRIN);

            expect(spy).not.toHaveBeenCalled();
        });

        describe('guards, like every other composer trigger', () => {
            it('disables the emoji trigger while editing and refuses the action itself', () => {
                const host = create();
                fixture.componentRef.setInput('editing', true);
                fixture.detectChanges();

                expect(host.querySelector<HTMLButtonElement>('.emoji-trigger')?.disabled).toBeTrue();

                fixture.componentInstance.togglePicker();
                fixture.detectChanges();
                expect(TestBed.inject(ChatPanelStoreService).open()).toBeFalse();
                expect(fixture.componentInstance.insertEmoji(GRIN)).toBeFalse();
                expect(fixture.componentInstance.text()).toBe('');
            });

            it('disables the emoji trigger while sending is blocked', () => {
                const host = create();
                fixture.componentRef.setInput('canSend', false);
                fixture.detectChanges();

                expect(host.querySelector<HTMLButtonElement>('.emoji-trigger')?.disabled).toBeTrue();
                expect(fixture.componentInstance.insertEmoji(GRIN)).toBeFalse();
            });

            it('refuses in a read-only conversation', () => {
                const host = create();
                fixture.componentRef.setInput('canSend', false);
                fixture.componentRef.setInput('readOnly', true);
                fixture.detectChanges();

                expect(host.querySelector<HTMLButtonElement>('.emoji-trigger')?.disabled).toBeTrue();
                expect(fixture.componentInstance.insertEmoji(GRIN)).toBeFalse();
                expect(fixture.componentInstance.text()).toBe('');
            });

            it('refuses to open the panel from the smiley while recording', () => {
                const host = create();
                voiceRecorder.recordingState.set('recording');
                fixture.detectChanges();

                // The whole row is replaced by the recording UI, and the guard holds regardless.
                expect(host.querySelector('.emoji-trigger')).toBeNull();
                fixture.componentInstance.togglePicker();
                expect(TestBed.inject(ChatPanelStoreService).open()).toBeFalse();
            });

            it('refuses while a voice message is being recorded', () => {
                create();
                voiceRecorder.recordingState.set('recording');
                fixture.detectChanges();

                expect(fixture.componentInstance.insertEmoji(GRIN)).toBeFalse();
            });
        });

        describe('bridge used by the side panel', () => {
            let panel: ChatPanelStoreService;

            beforeEach(() => {
                panel = TestBed.inject(ChatPanelStoreService);
            });

            it('registers on creation and unregisters on destroy', () => {
                create();
                expect(panel.composer()).not.toBeNull();

                fixture.destroy();
                expect(panel.composer()).toBeNull();
            });

            it('inserts through the same path and guards', () => {
                create();
                const bridge = panel.composer()!;

                expect(bridge.unavailableReason()).toBeNull();
                expect(bridge.insertEmoji(GRIN)).toBeTrue();
                expect(fixture.componentInstance.text()).toBe(GRIN);

                fixture.componentRef.setInput('editing', true);
                fixture.detectChanges();
                expect(bridge.unavailableReason()).toBeTruthy();
                expect(bridge.insertEmoji(GRIN)).toBeFalse();
                expect(fixture.componentInstance.text()).toBe(GRIN);
            });

            it('sends a sticker immediately, and refuses while editing or blocked', () => {
                create();
                const bridge = panel.composer()!;
                const sticker = {
                    id: 's1',
                    pack_id: 'pack',
                    image_url: 'https://files.test/s.webp',
                    emoji: GRIN,
                    position: 0,
                };
                const spy = jasmine.createSpy('submitted');
                fixture.componentInstance.submitted.subscribe(spy);

                expect(bridge.sendSticker(sticker)).toBeTrue();
                expect(spy).toHaveBeenCalledTimes(1);
                expect(spy.calls.mostRecent().args[0].attachments[0].kind).toBe('sticker');

                fixture.componentRef.setInput('editing', true);
                fixture.detectChanges();
                expect(bridge.sendSticker(sticker)).toBeFalse();

                fixture.componentRef.setInput('editing', false);
                fixture.componentRef.setInput('canSend', false);
                fixture.detectChanges();
                expect(bridge.sendSticker(sticker)).toBeFalse();
                expect(spy).toHaveBeenCalledTimes(1);
            });
        });
    });

    describe('microphone state lives in the icon (backlog 12)', () => {
        const original = Object.getOwnPropertyDescriptor(Navigator.prototype, 'permissions');
        let listeners: (() => void)[];
        let status: { state: PermissionState; addEventListener: jasmine.Spy; removeEventListener: jasmine.Spy };

        function stubPermissions(state: PermissionState | 'unsupported'): void {
            listeners = [];
            status = {
                state: state === 'unsupported' ? 'prompt' : state,
                addEventListener: jasmine
                    .createSpy('add')
                    .and.callFake((_: string, fn: () => void) => listeners.push(fn)),
                removeEventListener: jasmine.createSpy('remove'),
            };
            Object.defineProperty(navigator, 'permissions', {
                configurable: true,
                value: {
                    query:
                        state === 'unsupported'
                            ? () => Promise.reject(new TypeError('unsupported name'))
                            : () => Promise.resolve(status),
                },
            });
        }

        afterEach(() => {
            delete (navigator as unknown as Record<string, unknown>)['permissions'];
            if (original) {
                Object.defineProperty(Navigator.prototype, 'permissions', original);
            }
        });

        async function createWith(state: PermissionState | 'unsupported'): Promise<HTMLElement> {
            stubPermissions(state);
            const host = create();
            await fixture.whenStable();
            fixture.detectChanges();
            return host;
        }

        function refuse(failure: MicFailure): void {
            voiceRecorder.start.and.callFake(async () => {
                voiceRecorder.lastFailure.set(failure);
                throw new Error(failure);
            });
        }

        // Not whenStable(): the hint's own dismiss timer would keep the zone unstable for its full duration.
        const settle = () => new Promise<void>((resolve) => setTimeout(resolve));

        const mic = (host: HTMLElement) => host.querySelector<HTMLButtonElement>('.mic-trigger')!;

        it('shows a muted mic-off with the retry label while the browser reports denied, with no banner', async () => {
            const host = await createWith('denied');

            expect(mic(host).classList.contains('is-blocked')).toBeTrue();
            expect(mic(host).getAttribute('aria-label')).toBe('Microphone blocked. Click to try again');
            expect(mic(host).disabled).toBeFalse();
            expect(host.querySelector('.strip')).toBeNull();
        });

        it('keeps the normal icon and label when the permission is not denied', async () => {
            const host = await createWith('prompt');

            expect(mic(host).classList.contains('is-blocked')).toBeFalse();
            expect(mic(host).getAttribute('aria-label')).toBe('Record a voice message');
        });

        it('a click re-requests the microphone, and a permanent denial gets the short hint, not a banner', async () => {
            const host = await createWith('denied');
            refuse('denied');

            mic(host).click();
            await settle();
            fixture.detectChanges();

            expect(voiceRecorder.start).toHaveBeenCalledTimes(1);
            expect(host.querySelector('.mic-hint')?.textContent).toContain(
                "Allow the microphone for this site in your browser's site settings, then click again."
            );
            expect(host.querySelector('.strip')).toBeNull();
            expect(fixture.componentInstance.micError()).toBeNull();

            mic(host).click();
            await settle();
            expect(voiceRecorder.start).toHaveBeenCalledTimes(2);
        });

        it('a dismissed prompt (state prompt) blocks the icon but shows no hint, since the next click asks again', async () => {
            const host = await createWith('prompt');
            refuse('denied');

            mic(host).click();
            await settle();
            fixture.detectChanges();

            expect(mic(host).classList.contains('is-blocked')).toBeTrue();
            expect(host.querySelector('.mic-hint')).toBeNull();
        });

        it('falls back to the getUserMedia error where the Permissions API is unsupported', async () => {
            const host = await createWith('unsupported');
            expect(mic(host).classList.contains('is-blocked')).toBeFalse();
            refuse('denied');

            mic(host).click();
            await settle();
            fixture.detectChanges();

            expect(mic(host).classList.contains('is-blocked')).toBeTrue();
            expect(host.querySelector('.mic-hint')).not.toBeNull();
        });

        it('survives a browser without navigator.permissions at all', () => {
            Object.defineProperty(navigator, 'permissions', { configurable: true, value: undefined });
            const host = create();

            expect(mic(host).classList.contains('is-blocked')).toBeFalse();
        });

        it('says so when there is no microphone, and when it is busy', async () => {
            const host = await createWith('granted');

            refuse('not-found');
            mic(host).click();
            await settle();
            fixture.detectChanges();
            expect(host.querySelector('.mic-hint')?.textContent).toContain('No microphone found');
            expect(mic(host).classList.contains('is-blocked')).toBeFalse();

            refuse('busy');
            mic(host).click();
            await settle();
            fixture.detectChanges();
            expect(host.querySelector('.mic-hint')?.textContent).toContain('Microphone is busy');
        });

        it('follows the browser permission when it changes in the site settings', async () => {
            const host = await createWith('denied');
            expect(mic(host).classList.contains('is-blocked')).toBeTrue();

            status.state = 'granted';
            listeners.forEach((fn) => fn());
            fixture.detectChanges();

            expect(mic(host).classList.contains('is-blocked')).toBeFalse();
        });

        it('dismisses the hint on Escape, on a click elsewhere, and by itself', fakeAsync(() => {
            const host = create();
            refuse('denied');
            const component = fixture.componentInstance;
            const show = () => {
                void component.startRecording();
                tick();
                fixture.detectChanges();
            };

            show();
            expect(host.querySelector('.mic-hint')).not.toBeNull();
            document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
            fixture.detectChanges();
            expect(host.querySelector('.mic-hint')).toBeNull();

            show();
            expect(host.querySelector('.mic-hint')).not.toBeNull();
            document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
            fixture.detectChanges();
            expect(host.querySelector('.mic-hint')).toBeNull();

            show();
            tick(7000);
            fixture.detectChanges();
            expect(host.querySelector('.mic-hint')).toBeNull();
        }));

        it('releases the recorder, the permission subscription and the hint timer on destroy', async () => {
            await createWith('denied');
            refuse('denied');
            await fixture.componentInstance.startRecording();
            voiceRecorder.forceRelease.calls.reset();

            fixture.destroy();

            expect(voiceRecorder.forceRelease).toHaveBeenCalled();
            expect(status.removeEventListener).toHaveBeenCalledWith('change', jasmine.any(Function));
        });

        it('releases the recorder after a failed start as well', async () => {
            const host = await createWith('granted');
            refuse('busy');
            voiceRecorder.forceRelease.calls.reset();

            mic(host).click();
            await settle();

            expect(voiceRecorder.forceRelease).toHaveBeenCalled();
        });

        it('still refuses to ask while editing or in a channel', async () => {
            const host = await createWith('denied');
            fixture.componentRef.setInput('editing', true);
            fixture.detectChanges();
            expect(mic(host).disabled).toBeTrue();
            await fixture.componentInstance.startRecording();
            expect(voiceRecorder.start).not.toHaveBeenCalled();

            fixture.componentRef.setInput('editing', false);
            fixture.componentRef.setInput('richContent', false);
            fixture.detectChanges();
            expect(host.querySelector('.mic-trigger')).toBeNull();
        });
    });

    describe('emoji autocomplete from :name (backlog 27)', () => {
        const HEART = '❤️';

        function area(host: HTMLElement): HTMLTextAreaElement {
            return host.querySelector('textarea') as HTMLTextAreaElement;
        }

        /** Types `value` with the caret at `caret`, then waits for the lazy dictionary and the render. */
        async function type(host: HTMLElement, value: string, caret = value.length): Promise<void> {
            const element = area(host);
            element.focus();
            element.value = value;
            element.setSelectionRange(caret, caret);
            element.dispatchEvent(new Event('input'));
            await loadEmojiSearchData();
            await new Promise((resolve) => setTimeout(resolve));
            fixture.detectChanges();
        }

        function key(host: HTMLElement, name: string, init: KeyboardEventInit = {}): KeyboardEvent {
            const event = new KeyboardEvent('keydown', { key: name, cancelable: true, bubbles: true, ...init });
            area(host).dispatchEvent(event);
            fixture.detectChanges();
            return event;
        }

        const options = (host: HTMLElement) => Array.from(host.querySelectorAll<HTMLElement>('.emoji-option'));
        const strip = (host: HTMLElement) => host.querySelector('.emoji-strip');

        it('opens a strip of at most eight emoji, preselecting the first, with names only as labels', async () => {
            const host = create();
            await type(host, ':heart');

            const items = options(host);
            expect(strip(host)?.getAttribute('role')).toBe('listbox');
            expect(items.length).toBeGreaterThan(0);
            expect(items.length).toBeLessThanOrEqual(8);
            expect(items[0].getAttribute('aria-selected')).toBe('true');
            expect(items[0].getAttribute('role')).toBe('option');
            expect(items[0].title).toBeTruthy();
            expect(items[0].getAttribute('aria-label')).toBe(items[0].title);
            expect(items[0].textContent?.trim()).toBe('');
            expect(area(host).getAttribute('aria-activedescendant')).toBe(items[0].id);
            expect(document.activeElement).toBe(area(host));
        });

        it('finds hearts from a Ukrainian query', async () => {
            const host = create();
            await type(host, ':серц');

            expect(options(host).length).toBeGreaterThan(0);
        });

        it('moves the selection with Left/Right and Up/Down, wrapping', async () => {
            const host = create();
            await type(host, ':heart');
            const count = options(host).length;

            key(host, 'ArrowRight');
            expect(options(host)[1].getAttribute('aria-selected')).toBe('true');
            expect(area(host).getAttribute('aria-activedescendant')).toBe(options(host)[1].id);
            key(host, 'ArrowLeft');
            key(host, 'ArrowLeft');
            expect(options(host)[count - 1].getAttribute('aria-selected')).toBe('true');
            key(host, 'ArrowDown');
            expect(options(host)[0].getAttribute('aria-selected')).toBe('true');
            key(host, 'ArrowUp');
            expect(options(host)[count - 1].getAttribute('aria-selected')).toBe('true');
        });

        it('Tab inserts the preselected emoji over :text, caret right after it, nothing submitted', async () => {
            const host = create();
            const spy = jasmine.createSpy('submitted');
            fixture.componentInstance.submitted.subscribe(spy);
            await type(host, 'say :heart');
            const expected = fixture.componentInstance.suggestions()[0].emoji;

            const event = key(host, 'Tab');

            const text = fixture.componentInstance.text();
            expect(event.defaultPrevented).toBeTrue();
            expect(text).toBe(`say ${expected}`);
            expect(area(host).value).toBe(text);
            expect(area(host).selectionStart).toBe(text.length);
            expect(area(host).selectionEnd).toBe(text.length);
            expect(strip(host)).toBeNull();
            expect(spy).not.toHaveBeenCalled();
            expect(recents.addEmoji).toHaveBeenCalledWith(expected);
        });

        it('inserts mid-text and leaves the caret after the emoji, not at the end', async () => {
            const host = create();
            await type(host, 'a :heart b', 8);
            const expected = fixture.componentInstance.suggestions()[0].emoji;

            key(host, 'Enter');

            expect(fixture.componentInstance.text()).toBe(`a ${expected} b`);
            expect(area(host).selectionStart).toBe(`a ${expected}`.length);
        });

        it('Enter inserts rather than sends while the strip is open', async () => {
            const host = create();
            const spy = jasmine.createSpy('submitted');
            fixture.componentInstance.submitted.subscribe(spy);
            await type(host, ':heart');

            key(host, 'Enter');

            expect(spy).not.toHaveBeenCalled();
            expect(fixture.componentInstance.text()).not.toContain(':');
        });

        it('inserts the arrow-selected emoji', async () => {
            const host = create();
            await type(host, ':heart');
            const second = fixture.componentInstance.suggestions()[1].emoji;

            key(host, 'ArrowRight');
            key(host, 'Tab');

            expect(fixture.componentInstance.text()).toBe(second);
        });

        it('Esc closes the strip and keeps the text; it stays closed until the text changes', async () => {
            const host = create();
            await type(host, ':heart');

            const event = key(host, 'Escape');

            expect(event.defaultPrevented).toBeTrue();
            expect(strip(host)).toBeNull();
            expect(fixture.componentInstance.text()).toBe(':heart');

            area(host).dispatchEvent(new KeyboardEvent('keyup', { key: 'Shift' }));
            await new Promise((resolve) => setTimeout(resolve));
            fixture.detectChanges();
            expect(strip(host)).toBeNull();

            await type(host, ':hear');
            expect(strip(host)).not.toBeNull();
        });

        it('does not capture Tab or the arrows while the strip is closed', async () => {
            const host = create();
            await type(host, 'plain text');

            expect(key(host, 'Tab').defaultPrevented).toBeFalse();
            expect(key(host, 'ArrowRight').defaultPrevented).toBeFalse();
        });

        it('leaves Shift+Tab and Shift+Enter alone even with the strip open', async () => {
            const host = create();
            await type(host, ':heart');

            expect(key(host, 'Tab', { shiftKey: true }).defaultPrevented).toBeFalse();
            expect(key(host, 'Enter', { shiftKey: true }).defaultPrevented).toBeFalse();
            expect(fixture.componentInstance.text()).toBe(':heart');
        });

        for (const text of [
            'meet at 12:30',
            ':)',
            ':-)',
            'https://example.com/x',
            'http://a.b:8080',
            'a:heart',
            ':h',
        ]) {
            it(`does not trigger on ${JSON.stringify(text)}`, async () => {
                const host = create();
                await type(host, text);

                expect(strip(host)).toBeNull();
            });
        }

        it('replaces a completed :red_heart: at once', async () => {
            const host = create();
            await type(host, 'i :red_heart:');

            expect(fixture.componentInstance.text()).toBe(`i ${HEART}`);
            expect(area(host).selectionStart).toBe(`i ${HEART}`.length);
            expect(strip(host)).toBeNull();
        });

        it('a click or tap on an option inserts it without taking focus from the box', async () => {
            const host = create();
            await type(host, ':heart');
            const expected = fixture.componentInstance.suggestions()[2].emoji;
            const target = options(host)[2];

            const down = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
            target.dispatchEvent(down);
            expect(down.defaultPrevented).toBeTrue();
            target.click();
            fixture.detectChanges();

            expect(fixture.componentInstance.text()).toBe(expected);
            expect(strip(host)).toBeNull();
            expect(document.activeElement).toBe(area(host));
        });

        it('lifts a recently used emoji to the front', async () => {
            const host = create();
            recents.emoji.set(['🫀']);
            await type(host, ':hear');

            expect(fixture.componentInstance.suggestions()[0].emoji).toBe('🫀');
        });

        for (const width of PHONE_WIDTHS) {
            it(`never scrolls sideways at ${width}px and shows only the options that fit`, async () => {
                const { host, frame } = createCompact(width);
                await type(host, ':heart');
                await new Promise((resolve) => setTimeout(resolve, 50));
                fixture.detectChanges();

                const box = strip(host) as HTMLElement;
                expect(box).not.toBeNull();
                expect(box.scrollWidth).toBeLessThanOrEqual(box.clientWidth);
                expect(getComputedStyle(box).overflowX).not.toBe('auto');
                const shown = options(host);
                expect(shown.length).toBeGreaterThanOrEqual(4);
                expect(shown.length).toBe(fixture.componentInstance.shownSuggestions().length);
                const room = box.getBoundingClientRect();
                for (const item of shown) {
                    const rect = item.getBoundingClientRect();
                    expect(rect.right).toBeLessThanOrEqual(room.right + 0.5);
                }
                expect(host.querySelector('.sr-only[aria-live]')?.textContent).toContain(`${shown.length} emoji`);
                expect(horizontalOverflow(frame, host)).toEqual([]);
            });
        }

        it('keeps the arrow keys working across the shown options only', async () => {
            const { host } = createCompact(320);
            await type(host, ':heart');
            await new Promise((resolve) => setTimeout(resolve, 50));
            fixture.detectChanges();

            const count = options(host).length;
            for (let i = 0; i < count; i++) {
                key(host, 'ArrowRight');
            }
            expect(fixture.componentInstance.activeSuggestion()).toBe(0);
            key(host, 'ArrowLeft');
            expect(fixture.componentInstance.activeSuggestion()).toBe(count - 1);
            expect(options(host)[count - 1].getAttribute('aria-selected')).toBe('true');
        });

        it('works while editing a message', async () => {
            const host = create();
            fixture.componentRef.setInput('editing', true);
            fixture.detectChanges();
            await type(host, ':heart');
            expect(strip(host)).not.toBeNull();

            key(host, 'Tab');

            expect(fixture.componentInstance.text()).not.toContain(':');
        });

        it('works in a channel, where it is only text', async () => {
            const host = create();
            fixture.componentRef.setInput('richContent', false);
            fixture.detectChanges();
            await type(host, ':heart');

            expect(strip(host)).not.toBeNull();
        });

        it('closes when the message is sent, and stays closed while sending is blocked', async () => {
            const host = create();
            await type(host, ':heart');
            expect(strip(host)).not.toBeNull();

            fixture.componentInstance.send();
            fixture.detectChanges();
            expect(strip(host)).toBeNull();

            fixture.componentRef.setInput('canSend', false);
            fixture.detectChanges();
            await type(host, ':heart');
            expect(strip(host)).toBeNull();
        });

        it('announces the number of suggestions politely', async () => {
            const host = create();
            await type(host, ':heart');

            const live = host.querySelector('[aria-live="polite"]');
            expect(live?.textContent).toContain(`${options(host).length} emoji suggestions`);
        });
    });

    describe('pre-filling an edit', () => {
        it('loads the initial text and attachment list into the composer', () => {
            const existing: MessageAttachment = {
                url: 'https://files.test/existing.png',
                name: 'existing.png',
                size: 5,
                content_type: 'image/png',
                kind: 'image',
            };

            create();
            fixture.componentRef.setInput('initialText', 'already sent text');
            fixture.componentRef.setInput('initialAttachments', [existing]);
            fixture.detectChanges();

            expect(fixture.componentInstance.text()).toBe('already sent text');
            expect(fixture.componentInstance.staged().map((s) => s.file.url)).toEqual([existing.url]);
        });
    });

    describe('poll and location entries', () => {
        const POLL = {
            question: 'Lunch?',
            options: ['Pizza', 'Sushi'],
            multiple: false,
            anonymous: false,
            closesAt: null,
        };
        const PLACE = { lat: 1, lon: 2, accuracy: null, label: null };

        function trigger(host: HTMLElement): HTMLButtonElement | null {
            return host.querySelector<HTMLButtonElement>('.more-trigger');
        }

        it('opens a menu with Poll and Location', () => {
            const host = create();
            trigger(host)!.click();
            fixture.detectChanges();

            expect(host.querySelector('.poll-item')).toBeTruthy();
            expect(host.querySelector('.location-item')).toBeTruthy();
        });

        it('is absent where polls cannot be sent (a channel)', () => {
            const host = create();
            fixture.componentRef.setInput('richContent', false);
            fixture.detectChanges();
            expect(trigger(host)).toBeNull();
        });

        const blockers: [string, () => void][] = [
            ['editing a message', () => fixture.componentRef.setInput('editing', true)],
            [
                'a read-only conversation',
                () => {
                    fixture.componentRef.setInput('canSend', false);
                    fixture.componentRef.setInput('readOnly', true);
                },
            ],
            [
                'an unverified member set',
                () => {
                    fixture.componentRef.setInput('canSend', false);
                    fixture.componentRef.setInput('blockedReason', 'Blocked.');
                },
            ],
            ['a voice recording in progress', () => voiceRecorder.recordingState.set('recording')],
        ];

        for (const [name, apply] of blockers) {
            it(`is refused during ${name}`, () => {
                const host = create();
                apply();
                fixture.detectChanges();
                const component = fixture.componentInstance;
                const polls: unknown[] = [];
                const places: unknown[] = [];
                component.pollSubmitted.subscribe((p) => polls.push(p));
                component.locationSubmitted.subscribe((p) => places.push(p));

                // The recording row replaces the normal row, so the trigger may not exist at all.
                expect(trigger(host)?.disabled ?? true).toBeTrue();
                component.toggleMore();
                expect(component.moreOpen()).toBeFalse();
                component.openDialog('poll');
                component.openDialog('location');
                expect(component.dialog()).toBeNull();

                // Even if a dialog was already open, the submit re-checks the same guard.
                expect(component.submitPoll(POLL)).toBeFalse();
                expect(component.submitLocation(PLACE)).toBeFalse();
                expect(polls).toEqual([]);
                expect(places).toEqual([]);
            });
        }

        it('a dialog opened earlier cannot submit once sending becomes blocked', () => {
            create();
            const component = fixture.componentInstance;
            component.openDialog('poll');
            expect(component.dialog()).toBe('poll');

            fixture.componentRef.setInput('canSend', false);
            fixture.detectChanges();

            expect(component.submitPoll(POLL)).toBeFalse();
            expect(component.dialog()).toBe('poll');
        });

        it('emits the poll and closes the dialog when allowed', () => {
            create();
            const component = fixture.componentInstance;
            const emitted: unknown[] = [];
            component.pollSubmitted.subscribe((p) => emitted.push(p));

            component.openDialog('poll');
            expect(component.submitPoll(POLL)).toBeTrue();

            expect(emitted).toEqual([POLL]);
            expect(component.dialog()).toBeNull();
        });

        it('emits the location when allowed', () => {
            create();
            const component = fixture.componentInstance;
            const emitted: unknown[] = [];
            component.locationSubmitted.subscribe((p) => emitted.push(p));

            component.openDialog('location');
            expect(component.submitLocation(PLACE)).toBeTrue();
            expect(emitted).toEqual([PLACE]);
        });
    });

    describe('on a touch screen (keyboard-safe picker)', () => {
        const GRIN = '😀';
        let panel: ChatPanelStoreService;

        function pretendTouch(): void {
            const real = window.matchMedia.bind(window);
            spyOn(window, 'matchMedia').and.callFake((query: string) =>
                query === '(pointer: coarse)' ? ({ matches: true } as MediaQueryList) : real(query)
            );
        }

        beforeEach(() => {
            localStorage.removeItem('chat-panel-open');
            panel = TestBed.inject(ChatPanelStoreService);
            panel.close();
        });

        afterEach(() => localStorage.removeItem('chat-panel-open'));

        it('lowers the keyboard when the picker opens, so the picker is not behind it', () => {
            pretendTouch();
            const host = create();
            const box = host.querySelector('textarea') as HTMLTextAreaElement;
            box.focus();
            expect(document.activeElement).toBe(box);

            fixture.componentInstance.togglePicker();

            expect(panel.open()).toBeTrue();
            expect(document.activeElement).not.toBe(box);
        });

        it('does not pull the keyboard back up for every emoji picked while the picker is open', () => {
            pretendTouch();
            const host = create();
            const box = host.querySelector('textarea') as HTMLTextAreaElement;
            fixture.componentInstance.togglePicker();

            expect(fixture.componentInstance.insertEmoji(GRIN)).toBeTrue();

            expect(fixture.componentInstance.text()).toBe(GRIN);
            expect(document.activeElement).not.toBe(box);
        });

        it('keeps the desktop behaviour with a mouse: the box keeps focus for the next emoji', () => {
            const host = create();
            const box = host.querySelector('textarea') as HTMLTextAreaElement;
            fixture.componentInstance.togglePicker();

            fixture.componentInstance.insertEmoji(GRIN);

            expect(document.activeElement).toBe(box);
        });
    });
    describe('phone layout', () => {
        const WIDTHS = [320, 390, 412];

        const box = (el: Element) => el.getBoundingClientRect();

        for (const width of WIDTHS) {
            describe(`at ${width}px`, () => {
                it('is one field across the width with the emoji button inside it on the left and the paperclip on the right', () => {
                    const { host } = createCompact(width);
                    const row = box(host.querySelector('.row')!);
                    const emoji = box(host.querySelector('.emoji-trigger')!);
                    const area = box(host.querySelector('textarea')!);
                    const attach = box(host.querySelector('.attach-trigger')!);
                    const action = box(host.querySelector('.mic-trigger')!);

                    expect(emoji.right).toBeLessThanOrEqual(area.left + 1);
                    expect(area.right).toBeLessThanOrEqual(attach.left + 1);
                    expect(attach.right).toBeLessThanOrEqual(action.left);
                    // The action button is the outermost thing on the right; the field fills the rest.
                    expect(row.right - action.right).toBeLessThanOrEqual(1); // the row's transparent 1px border
                    expect(action.left - attach.right).toBeGreaterThanOrEqual(8);
                    expect(emoji.left - row.left).toBeLessThan(8);
                });

                it('keeps every control a finger-sized target and the field 48 to 56px tall', () => {
                    const { host } = createCompact(width);
                    for (const selector of ['.emoji-trigger', '.attach-trigger', '.mic-trigger']) {
                        const rect = box(host.querySelector(selector)!);
                        expect(rect.width).withContext(selector).toBeGreaterThanOrEqual(44);
                        expect(rect.height).withContext(selector).toBeGreaterThanOrEqual(44);
                    }
                    const area = box(host.querySelector('textarea')!);
                    expect(area.height).toBeGreaterThanOrEqual(48);
                    expect(area.height).toBeLessThanOrEqual(56);
                    const field = getComputedStyle(host.querySelector('.row')!, '::before');
                    expect(parseFloat(field.height)).toBeGreaterThanOrEqual(48);
                });

                it('uses a 16px font so iOS does not zoom in', () => {
                    const { host } = createCompact(width);
                    const size = parseFloat(getComputedStyle(host.querySelector('textarea')!).fontSize);
                    expect(size).toBeGreaterThanOrEqual(16);
                });

                it('has no separate plus button and no hard border on the panel', () => {
                    const { host } = createCompact(width);
                    expect(host.querySelector('.more-trigger')).toBeNull();
                    expect(getComputedStyle(host).borderTopWidth).toBe('0px');
                    expect(getComputedStyle(host).backgroundColor).toBe('rgba(0, 0, 0, 0)');
                });

                it('does not overflow the screen with a staged file and text', () => {
                    const { host, frame } = createCompact(width);
                    fixture.componentInstance.text.set('hello');
                    fixture.componentInstance.staged.set([{ file: { ...uploaded(), kind: 'file' }, previewUrl: null }]);
                    fixture.detectChanges();
                    expect(host.scrollWidth).toBeLessThanOrEqual(frame.window.innerWidth);
                    expect(box(host.querySelector('.send')!).right).toBeLessThanOrEqual(frame.window.innerWidth);
                });
            });
        }

        it('swaps the microphone for Send in the same slot once there is text', () => {
            const { host } = createCompact(390);
            const mic = box(host.querySelector('.mic-trigger')!);

            fixture.componentInstance.text.set('hi');
            fixture.detectChanges();

            expect(host.querySelector('.mic-trigger')).toBeNull();
            const send = box(host.querySelector('.send')!);
            expect(send.left).toBeCloseTo(mic.left, 0);
            expect(send.top).toBeCloseTo(mic.top, 0);
            expect(send.width).toBeCloseTo(mic.width, 0);

            fixture.componentInstance.text.set('');
            fixture.detectChanges();
            expect(host.querySelector('.send')).toBeNull();
            expect(host.querySelector('.mic-trigger')).not.toBeNull();
        });

        it('keeps the blocked microphone state: the MicOff icon and the retry label', () => {
            const { host } = createCompact(390);
            fixture.componentInstance.micPermission.set('denied');
            fixture.detectChanges();

            const mic = host.querySelector('.mic-trigger')!;
            expect(mic.classList.contains('is-blocked')).toBeTrue();
            expect(mic.getAttribute('aria-label')).toContain('blocked');
        });

        it('grows with the text up to six lines and then scrolls', () => {
            const { host } = createCompact(390);
            const area = host.querySelector('textarea') as HTMLTextAreaElement;
            const oneLine = box(area).height;

            area.value = 'a\nb\nc';
            area.dispatchEvent(new Event('input'));
            const threeLines = box(area).height;
            expect(threeLines).toBeGreaterThan(oneLine);

            area.value = Array.from({ length: 20 }, (_, i) => `line ${i}`).join('\n');
            area.dispatchEvent(new Event('input'));
            const capped = box(area).height;
            expect(capped).toBeGreaterThan(threeLines);
            expect(capped).toBeLessThanOrEqual(173);
            expect(area.scrollHeight).toBeGreaterThan(area.clientHeight);

            // The field background follows the textarea and the buttons stay on its last line.
            const field = parseFloat(getComputedStyle(host.querySelector('.row')!, '::before').height);
            expect(field).toBeCloseTo(capped, 0);
            expect(box(host.querySelector('.mic-trigger')!).bottom).toBeCloseTo(box(area).bottom, 0);
        });

        describe('attachment menu', () => {
            const menu = (host: HTMLElement) => host.querySelector('.attach-menu');

            it('folds file, poll and location into the paperclip', () => {
                const { host } = createCompact(390);
                host.querySelector<HTMLButtonElement>('.attach-trigger')!.click();
                fixture.detectChanges();

                expect(menu(host)).not.toBeNull();
                expect(host.querySelector('.file-item')).not.toBeNull();
                expect(host.querySelector('.poll-item')).not.toBeNull();
                expect(host.querySelector('.location-item')).not.toBeNull();
                expect(isShown(menu(host))).toBeTrue();
            });

            it('File opens the picker and closes the menu', () => {
                const { host } = createCompact(390);
                const input = host.querySelector<HTMLInputElement>('input[type="file"]')!;
                const click = spyOn(input, 'click');
                host.querySelector<HTMLButtonElement>('.attach-trigger')!.click();
                fixture.detectChanges();
                host.querySelector<HTMLButtonElement>('.file-item')!.click();
                fixture.detectChanges();

                expect(click).toHaveBeenCalled();
                expect(menu(host)).toBeNull();
            });

            it('Poll opens the poll dialog', () => {
                const { host } = createCompact(390);
                host.querySelector<HTMLButtonElement>('.attach-trigger')!.click();
                fixture.detectChanges();
                host.querySelector<HTMLButtonElement>('.poll-item')!.click();
                fixture.detectChanges();

                expect(fixture.componentInstance.dialog()).toBe('poll');
                expect(menu(host)).toBeNull();
            });

            it('while editing: poll and location are refused, emoji and mic are disabled, a file can still be added', () => {
                const { host } = createCompact(390);
                fixture.componentRef.setInput('editing', true);
                fixture.detectChanges();
                host.querySelector<HTMLButtonElement>('.attach-trigger')!.click();
                fixture.detectChanges();

                expect(host.querySelector<HTMLButtonElement>('.poll-item')!.disabled).toBeTrue();
                expect(host.querySelector<HTMLButtonElement>('.location-item')!.disabled).toBeTrue();
                expect(host.querySelector<HTMLButtonElement>('.file-item')!.disabled).toBeFalse();
                expect(host.querySelector<HTMLButtonElement>('.emoji-trigger')!.disabled).toBeTrue();
                expect(host.querySelector<HTMLButtonElement>('.mic-trigger')!.disabled).toBeTrue();

                fixture.componentInstance.openDialog('poll');
                expect(fixture.componentInstance.dialog()).toBeNull();
            });

            it('is refused while sending is blocked', () => {
                const { host } = createCompact(390);
                fixture.componentRef.setInput('canSend', false);
                fixture.detectChanges();

                expect(host.querySelector<HTMLButtonElement>('.attach-trigger')!.disabled).toBeTrue();
                fixture.componentInstance.onAttachClick();
                expect(fixture.componentInstance.attachOpen()).toBeFalse();
            });

            it('closes on a tap elsewhere and on Escape', () => {
                const { host } = createCompact(390);
                host.querySelector<HTMLButtonElement>('.attach-trigger')!.click();
                fixture.detectChanges();
                document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
                fixture.detectChanges();
                expect(menu(host)).toBeNull();

                host.querySelector<HTMLButtonElement>('.attach-trigger')!.click();
                fixture.detectChanges();
                fixture.componentInstance.onDocumentEscape();
                fixture.detectChanges();
                expect(menu(host)).toBeNull();
            });

            it('is absent in a channel: no paperclip, no microphone', () => {
                const { host } = createCompact(390);
                fixture.componentRef.setInput('richContent', false);
                fixture.detectChanges();

                expect(host.querySelector('.attach-trigger')).toBeNull();
                expect(host.querySelector('.mic-trigger')).toBeNull();
                expect(host.querySelector('.more-trigger')).toBeNull();
            });
        });

        it('replaces the field with the timer, discard and send while recording', () => {
            const { host } = createCompact(390);
            voiceRecorder.recordingState.set('recording');
            fixture.detectChanges();

            expect(host.querySelector('textarea')).toBeNull();
            expect(host.querySelector('.recording-indicator')).not.toBeNull();
            const discard = box(host.querySelector('.recording-row .side')!);
            const send = box(host.querySelector('.recording-row .send')!);
            expect(discard.width).toBeGreaterThanOrEqual(44);
            expect(send.width).toBeGreaterThanOrEqual(44);
            expect(box(host.querySelector('.recording-row')!).right - send.right).toBeLessThanOrEqual(1);
        });

        it('keeps the desktop layout untouched when not compact', () => {
            const host = create();
            expect(host.classList.contains('is-compact')).toBeFalse();
            expect(host.querySelector('.more-trigger')).not.toBeNull();
            host.querySelector<HTMLButtonElement>('.attach-trigger')!.click();
            fixture.detectChanges();
            expect(host.querySelector('.attach-menu')).toBeNull();
        });
    });
    describe('no horizontal overflow on a phone', () => {
        for (const width of PHONE_WIDTHS) {
            it(`resting composer at ${width}px`, () => {
                const { host, frame } = createCompact(width);
                expect(horizontalOverflow(frame, host)).toEqual([]);
            });

            it(`with the attach menu open at ${width}px`, async () => {
                const { host, frame } = createCompact(width);
                host.querySelector<HTMLButtonElement>('.attach-trigger')?.click();
                fixture.detectChanges();
                await fixture.whenStable();
                expect(horizontalOverflow(frame, host)).toEqual([]);
            });
        }
    });
});
