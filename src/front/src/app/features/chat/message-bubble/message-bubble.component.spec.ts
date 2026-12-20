import { ComponentFixture, fakeAsync, TestBed, tick } from '@angular/core/testing';

import { encryptAttachment } from '../../../core/crypto/attachment-crypto';
import { MessageAttachment } from '../../../core/models/crypto.model';
import { AttachmentBatchService } from '../../../core/services/attachment-batch.service';
import { ChatApiService } from '../../../core/services/chat-api.service';
import { DirectoryService } from '../../../core/services/directory.service';
import { DecryptedMessage, DecryptStatus } from '../../../core/services/message.service';
import { SessionService } from '../../../core/services/session.service';
import { mountInFrame, NarrowFrame } from '../../../testing/narrow-frame';
import { MediaViewerService } from '../media-viewer/media-viewer.service';
import { MessageBubbleComponent } from './message-bubble.component';

const CHAT_ID = 'a0000000-0000-4000-8000-000000000001';
const SENDER_ID = 'bbbbbbbb-0000-4000-8000-000000000002';

/** `docs/ui-states.md`'s grace period before a fresh `no_key` explains itself. */
const NO_KEY_GRACE_MS = 1500;

function buildMessage(overrides: Partial<DecryptedMessage> = {}): DecryptedMessage {
    return {
        id: 'msg-1',
        chatId: CHAT_ID,
        senderId: SENDER_ID,
        createdAt: '2024-01-01T00:00:00Z',
        text: 'hello',
        status: 'ok',
        isEdited: false,
        replyToId: null,
        forwardedFrom: null,
        attachments: [],
        senderVerified: false,
        reactions: [],
        isPinned: false,
        ...overrides,
    };
}

function buildAttachment(overrides: Partial<MessageAttachment> = {}): MessageAttachment {
    return {
        url: 'https://files.test/attachment-1',
        name: 'photo.png',
        size: 1024,
        content_type: 'image/png',
        kind: 'image',
        ...overrides,
    };
}

describe('MessageBubbleComponent', () => {
    let fixture: ComponentFixture<MessageBubbleComponent>;

    function create(message: DecryptedMessage): HTMLElement {
        fixture = TestBed.createComponent(MessageBubbleComponent);
        fixture.componentRef.setInput('message', message);
        fixture.detectChanges();
        return fixture.nativeElement as HTMLElement;
    }

    beforeEach(async () => {
        const directory = jasmine.createSpyObj<DirectoryService>('DirectoryService', ['isMe', 'lookup']);
        directory.isMe.and.returnValue(false);
        directory.lookup.and.returnValue({
            userId: SENDER_ID,
            name: 'Alice',
            username: 'alice',
            avatarUrl: null,
            resolved: true,
        });

        const chatApi = jasmine.createSpyObj<ChatApiService>('ChatApiService', ['attachmentUrl']);
        chatApi.attachmentUrl.and.returnValue('https://api.test/files/attachments/chat/key');

        const attachmentBatch = jasmine.createSpyObj<AttachmentBatchService>('AttachmentBatchService', ['fetch']);
        attachmentBatch.fetch.and.returnValue(new Promise<ArrayBuffer>(() => undefined));

        await TestBed.configureTestingModule({
            imports: [MessageBubbleComponent],
            providers: [
                { provide: DirectoryService, useValue: directory },
                { provide: ChatApiService, useValue: chatApi },
                { provide: AttachmentBatchService, useValue: attachmentBatch },
                { provide: SessionService, useValue: { user: () => ({ id: 'me' }) } },
            ],
        }).compileComponents();
    });

    // TestBed hosts each fixture in a `<div id="rootN">` and, at teardown, removes only elements whose id
    // still starts with "root". The bubble's `[attr.id]` host binding renames that div to `msg-<id>`, so
    // without this every fixture would stay in <body> for the rest of the run, pushing anything a later
    // spec lays out in normal flow thousands of pixels below the viewport.
    afterEach(() => {
        document.querySelectorAll('body > app-message-bubble, body > div[id^="msg-"]').forEach((el) => el.remove());
    });

    describe('appearance custom properties', () => {
        it('uses --bubble-own-bg on an outgoing bubble', () => {
            (TestBed.inject(DirectoryService).isMe as jasmine.Spy).and.returnValue(true);
            const host = create(buildMessage());
            host.style.setProperty('--bubble-own-bg', '#123456');
            host.style.setProperty('--bubble-own-fg', '#ffffff');

            const style = getComputedStyle(host.querySelector('.bubble') as HTMLElement);
            expect(style.backgroundColor).toBe('rgb(18, 52, 86)');
        });

        it('uses --bubble-other-bg on an incoming bubble and falls back without it', () => {
            const host = create(buildMessage());
            const bubble = host.querySelector('.bubble') as HTMLElement;
            const before = getComputedStyle(bubble).backgroundColor;

            host.style.setProperty('--bubble-other-bg', '#654321');
            expect(getComputedStyle(bubble).backgroundColor).toBe('rgb(101, 67, 33)');
            host.style.removeProperty('--bubble-other-bg');
            expect(getComputedStyle(bubble).backgroundColor).toBe(before);
        });

        it('derives the in-bubble accent from the own-bubble variables, and falls back without them', () => {
            (TestBed.inject(DirectoryService).isMe as jasmine.Spy).and.returnValue(true);
            const host = create(buildMessage());
            const bubble = host.querySelector('.bubble') as HTMLElement;

            host.style.setProperty('--bubble-own-accent', '#ffffff');
            host.style.setProperty('--bubble-own-accent-fg', '#ef4444');
            host.style.setProperty('--bubble-own-fg-muted', '#eeeeee');
            const style = getComputedStyle(bubble);
            expect(style.getPropertyValue('--bubble-accent').trim()).toBe('#ffffff');
            expect(style.getPropertyValue('--bubble-accent-fg').trim()).toBe('#ef4444');
            expect(style.getPropertyValue('--bubble-muted').trim()).toBe('#eeeeee');
        });

        it('draws the in-bubble time and ticks from the bubble palette so they follow a custom bubble colour', () => {
            const host = create(buildMessage());
            const stamp = host.querySelector('.bubble .stamp') as HTMLElement;
            expect(stamp).not.toBeNull();
            const before = getComputedStyle(stamp).color;
            host.style.setProperty('--bubble-other-fg-muted', '#123456');
            expect(getComputedStyle(stamp).color).toBe('rgb(18, 52, 86)');
            host.style.removeProperty('--bubble-other-fg-muted');
            expect(getComputedStyle(stamp).color).toBe(before);
        });

        it('draws time and ticks from --chat-meta-fg where there is no bubble to hold them (a bare sticker)', () => {
            const host = create(
                buildMessage({ text: '', attachments: [buildAttachment({ kind: 'sticker', content_type: 'image/webp' })] })
            );
            const meta = host.querySelector('.meta') as HTMLElement;
            expect(host.querySelector('.stamp')).toBeNull();
            const before = getComputedStyle(meta).color;
            host.style.setProperty('--chat-meta-fg', '#123456');
            expect(getComputedStyle(meta).color).toBe('rgb(18, 52, 86)');
            host.style.removeProperty('--chat-meta-fg');
            expect(getComputedStyle(meta).color).toBe(before);
        });

        it('scales message text with --chat-font-scale', () => {
            const host = create(buildMessage());
            const text = host.querySelector('.text') as HTMLElement;
            const base = parseFloat(getComputedStyle(text).fontSize);

            host.style.setProperty('--chat-font-scale', '2');
            expect(parseFloat(getComputedStyle(text).fontSize)).toBeCloseTo(base * 2, 1);
        });
    });

    describe('per-status rendering — docs/ui-states.md "Message-level states"', () => {
        it('ok: renders the plaintext with no status icon or warning detail', () => {
            const host = create(buildMessage({ status: 'ok', text: 'hi there' }));

            expect(host.querySelector('.text')?.textContent).toContain('hi there');
            expect(host.querySelector('.status-icon')).toBeNull();
            expect(host.querySelector('.detail')).toBeNull();
        });

        it('no_key: during the grace period shows a quiet settling state, not the error-shaped explanation', fakeAsync(() => {
            const host = create(buildMessage({ status: 'no_key', text: null }));
            tick();
            fixture.detectChanges();

            expect(host.querySelector('.is-placeholder')?.textContent).toContain('Decrypting…');
            expect(host.textContent).not.toContain('Not readable on this device yet');
        }));

        it('no_key: explains itself only once the grace period elapses, and never shows it as an error', fakeAsync(() => {
            const host = create(buildMessage({ status: 'no_key', text: null }));
            tick(NO_KEY_GRACE_MS);
            fixture.detectChanges();

            expect(host.textContent).toContain('Not readable on this device yet');
            expect(host.textContent).toContain('may no longer be available');
            expect(host.textContent).not.toContain('usually resolves on its own');
            expect(fixture.componentInstance.view().tone).toBe('pending');
        }));

        it('unverified: flags a signature failure without hiding the content as if it were ordinary text', () => {
            const host = create(buildMessage({ status: 'unverified', text: 'forged?' }));

            expect(host.querySelector('.text')?.textContent).toContain('forged?');
            expect(host.textContent).toContain('did not verify');
            expect(fixture.componentInstance.view().tone).toBe('warn');
        });

        it('failed: shows an explicit placeholder rather than a blank message', () => {
            const host = create(buildMessage({ status: 'failed', text: null }));

            expect(host.querySelector('.is-placeholder')?.textContent).toContain('Could not be decrypted');
            expect(fixture.componentInstance.view().tone).toBe('danger');
        });

        it('plaintext: carries no lock affordance — showBroadcastMark is the signed-not-encrypted mark instead', () => {
            create(buildMessage({ status: 'plaintext', text: 'public post' }));

            expect(fixture.componentInstance.showBroadcastMark()).toBe(true);
            expect(fixture.componentInstance.view().icon).toBeNull();
        });

        it('legacy: reads as permanently unreadable, never as a loading state', () => {
            const host = create(buildMessage({ status: 'legacy', text: null }));

            expect(host.querySelector('.is-placeholder')?.textContent).toContain('Permanently unreadable');
            expect(host.textContent).not.toContain('Decrypting');
            expect(fixture.componentInstance.view().tone).toBe('inert');
        });
    });

    describe('forwarded-from attribution', () => {
        const origin = { user_id: 'orig-user-1', created_at: '2024-01-01T00:00:00Z' };
        const label = (host: HTMLElement) => host.querySelector('.forwarded strong, p strong')?.textContent?.trim();

        it('names the original author when this client can resolve them', () => {
            const host = create(buildMessage({ forwardedFrom: origin }));
            expect(host.textContent).toContain('Forwarded from');
            expect(label(host)).toBe('Alice');
        });

        it('says "a member" for an author nobody here can name, never a raw id', () => {
            (TestBed.inject(DirectoryService).lookup as jasmine.Spy).and.returnValue({
                userId: origin.user_id,
                name: 'Member orig-use',
                username: null,
                avatarUrl: null,
                resolved: false,
            });
            const host = create(buildMessage({ forwardedFrom: origin }));

            expect(label(host)).toBe('a member');
            expect(host.querySelector('.forwarded')?.textContent).not.toContain('Member orig-use');
        });
    });

    describe('bubble corners follow --bubble-radius', () => {
        for (const own of [false, true]) {
            it(`${own ? 'own' : 'other'}: every corner is square at radius 0`, () => {
                (TestBed.inject(DirectoryService).isMe as jasmine.Spy).and.returnValue(own);
                const host = create(buildMessage());
                document.body.appendChild(host);
                host.style.setProperty('--bubble-radius', '0px');
                const style = getComputedStyle(host.querySelector('.bubble') as HTMLElement);
                for (const corner of ['TopLeft', 'TopRight', 'BottomLeft', 'BottomRight']) {
                    expect(
                        parseFloat(
                            style.getPropertyValue(
                                `border-${corner.replace(/([a-z])([A-Z])/, '$1-$2').toLowerCase()}-radius`
                            )
                        )
                    ).toBe(0);
                }
                host.remove();
            });
        }

        it('keeps the tail corner no larger than the chosen radius', () => {
            (TestBed.inject(DirectoryService).isMe as jasmine.Spy).and.returnValue(false);
            const host = create(buildMessage());
            document.body.appendChild(host);
            host.style.setProperty('--bubble-radius', '3px');
            const style = getComputedStyle(host.querySelector('.bubble') as HTMLElement);
            expect(parseFloat(style.borderTopLeftRadius)).toBeLessThanOrEqual(3);
            host.remove();
        });
    });

    describe('broadcast (channel) layout', () => {
        it('left-aligns my own post, with the meta row hugging the left edge', () => {
            (TestBed.inject(DirectoryService).isMe as jasmine.Spy).and.returnValue(true);
            fixture = TestBed.createComponent(MessageBubbleComponent);
            fixture.componentRef.setInput('message', buildMessage());
            fixture.componentRef.setInput('broadcast', true);
            fixture.detectChanges();
            const host = fixture.nativeElement as HTMLElement;
            document.body.appendChild(host);
            host.style.display = 'block';
            host.style.width = '900px';
            expect(getComputedStyle(host).justifyContent).toBe('normal');
            const bubble = (host.querySelector('.bubble') as HTMLElement).getBoundingClientRect();
            expect(bubble.left - host.getBoundingClientRect().left).toBeLessThan(200);
            const left = (selector: string) =>
                (host.querySelector(selector) as HTMLElement).getBoundingClientRect().left;
            expect(host.querySelector('.bubble-row > .who')).not.toBeNull();
            const canHover = window.matchMedia('(hover: hover)').matches;
            if (canHover) {
                expect(left('.stamp .time')).toBeLessThan(left('.react-trigger'));
                expect(left('.react-trigger')).toBeLessThan(left('.meta .action'));
            }
            host.remove();
            if (!canHover) pending('needs a hover-capable pointer: controls sit in the row under (hover: none)');
        });

        it('keeps my own post in my own bubble colour', () => {
            (TestBed.inject(DirectoryService).isMe as jasmine.Spy).and.returnValue(true);
            fixture = TestBed.createComponent(MessageBubbleComponent);
            fixture.componentRef.setInput('message', buildMessage());
            fixture.componentRef.setInput('broadcast', true);
            fixture.detectChanges();
            const host = fixture.nativeElement as HTMLElement;
            host.style.setProperty('--bubble-own-bg', '#123456');
            expect(getComputedStyle(host.querySelector('.bubble') as HTMLElement).backgroundColor).toBe(
                'rgb(18, 52, 86)'
            );
        });

        it('says so instead of rendering an empty bubble for a post with nothing to show', () => {
            const host = create(buildMessage({ status: 'plaintext', text: '', attachments: [] }));
            expect(host.querySelector('.empty-post')?.textContent).toContain('no text or attachment');
        });

        it('shows no placeholder for a post that has text', () => {
            const host = create(buildMessage({ status: 'plaintext', text: 'hello' }));
            expect(host.querySelector('.empty-post')).toBeNull();
        });
    });

    describe('media bubbles', () => {
        const image = (extra: Partial<MessageAttachment> = {}) =>
            buildAttachment({ kind: 'image', content_type: 'image/png', ...extra });

        it('a plain picture is the bubble: no padding or background, time overlaid on it', () => {
            const host = create(buildMessage({ status: 'ok', text: '', attachments: [image()] }));
            document.body.appendChild(host);
            const bubble = host.querySelector('.bubble') as HTMLElement;
            expect(bubble.classList.contains('is-media-only')).toBeTrue();
            const style = getComputedStyle(bubble);
            expect(style.paddingTop).toBe('0px');
            expect(style.backgroundColor).toBe('rgba(0, 0, 0, 0)');
            expect(host.querySelector('.media-time')?.textContent).toContain(fixture.componentInstance.time());
            expect(getComputedStyle(host.querySelector('.meta .time') as HTMLElement).display).toBe('none');
            host.remove();
        });

        it('a captioned picture runs edge to edge on top and keeps the bubble colour for the caption strip', () => {
            const host = create(buildMessage({ status: 'ok', text: 'look at this', attachments: [image()] }));
            document.body.appendChild(host);
            const bubble = host.querySelector('.bubble') as HTMLElement;
            expect(bubble.classList.contains('is-media-captioned')).toBeTrue();
            expect(getComputedStyle(bubble).paddingLeft).toBe('0px');
            expect(host.querySelector('.media-time')).toBeNull();
            const text = host.querySelector('.text') as HTMLElement;
            expect(parseFloat(getComputedStyle(text).paddingLeft)).toBeGreaterThan(0);
            const media = (host.querySelector('.attachments') as HTMLElement).getBoundingClientRect();
            expect(media.top).toBeLessThanOrEqual(text.getBoundingClientRect().top);
            host.remove();
        });

        it('keeps the ordinary padded bubble for text, files and voice', () => {
            for (const attachments of [[], [buildAttachment({ kind: 'file' })], [buildAttachment({ kind: 'audio' })]]) {
                const host = create(
                    buildMessage({ status: 'ok', text: attachments.length ? '' : 'hello', attachments })
                );
                const bubble = host.querySelector('.bubble') as HTMLElement;
                expect(bubble.classList.contains('is-media-only')).toBeFalse();
                expect(bubble.classList.contains('is-media-captioned')).toBeFalse();
            }
        });

        it('reserves the picture box when the size is known', () => {
            const host = create(
                buildMessage({ status: 'ok', text: '', attachments: [image({ width: 800, height: 400 })] })
            );
            expect((host.querySelector('.media-tile') as HTMLElement).style.aspectRatio).toContain('800 / 400');
        });
    });

    describe('picture tiles', () => {
        it('gets a white backing for transparent formats only', () => {
            const png = create(
                buildMessage({
                    status: 'ok',
                    text: '',
                    attachments: [buildAttachment({ kind: 'image', content_type: 'image/png' })],
                })
            );
            expect(png.querySelector('.media-tile')?.classList.contains('has-alpha')).toBeTrue();
            const jpeg = create(
                buildMessage({
                    status: 'ok',
                    text: '',
                    attachments: [buildAttachment({ kind: 'image', content_type: 'image/jpeg' })],
                })
            );
            expect(jpeg.querySelector('.media-tile')?.classList.contains('has-alpha')).toBeFalse();
        });

        it('treats whitespace-only text as no caption, so the picture is still the whole bubble', () => {
            const host = create(
                buildMessage({ status: 'ok', text: '  ', attachments: [buildAttachment({ kind: 'image' })] })
            );
            expect(host.querySelector('.bubble')?.classList.contains('is-media-only')).toBeTrue();
        });

        it('takes the natural ratio of the decoded picture when the sender gave no size', () => {
            const host = create(
                buildMessage({ status: 'ok', text: '', attachments: [buildAttachment({ kind: 'image' })] })
            );
            fixture.componentInstance.onImageLoad({ url: buildAttachment({ kind: 'image' }).url }, {
                target: { naturalWidth: 300, naturalHeight: 300 },
            } as unknown as Event);
            fixture.detectChanges();
            expect(fixture.componentInstance.aspectOf(buildAttachment({ kind: 'image' }))).toBe('300 / 300');
            expect(host.querySelector('.media-tile')).not.toBeNull();
        });
    });

    describe('transparent picture with an unhelpful declared type', () => {
        it('gets the white backing from the file name or the decrypted bytes, and the bubble stays transparent', () => {
            // What an encrypted upload is recorded as by the server: no hint about the picture inside.
            const file = buildAttachment({
                kind: 'image',
                content_type: 'application/octet-stream',
                name: 'circle.png',
            });
            const host = create(buildMessage({ status: 'ok', text: '', attachments: [file] }));
            document.body.appendChild(host);
            fixture.componentInstance.mediaState.set(
                new Map([[file.url, { status: 'ready' as const, objectUrl: 'blob:x' }]])
            );
            fixture.detectChanges();
            const tile = host.querySelector('.media-tile') as HTMLElement;
            expect(tile.classList.contains('has-alpha')).toBeTrue();
            expect(getComputedStyle(tile).backgroundColor).toBe('rgb(255, 255, 255)');
            const bubble = host.querySelector('.bubble') as HTMLElement;
            expect(bubble.classList.contains('is-media-only')).toBeTrue();
            expect(getComputedStyle(bubble).backgroundColor).toBe('rgba(0, 0, 0, 0)');
            expect(getComputedStyle(bubble).paddingLeft).toBe('0px');
            host.remove();
        });

        it('uses the sniffed type when the name gives nothing away', () => {
            const file = buildAttachment({ kind: 'image', content_type: 'application/octet-stream', name: 'blob' });
            const host = create(buildMessage({ status: 'ok', text: '', attachments: [file] }));
            fixture.componentInstance.mediaState.set(
                new Map([[file.url, { status: 'ready' as const, objectUrl: 'blob:x', mime: 'image/png' }]])
            );
            fixture.detectChanges();
            expect(host.querySelector('.media-tile')?.classList.contains('has-alpha')).toBeTrue();
        });

        it('keeps JPEG on the plain tile', () => {
            const file = buildAttachment({
                kind: 'image',
                content_type: 'application/octet-stream',
                name: 'photo.jpg',
            });
            const host = create(buildMessage({ status: 'ok', text: '', attachments: [file] }));
            expect(host.querySelector('.media-tile')?.classList.contains('has-alpha')).toBeFalse();
        });
    });

    describe('opening the viewer', () => {
        it('a decrypted picture is a labelled button that opens the viewer on click and Enter', () => {
            const host = create(
                buildMessage({ status: 'ok', text: '', attachments: [buildAttachment({ kind: 'image' })] })
            );
            const url = buildAttachment({ kind: 'image' }).url;
            fixture.componentInstance.mediaState.set(new Map([[url, { status: 'ready', objectUrl: 'blob:abc' }]]));
            fixture.detectChanges();
            const tile = host.querySelector('.media-tile') as HTMLElement;
            expect(tile.getAttribute('role')).toBe('button');
            expect(tile.getAttribute('aria-label')).toBe('Open image');
            expect(tile.tabIndex).toBe(0);
            const viewer = TestBed.inject(MediaViewerService);
            tile.click();
            expect(viewer.current()?.key).toBe(url);
            viewer.close();
            tile.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
            expect(viewer.current()?.key).toBe(url);
        });

        it('does not open while it is still decrypting', () => {
            const host = create(
                buildMessage({ status: 'ok', text: '', attachments: [buildAttachment({ kind: 'image' })] })
            );
            (host.querySelector('.media-tile') as HTMLElement).click();
            expect(TestBed.inject(MediaViewerService).current()).toBeNull();
        });
    });

    describe('avatar alignment', () => {
        it('shares a row with the bubble and lines its bottom edge up with the bubble, at any font scale', () => {
            (TestBed.inject(DirectoryService).isMe as jasmine.Spy).and.returnValue(false);
            for (const scale of ['1', '1.6']) {
                const host = create(
                    buildMessage({ reactions: [{ emoji: '👍', user_id: 'u9', created_at: '2024-01-01T00:00:00Z' }] })
                );
                document.body.appendChild(host);
                host.style.setProperty('--chat-font-scale', scale);
                const row = host.querySelector('.bubble-row') as HTMLElement;
                const avatar = host.querySelector('.bubble-row > .who') as HTMLElement;
                const bubble = host.querySelector('.bubble-row > .bubble') as HTMLElement;
                expect(row).not.toBeNull();
                expect(avatar).not.toBeNull();
                expect(bubble).not.toBeNull();
                expect(
                    Math.abs(avatar.getBoundingClientRect().bottom - bubble.getBoundingClientRect().bottom)
                ).toBeLessThanOrEqual(1);
                host.remove();
            }
        });
    });

    describe('voice message layout', () => {
        it('keeps the audio row above the in-bubble time and its play button level with its duration, at any font scale', () => {
            for (const owner of [false, true]) {
                (TestBed.inject(DirectoryService).isMe as jasmine.Spy).and.returnValue(owner);
                for (const scale of ['1', '1.6']) {
                    const host = create(
                        buildMessage({
                            status: 'ok',
                            text: '',
                            attachments: [buildAttachment({ kind: 'audio', duration_ms: 4000 })],
                        })
                    );
                    document.body.appendChild(host);
                    host.style.setProperty('--chat-font-scale', scale);
                    const bubble = (host.querySelector('.bubble') as HTMLElement).getBoundingClientRect();
                    const play = (host.querySelector('.audio-play') as HTMLElement).getBoundingClientRect();
                    const time = (host.querySelector('.audio-time') as HTMLElement).getBoundingClientRect();
                    // The time now sits inside the bubble, under the row, so the row is no longer centred
                    // in the bubble; it must sit above the time line, inside the bubble's top padding, with
                    // the same bottom padding as an ordinary bubble.
                    const stamp = (host.querySelector('.stamp') as HTMLElement).getBoundingClientRect();
                    const above = play.top - bubble.top;
                    const below = bubble.bottom - stamp.bottom;
                    expect(above).toBeGreaterThan(0);
                    expect(below).toBeGreaterThan(0);
                    expect(above - below).toBeLessThanOrEqual(8);
                    expect(play.bottom).toBeLessThanOrEqual(stamp.top + 1);
                    expect(Math.abs(time.top + time.height / 2 - (play.top + play.height / 2))).toBeLessThanOrEqual(1);
                    host.remove();
                }
            }
        });
    });

    describe('a voice message through its life (backlog 40)', () => {
        const VOICE_URL = 'https://files.test/voice.webm';

        function batch(): jasmine.SpyObj<AttachmentBatchService> {
            return TestBed.inject(AttachmentBatchService) as jasmine.SpyObj<AttachmentBatchService>;
        }

        async function settle(): Promise<void> {
            for (let i = 0; i < 10; i += 1) {
                await new Promise((resolve) => setTimeout(resolve));
            }
            fixture.detectChanges();
        }

        function voice(key: Uint8Array): DecryptedMessage {
            return buildMessage({
                text: '',
                attachments: [
                    buildAttachment({
                        kind: 'audio',
                        url: VOICE_URL,
                        name: 'voice-message.webm',
                        content_type: 'audio/webm',
                        duration_ms: 2000,
                        decryptionKey: key,
                    }),
                ],
            });
        }

        function createWithDelivery(message: DecryptedMessage, delivery: 'sent' | 'sending' | 'failed'): HTMLElement {
            fixture = TestBed.createComponent(MessageBubbleComponent);
            fixture.componentRef.setInput('message', message);
            fixture.componentRef.setInput('delivery', delivery);
            fixture.detectChanges();
            return fixture.nativeElement as HTMLElement;
        }

        it('does not ask the server for a voice note it has not accepted, and shows no error', async () => {
            const host = createWithDelivery(voice(crypto.getRandomValues(new Uint8Array(32))), 'sending');
            await settle();

            expect(batch().fetch).not.toHaveBeenCalled();
            expect(host.querySelector('.audio-error')).toBeNull();
            expect(host.querySelector('.audio-row')).not.toBeNull();
            expect(host.querySelector<HTMLButtonElement>('.audio-play')!.disabled).toBeTrue();
        });

        it('becomes playable once the server accepts it, on the same bubble', async () => {
            const { blob, key } = await encryptAttachment(new TextEncoder().encode('opus bytes'));
            batch().fetch.and.resolveTo(blob.slice().buffer);

            const host = createWithDelivery(voice(key), 'sending');
            await settle();
            fixture.componentRef.setInput('delivery', 'sent');
            fixture.detectChanges();
            await settle();

            expect(batch().fetch).toHaveBeenCalledOnceWith(CHAT_ID, VOICE_URL);
            expect(host.querySelector('.audio-error')).toBeNull();
            expect(host.querySelector('audio')).not.toBeNull();
            expect(host.querySelector<HTMLButtonElement>('.audio-play')!.disabled).toBeFalse();
        });

        it('shows the error, with a Retry that recovers, only for a real decrypt failure', async () => {
            const { blob, key } = await encryptAttachment(new TextEncoder().encode('opus bytes'));
            batch().fetch.and.rejectWith(new Error('403'));

            const host = createWithDelivery(voice(key), 'sent');
            await settle();

            expect(host.querySelector('.audio-error')).not.toBeNull();
            const retry = host.querySelector<HTMLButtonElement>('.media-retry');
            expect(retry).not.toBeNull();

            batch().fetch.and.resolveTo(blob.slice().buffer);
            retry!.click();
            await settle();

            expect(host.querySelector('.audio-error')).toBeNull();
            expect(host.querySelector('audio')).not.toBeNull();
        });

        it('defers a picture that scrolled into view while sending, and opens it after acceptance', async () => {
            const { blob, key } = await encryptAttachment(new TextEncoder().encode('png bytes'));
            batch().fetch.and.resolveTo(blob.slice().buffer);
            const host = createWithDelivery(
                buildMessage({ text: '', attachments: [buildAttachment({ decryptionKey: key })] }),
                'sending'
            );
            fixture.componentInstance.onMediaVisible(fixture.componentInstance.message().attachments[0]);
            await settle();
            expect(batch().fetch).not.toHaveBeenCalled();
            expect(host.querySelector('.media-error')).toBeNull();

            fixture.componentRef.setInput('delivery', 'sent');
            fixture.detectChanges();
            await settle();

            expect(batch().fetch).toHaveBeenCalledTimes(1);
            expect(host.querySelector('.media-error')).toBeNull();
        });
    });

    describe('stickers on a phone (backlog 39)', () => {
        let frame: NarrowFrame | null = null;
        afterEach(() => frame?.dispose());

        // A real sticker file is far wider than the tile (512 px); an image that never loads hides
        // exactly the case that broke.
        const BIG_IMAGE =
            "data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' width='512' height='512'><rect width='512' height='512' fill='red'/></svg>";

        async function mount(width: number, own: boolean, delivery: 'sent' | 'sending'): Promise<HTMLElement> {
            (TestBed.inject(DirectoryService).isMe as jasmine.Spy).and.returnValue(own);
            fixture = TestBed.createComponent(MessageBubbleComponent);
            fixture.componentRef.setInput(
                'message',
                buildMessage({
                    text: '',
                    attachments: [buildAttachment({ kind: 'sticker', url: 'https://files.test/s.webp' })],
                })
            );
            fixture.componentRef.setInput('delivery', delivery);
            fixture.detectChanges();
            const image = (fixture.nativeElement as HTMLElement).querySelector<HTMLImageElement>('.sticker-image')!;
            image.src = BIG_IMAGE;
            await image.decode();
            frame = mountInFrame(fixture.nativeElement as HTMLElement, width, 600);
            return fixture.nativeElement as HTMLElement;
        }

        for (const width of [320, 390, 412, 768]) {
            for (const delivery of ['sent', 'sending'] as const) {
                it(`${width}px, ${delivery}: an own sticker sits at the right edge, a received one at the left`, async () => {
                    const own = await mount(width, true, delivery);
                    const mine = own.querySelector('.sticker-tile')!.getBoundingClientRect();
                    expect(width - mine.right)
                        .withContext('own sticker right gap')
                        .toBeLessThan(24);
                    expect(mine.left)
                        .withContext('own sticker is not at the left edge')
                        .toBeGreaterThan(width / 2 - 1);
                    expect(mine.width)
                        .withContext('scaled to the screen')
                        .toBeLessThanOrEqual(width * 0.7 + 1);
                    frame?.dispose();

                    const theirs = await mount(width, false, delivery);
                    const other = theirs.querySelector('.sticker-tile')!.getBoundingClientRect();
                    expect(other.left)
                        .withContext('received sticker left gap')
                        .toBeLessThan(width / 2);
                });
            }
        }

        it('keeps the time under the sticker, on the sticker side', async () => {
            const host = await mount(320, true, 'sent');
            const sticker = host.querySelector('.sticker-tile')!.getBoundingClientRect();
            const meta = host.querySelector('.meta')!.getBoundingClientRect();
            expect(Math.abs(meta.right - sticker.right)).toBeLessThanOrEqual(12);
            expect(meta.top).toBeGreaterThanOrEqual(sticker.bottom - 1);
        });
    });

    describe('canRenderMedia gating', () => {
        const statuses: DecryptStatus[] = ['no_key', 'unverified', 'failed', 'legacy'];

        for (const status of statuses) {
            it(`${status}: an image attachment never renders as successfully-decrypted media`, () => {
                const host = create(
                    buildMessage({
                        status,
                        text: status === 'unverified' ? 'x' : null,
                        attachments: [buildAttachment()],
                    })
                );

                // The template falls back to the plain-file branch whenever canRenderMedia() is false,
                // so a status that must never look "rendered" never produces a media tile or an <img>.
                expect(host.querySelector('.media-tile')).toBeNull();
                expect(host.querySelector('.media-image')).toBeNull();
                expect(fixture.componentInstance.canRenderMedia()).toBe(false);
            });
        }

        it('ok: an image attachment is offered the real media treatment', () => {
            const host = create(buildMessage({ status: 'ok', attachments: [buildAttachment()] }));

            expect(fixture.componentInstance.canRenderMedia()).toBe(true);
            expect(host.querySelector('.media-tile')).not.toBeNull();
        });

        it('plaintext (channel post): media is also allowed, since it is unsealed by design', () => {
            create(buildMessage({ status: 'plaintext', attachments: [buildAttachment()] }));

            expect(fixture.componentInstance.canRenderMedia()).toBe(true);
        });
    });

    describe('isStickerOnly', () => {
        it('is true only for a bare sticker with no text and exactly one sticker attachment', () => {
            create(
                buildMessage({
                    status: 'ok',
                    text: null,
                    attachments: [buildAttachment({ kind: 'sticker', url: 'https://files.test/sticker.webp' })],
                })
            );

            expect(fixture.componentInstance.isStickerOnly()).toBe(true);
        });

        it('is false when the message also carries text', () => {
            create(
                buildMessage({
                    status: 'ok',
                    text: 'look at this',
                    attachments: [buildAttachment({ kind: 'sticker' })],
                })
            );

            expect(fixture.componentInstance.isStickerOnly()).toBe(false);
        });

        it('is false when the status cannot render media at all, even if the only attachment is a sticker', () => {
            create(
                buildMessage({
                    status: 'failed',
                    text: null,
                    attachments: [buildAttachment({ kind: 'sticker' })],
                })
            );

            expect(fixture.componentInstance.isStickerOnly()).toBe(false);
        });
    });

    describe('a sticker still being sent', () => {
        it('renders the sticker at once and never the empty-post placeholder', () => {
            fixture = TestBed.createComponent(MessageBubbleComponent);
            fixture.componentRef.setInput(
                'message',
                buildMessage({
                    status: 'ok',
                    text: '',
                    attachments: [buildAttachment({ kind: 'sticker', url: 'https://files.test/s.webp' })],
                })
            );
            fixture.componentRef.setInput('delivery', 'sending');
            fixture.detectChanges();
            const host = fixture.nativeElement as HTMLElement;

            expect(host.querySelector('.sticker-image')).not.toBeNull();
            expect(host.querySelector('.empty-post')).toBeNull();
            expect(host.querySelector('.bubble')?.classList).toContain('is-sticker-only');
        });

        it('never shows the empty-post placeholder for an own message that is sending', () => {
            fixture = TestBed.createComponent(MessageBubbleComponent);
            fixture.componentRef.setInput('message', buildMessage({ status: 'ok', text: '', attachments: [] }));
            fixture.componentRef.setInput('delivery', 'sending');
            fixture.detectChanges();

            expect((fixture.nativeElement as HTMLElement).querySelector('.empty-post')).toBeNull();
        });
    });

    describe('read count', () => {
        it('is not shown next to the time, even for a partly read group message', () => {
            (TestBed.inject(DirectoryService).isMe as jasmine.Spy).and.returnValue(true);
            fixture = TestBed.createComponent(MessageBubbleComponent);
            fixture.componentRef.setInput('message', buildMessage());
            fixture.componentRef.setInput('readReceipt', { readCount: 0, total: 2 });
            fixture.detectChanges();
            const host = fixture.nativeElement as HTMLElement;

            expect(host.querySelector('.receipt')).not.toBeNull();
            expect(host.querySelector('.receipt-count')).toBeNull();
            expect(host.querySelector('.receipt')?.textContent).not.toContain('0/2');
        });
    });

    describe('senderVerified indicator', () => {
        it('is shown only when a signature was actually checked and passed', () => {
            create(buildMessage({ status: 'ok', senderVerified: true }));
            expect(fixture.componentInstance.showVerified()).toBe(true);
        });

        it('is never shown for a status that did not pass verification, even if senderVerified is somehow true', () => {
            create(buildMessage({ status: 'unverified', senderVerified: true }));
            expect(fixture.componentInstance.showVerified()).toBe(false);
        });

        it('is never shown by default', () => {
            create(buildMessage({ status: 'ok', senderVerified: false }));
            expect(fixture.componentInstance.showVerified()).toBe(false);
        });
    });

    describe('sticker pack opening', () => {
        const STICKER_URL = 'https://files.test/sticker.webp';

        function stickerMessage(overrides: Partial<DecryptedMessage> = {}): DecryptedMessage {
            return buildMessage({
                text: null,
                attachments: [buildAttachment({ kind: 'sticker', url: STICKER_URL })],
                ...overrides,
            });
        }

        function stickerImage(host: HTMLElement): HTMLImageElement {
            return host.querySelector<HTMLImageElement>('.sticker-image')!;
        }

        it('click on the sticker requests its pack by url', () => {
            const host = create(stickerMessage());
            const requested: string[] = [];
            fixture.componentInstance.stickerPackRequested.subscribe((url) => requested.push(url));

            stickerImage(host).click();

            expect(requested).toEqual([STICKER_URL]);
        });

        it('is keyboard reachable: focusable, labelled, and activated by Enter and Space', () => {
            const host = create(stickerMessage());
            const requested: string[] = [];
            fixture.componentInstance.stickerPackRequested.subscribe((url) => requested.push(url));
            const img = stickerImage(host);

            expect(img.getAttribute('tabindex')).toBe('0');
            expect(img.getAttribute('role')).toBe('button');
            expect(img.getAttribute('aria-label')).toBeTruthy();

            const space = new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true });
            img.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
            img.dispatchEvent(space);

            expect(requested).toEqual([STICKER_URL, STICKER_URL]);
            expect(space.defaultPrevented).toBeTrue();
        });

        it('is inert for a message still sending or failed', () => {
            for (const delivery of ['sending', 'failed'] as const) {
                fixture = TestBed.createComponent(MessageBubbleComponent);
                fixture.componentRef.setInput('message', stickerMessage());
                fixture.componentRef.setInput('delivery', delivery);
                fixture.detectChanges();
                const host = fixture.nativeElement as HTMLElement;
                const requested: string[] = [];
                fixture.componentInstance.stickerPackRequested.subscribe((url) => requested.push(url));

                stickerImage(host).click();

                expect(stickerImage(host).getAttribute('tabindex')).toBeNull();
                expect(requested).toEqual([]);
            }
        });

        it('is inert while a bulk selection is in progress', () => {
            fixture = TestBed.createComponent(MessageBubbleComponent);
            fixture.componentRef.setInput('message', stickerMessage());
            fixture.componentRef.setInput('selecting', true);
            fixture.detectChanges();

            expect(stickerImage(fixture.nativeElement as HTMLElement).getAttribute('tabindex')).toBeNull();
        });

        it('does not render a sticker image at all for an unreadable message', () => {
            const host = create(stickerMessage({ status: 'failed' }));

            expect(host.querySelector('.sticker-image')).toBeNull();
        });
    });

    /**
     * F-M2: every attachment but a sticker is ciphertext on the server, so a file is never offered
     * as a link to the stored bytes. It is fetched, decrypted and saved on demand, and a file that
     * cannot be decrypted is shown inert with the reason rather than offered at all.
     */
    describe('file attachments', () => {
        const PLAINTEXT = new TextEncoder().encode('%PDF-1.7 the real document');

        function fileAttachment(extra: Partial<MessageAttachment> = {}): MessageAttachment {
            return buildAttachment({
                kind: 'file',
                name: 'report.pdf',
                content_type: 'application/pdf',
                url: 'https://files.test/report.pdf',
                ...extra,
            });
        }

        function batch(): jasmine.SpyObj<AttachmentBatchService> {
            return TestBed.inject(AttachmentBatchService) as jasmine.SpyObj<AttachmentBatchService>;
        }

        function downloadButton(host: HTMLElement): HTMLButtonElement | null {
            return host.querySelector<HTMLButtonElement>('button.attachment.is-download');
        }

        /** Captures what would be saved instead of letting the browser start a real download. */
        function captureDownloads(): { saved: { href: string; name: string }[]; blobs: Blob[] } {
            const saved: { href: string; name: string }[] = [];
            const blobs: Blob[] = [];
            const realCreate = URL.createObjectURL.bind(URL);
            spyOn(URL, 'createObjectURL').and.callFake((obj: Blob | MediaSource) => {
                blobs.push(obj as Blob);
                return realCreate(obj);
            });
            spyOn(HTMLAnchorElement.prototype, 'click').and.callFake(function (this: HTMLAnchorElement) {
                saved.push({ href: this.href, name: this.download });
            });
            return { saved, blobs };
        }

        /**
         * Let the fetch and WebCrypto promises run. Not `whenStable`: a successful download keeps
         * its blob URL alive on a timer, which would hold the zone unstable for that long.
         */
        async function settle(): Promise<void> {
            for (let i = 0; i < 10; i += 1) {
                await new Promise((resolve) => setTimeout(resolve));
            }
            fixture.detectChanges();
        }

        it('never links to the stored ciphertext', () => {
            const key = crypto.getRandomValues(new Uint8Array(32));
            const host = create(buildMessage({ text: '', attachments: [fileAttachment({ decryptionKey: key })] }));

            expect(host.querySelector('a[href]')).toBeNull();
            expect(host.querySelector('a[download]')).toBeNull();
            expect(downloadButton(host)).not.toBeNull();
            expect(downloadButton(host)?.getAttribute('aria-label')).toContain('report.pdf');
        });

        it('fetches, decrypts and saves the plaintext under the original name, then revokes the URL', async () => {
            const { blob, key } = await encryptAttachment(PLAINTEXT);
            batch().fetch.and.resolveTo(blob.slice().buffer);
            const { saved, blobs } = captureDownloads();
            const revoke = spyOn(URL, 'revokeObjectURL').and.callThrough();

            const host = create(buildMessage({ text: '', attachments: [fileAttachment({ decryptionKey: key })] }));
            downloadButton(host)!.click();
            await settle();

            expect(batch().fetch).toHaveBeenCalledWith(CHAT_ID, 'https://files.test/report.pdf');
            expect(saved.length).toBe(1);
            expect(saved[0].name).toBe('report.pdf');
            expect(saved[0].href).toMatch(/^blob:/);
            // The saved bytes are the plaintext, not nonce || ciphertext.
            expect(new Uint8Array(await blobs[0].arrayBuffer())).toEqual(PLAINTEXT);
            // Never typed as the sender declared: a same-origin blob must not be renderable markup.
            expect(blobs[0].type).toBe('application/octet-stream');
            expect(host.querySelector('[role="alert"]')).toBeNull();

            fixture.destroy();
            expect(revoke).toHaveBeenCalledWith(saved[0].href);
        });

        it('shows a visible error when the bytes do not decrypt under the key', async () => {
            const { blob } = await encryptAttachment(PLAINTEXT);
            batch().fetch.and.resolveTo(blob.slice().buffer);
            const { saved } = captureDownloads();

            const wrongKey = crypto.getRandomValues(new Uint8Array(32));
            const host = create(buildMessage({ text: '', attachments: [fileAttachment({ decryptionKey: wrongKey })] }));
            downloadButton(host)!.click();
            await settle();

            expect(saved).toEqual([]);
            expect(host.querySelector('[role="alert"]')?.textContent).toContain('could not be decrypted');
            // Still offered, so the user can try again.
            expect(downloadButton(host)?.disabled).toBeFalse();
        });

        it('shows a visible error when the fetch fails', async () => {
            batch().fetch.and.rejectWith(new Error('gone'));
            const { saved } = captureDownloads();

            const key = crypto.getRandomValues(new Uint8Array(32));
            const host = create(buildMessage({ text: '', attachments: [fileAttachment({ decryptionKey: key })] }));
            downloadButton(host)!.click();
            await settle();

            expect(saved).toEqual([]);
            expect(host.querySelector('[role="alert"]')?.textContent).toContain('Could not fetch');
        });

        it('is disabled while decrypting and ignores repeat clicks', async () => {
            const key = crypto.getRandomValues(new Uint8Array(32));
            const host = create(buildMessage({ text: '', attachments: [fileAttachment({ decryptionKey: key })] }));
            // The default stub never resolves, so the download stays in flight.
            downloadButton(host)!.click();
            fixture.detectChanges();

            expect(downloadButton(host)?.disabled).toBeTrue();
            expect(downloadButton(host)?.textContent).toContain('Decrypting');
            void fixture.componentInstance.downloadFile(fileAttachment({ decryptionKey: key }));
            expect(batch().fetch).toHaveBeenCalledTimes(1);
        });

        it('lets a click pick the message during a bulk selection instead of downloading', () => {
            fixture = TestBed.createComponent(MessageBubbleComponent);
            const key = crypto.getRandomValues(new Uint8Array(32));
            fixture.componentRef.setInput(
                'message',
                buildMessage({ text: '', attachments: [fileAttachment({ decryptionKey: key })] })
            );
            fixture.componentRef.setInput('selecting', true);
            fixture.detectChanges();
            const toggled: string[] = [];
            fixture.componentInstance.selectionToggled.subscribe((id) => toggled.push(id));

            downloadButton(fixture.nativeElement as HTMLElement)!.click();

            expect(batch().fetch).not.toHaveBeenCalled();
            expect(toggled).toEqual(['msg-1']);
        });

        it('an opened message with no key for the file shows it inert, with the reason', () => {
            const host = create(buildMessage({ text: '', attachments: [fileAttachment()] }));

            expect(downloadButton(host)).toBeNull();
            expect(host.querySelector('a')).toBeNull();
            const placeholder = host.querySelector('[data-testid="attachment-unavailable"]');
            expect(placeholder?.textContent).toContain('report.pdf');
            expect(host.querySelector('.attachment-note')?.textContent).toContain('No decryption key');
        });

        const unopened: DecryptStatus[] = ['no_key', 'unverified', 'failed', 'legacy'];
        for (const status of unopened) {
            for (const kind of ['file', 'image', 'audio', 'video', 'sticker'] as const) {
                it(`${status}: a ${kind} attachment is shown inert, never as a link or a download`, () => {
                    const host = create(
                        buildMessage({
                            status,
                            text: status === 'unverified' ? 'x' : null,
                            attachments: [fileAttachment({ kind })],
                        })
                    );

                    expect(host.querySelector('a')).toBeNull();
                    expect(downloadButton(host)).toBeNull();
                    expect(host.querySelector('[data-testid="attachment-unavailable"]')).not.toBeNull();
                    expect(host.querySelector('.attachment-note')?.textContent?.trim().length).toBeGreaterThan(0);
                });
            }
        }

        it('words the unavailable note per status', () => {
            const notes = unopened.map((status) => {
                const host = create(buildMessage({ status, text: null, attachments: [fileAttachment()] }));
                return host.querySelector('.attachment-note')?.textContent?.trim();
            });

            expect(new Set(notes).size).toBe(unopened.length);
        });

        it('a sticker on an opened message still renders from its public url, with no decrypt', () => {
            const host = create(
                buildMessage({
                    text: null,
                    attachments: [buildAttachment({ kind: 'sticker', url: 'https://files.test/sticker.webp' })],
                })
            );

            expect(host.querySelector<HTMLImageElement>('.sticker-image')?.getAttribute('src')).toBe(
                'https://files.test/sticker.webp'
            );
            expect(host.querySelector('[data-testid="attachment-unavailable"]')).toBeNull();
            expect(batch().fetch).not.toHaveBeenCalled();
        });
    });

    describe('reaction picker outside-click dismiss', () => {
        it('closes when a click lands outside the picker and its trigger', () => {
            const host = create(buildMessage());
            const trigger = host.querySelector<HTMLButtonElement>('.react-trigger')!;
            trigger.click();
            fixture.detectChanges();
            expect(fixture.componentInstance.pickerOpen()).toBe(true);

            document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
            fixture.detectChanges();

            expect(fixture.componentInstance.pickerOpen()).toBe(false);
        });

        it('does not close on a click inside the picker itself', () => {
            const host = create(buildMessage());
            const trigger = host.querySelector<HTMLButtonElement>('.react-trigger')!;
            trigger.click();
            fixture.detectChanges();

            const picker = document.body.querySelector<HTMLElement>('.reactions-picker')!;
            picker.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
            fixture.detectChanges();

            expect(fixture.componentInstance.pickerOpen()).toBe(true);
        });
    });

    describe('footer is a single row', () => {
        function footerOf(host: HTMLElement): HTMLElement {
            return host.querySelector<HTMLElement>('.meta')!;
        }

        function expectOneFooterRow(host: HTMLElement): void {
            const footer = footerOf(host);
            expect(footer.querySelector('.react-trigger')).not.toBeNull();
            // The time exists exactly once: inside the bubble, or in the footer where there is no bubble body.
            expect(host.querySelectorAll('.time').length).toBe(1);
            expect(footer.querySelector('button.action')).not.toBeNull();
            // With no reactions there is no separate chip row above it.
            expect(host.querySelector('.reactions')).toBeNull();
            expect(host.querySelectorAll('.react-trigger').length).toBe(1);
        }

        it('puts add-reaction and actions in the footer row and the time inside the bubble for a text message', () => {
            const host = create(buildMessage());
            expectOneFooterRow(host);
            expect(host.querySelector('.bubble .stamp .time')).not.toBeNull();
            expect(footerOf(host).querySelector('.time')).toBeNull();
        });

        it('does the same for a sticker, image, voice and file message', () => {
            const kinds: Partial<MessageAttachment>[] = [
                { kind: 'sticker', content_type: 'image/webp' },
                { kind: 'image' },
                { kind: 'audio', content_type: 'audio/webm' },
                { kind: 'file', content_type: 'application/pdf', name: 'a.pdf' },
            ];
            for (const attachment of kinds) {
                const host = create(buildMessage({ text: '', attachments: [buildAttachment(attachment)] }));
                expectOneFooterRow(host);
            }
        });

        it('keeps the tick beside the time, inside the bubble, for our own message', () => {
            (TestBed.inject(DirectoryService).isMe as jasmine.Spy).and.returnValue(true);
            const host = create(buildMessage({ senderId: 'me' }));

            const footer = footerOf(host);
            expect(host.querySelector('.bubble .stamp .receipt')).not.toBeNull();
            expect(footer.querySelector('.receipt')).toBeNull();
            expect(footer.querySelector('.react-trigger')).not.toBeNull();
        });

        /**
         * The runner has a mouse, so `(hover: none)` / `(pointer: coarse)` never match and cannot be
         * forced from a spec. The same rules are instead copied out of their media blocks into a plain
         * stylesheet, which gives the touch layout in this window. Hit areas are ::after boxes, which have
         * no rect to read, so `elementFromPoint` stands in: a point inside one control's hit area must
         * resolve to that control and not to its neighbour.
         */
        for (const own of [false, true]) {
            it(`touch layout (${own ? 'outgoing' : 'incoming'}): the kebab and add-reaction hit areas are 32px wide, 44px tall and do not overlap`, () => {
                (TestBed.inject(DirectoryService).isMe as jasmine.Spy).and.returnValue(own);
                const host = create(buildMessage({ senderId: own ? 'me' : SENDER_ID }));
                document.body.appendChild(host);
                host.style.cssText = 'position:fixed;top:40px;left:40px;width:360px';

                const touch = document.createElement('style');
                const collect = (rules: CSSRuleList): string => {
                    let css = '';
                    for (const rule of Array.from(rules)) {
                        if (rule instanceof CSSMediaRule && /hover:\s*none|pointer:\s*coarse/.test(rule.conditionText)) {
                            css += Array.from(rule.cssRules)
                                .map((inner) => inner.cssText)
                                .join('\n');
                        }
                    }
                    return css;
                };
                for (const sheet of Array.from(document.styleSheets)) {
                    try {
                        touch.textContent += collect(sheet.cssRules);
                    } catch {
                        // a cross-origin sheet cannot be read, and holds none of ours
                    }
                }
                document.head.appendChild(touch);

                try {
                    const kebab = host.querySelector('.meta .action') as HTMLElement;
                    const add = host.querySelector('.meta .react-trigger') as HTMLElement;
                    const centre = (el: HTMLElement) => {
                        const r = el.getBoundingClientRect();
                        return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
                    };
                    const resolves = (el: HTMLElement, dx: number, dy: number) => {
                        const c = centre(el);
                        const hit = document.elementFromPoint(c.x + dx, c.y + dy);
                        return hit !== null && el.contains(hit);
                    };

                    // visual size unchanged
                    expect(kebab.getBoundingClientRect().width).toBeLessThan(16);
                    expect(add.getBoundingClientRect().width).toBeLessThan(22);
                    // the two boxes are disjoint, in the flow
                    const a = kebab.getBoundingClientRect();
                    const b = add.getBoundingClientRect();
                    expect(a.right <= b.left || b.right <= a.left).toBeTrue();

                    for (const el of [kebab, add]) {
                        expect(resolves(el, 0, 0)).withContext('centre').toBeTrue();
                        expect(resolves(el, -15, 0)).withContext('left edge of 32px').toBeTrue();
                        expect(resolves(el, 15, 0)).withContext('right edge of 32px').toBeTrue();
                        expect(resolves(el, 0, -21)).withContext('top of 44px').toBeTrue();
                        expect(resolves(el, 0, 21)).withContext('bottom of 44px').toBeTrue();
                    }
                } finally {
                    touch.remove();
                    host.remove();
                }
            });
        }

        it('incoming: time at the trailing edge inside the bubble, hover controls past the far end, and the time does not move on hover', () => {
            (TestBed.inject(DirectoryService).isMe as jasmine.Spy).and.returnValue(false);
            const host = create(buildMessage());
            document.body.appendChild(host);
            const left = (selector: string) =>
                (host.querySelector(selector) as HTMLElement).getBoundingClientRect().left;
            const bubble = (host.querySelector('.bubble') as HTMLElement).getBoundingClientRect();
            const time = (host.querySelector('.stamp .time') as HTMLElement).getBoundingClientRect();
            expect(time.left).toBeGreaterThanOrEqual(bubble.left);
            expect(time.right).toBeLessThanOrEqual(bubble.right);
            expect(bubble.right - time.right).toBeLessThanOrEqual(20);
            const timeBefore = left('.stamp .time');
            host.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
            expect(left('.stamp .time')).toBe(timeBefore);
            const canHover = window.matchMedia('(hover: hover)').matches;
            if (canHover) {
                expect(left('.stamp .time')).toBeLessThan(left('.react-trigger'));
                expect(left('.react-trigger')).toBeLessThan(left('.meta .action'));
            }
            host.remove();
            if (!canHover) pending('needs a hover-capable pointer: controls sit in the row under (hover: none)');
        });

        it('own: keeps [actions][react] clear of the bubble and [time][tick] hugging its right edge', () => {
            (TestBed.inject(DirectoryService).isMe as jasmine.Spy).and.returnValue(true);
            const host = create(buildMessage());
            document.body.appendChild(host);
            const left = (selector: string) =>
                (host.querySelector(selector) as HTMLElement).getBoundingClientRect().left;
            const canHover = window.matchMedia('(hover: hover)').matches;
            if (canHover) {
                expect(left('.stamp .time')).toBeLessThan(left('.stamp .receipt'));
                expect(left('.meta .action')).toBeLessThan(left('.react-trigger'));
                expect(left('.react-trigger')).toBeLessThan(left('.stamp .time'));
            }
            host.remove();
            if (!canHover) pending('needs a hover-capable pointer: controls sit in the row under (hover: none)');
        });

        it('renders chips in their own row only when reactions exist, with the add control still in the footer', () => {
            const host = create(
                buildMessage({ reactions: [{ emoji: '👍', user_id: 'u1', created_at: '2024-01-01T00:00:00Z' }] })
            );

            expect(host.querySelectorAll('.reactions .reaction-pill').length).toBe(1);
            expect(host.querySelector('.reactions .react-trigger')).toBeNull();
            expect(footerOf(host).querySelector('.react-trigger')).not.toBeNull();
        });

        it('draws chips and the actions icon from the chat-background variables', () => {
            const host = create(
                buildMessage({ reactions: [{ emoji: '👍', user_id: 'u1', created_at: '2024-01-01T00:00:00Z' }] })
            );
            const pill = host.querySelector('.reaction-pill') as HTMLElement;
            const count = host.querySelector('.reaction-count') as HTMLElement;
            // The chip eases between colours; read the end state rather than a frame of the transition.
            pill.style.transition = 'none';
            const before = getComputedStyle(pill).backgroundColor;
            host.style.setProperty('--chat-chip-bg', 'rgb(1 2 3)');
            host.style.setProperty('--chat-chip-border', 'rgb(4 5 6)');
            host.style.setProperty('--chat-meta-fg', 'rgb(7 8 9)');
            expect(getComputedStyle(pill).backgroundColor).toBe('rgb(1, 2, 3)');
            expect(getComputedStyle(pill).borderTopColor).toBe('rgb(4, 5, 6)');
            expect(getComputedStyle(count).color).toBe('rgb(7, 8, 9)');
            host.style.removeProperty('--chat-chip-bg');
            expect(getComputedStyle(pill).backgroundColor).toBe(before);
        });

        it('renders the reaction chips inside the footer row, directly under the bubble', () => {
            const host = create(
                buildMessage({ reactions: [{ emoji: '👍', user_id: 'u1', created_at: '2024-01-01T00:00:00Z' }] })
            );

            document.body.appendChild(host);
            const chips = host.querySelector('.reactions') as HTMLElement;
            expect(footerOf(host).contains(chips)).toBeTrue();
            const bubble = (host.querySelector('.bubble') as HTMLElement).getBoundingClientRect();
            const c = chips.getBoundingClientRect();
            // Below the bubble (the time is inside it now), not overlapping it.
            expect(c.top).toBeGreaterThanOrEqual(bubble.bottom - 4);
            host.remove();
        });

        it('outgoing: chips hug the bubble\'s right edge, inside the bubble column', () => {
            (TestBed.inject(DirectoryService).isMe as jasmine.Spy).and.returnValue(true);
            const host = create(
                buildMessage({
                    senderId: 'me',
                    reactions: [{ emoji: '👍', user_id: 'u1', created_at: '2024-01-01T00:00:00Z' }],
                })
            );
            document.body.appendChild(host);
            const chips = (host.querySelector('.reactions') as HTMLElement).getBoundingClientRect();
            const bubble = (host.querySelector('.bubble') as HTMLElement).getBoundingClientRect();
            const stack = (host.querySelector('.stack') as HTMLElement).getBoundingClientRect();
            expect(Math.abs(bubble.right - chips.right)).toBeLessThanOrEqual(8);
            // The row grows the column rather than floating outside it.
            expect(stack.left - chips.left).toBeLessThanOrEqual(1);
            host.remove();
        });

        it('does not change the message height when the first reaction is added or removed', () => {
            const host = create(buildMessage());
            document.body.appendChild(host);
            const before = host.offsetHeight;
            fixture.componentRef.setInput(
                'message',
                buildMessage({ reactions: [{ emoji: '👍', user_id: 'u1', created_at: '2024-01-01T00:00:00Z' }] })
            );
            fixture.detectChanges();
            expect(host.querySelector('.reactions')).not.toBeNull();
            expect(host.offsetHeight).toBe(before);
            fixture.componentRef.setInput('message', buildMessage());
            fixture.detectChanges();
            expect(host.offsetHeight).toBe(before);
            host.remove();
        });

        it('incoming: chips start at the left edge of the column, under the bubble', () => {
            (TestBed.inject(DirectoryService).isMe as jasmine.Spy).and.returnValue(false);
            const host = create(
                buildMessage({ reactions: [{ emoji: '👍', user_id: 'u1', created_at: '2024-01-01T00:00:00Z' }] })
            );
            document.body.appendChild(host);
            const chips = (host.querySelector('.reactions') as HTMLElement).getBoundingClientRect();
            const stack = (host.querySelector('.stack') as HTMLElement).getBoundingClientRect();
            const bubble = (host.querySelector('.bubble') as HTMLElement).getBoundingClientRect();
            expect(chips.left).toBeGreaterThanOrEqual(stack.left - 1);
            expect(chips.top).toBeGreaterThanOrEqual(bubble.bottom - 4);
            host.remove();
        });

        it('keeps the accessible names', () => {
            const host = create(buildMessage());

            expect(host.querySelector('.react-trigger')?.getAttribute('aria-label')).toBe('Add a reaction');
            expect(host.querySelector('button.action')?.getAttribute('aria-label')).toBe('Actions for this message');
        });
    });

    describe('bubble tokens', () => {
        const TOKENS = ['bg', 'fg', 'muted', 'accent', 'accent-fg', 'surface', 'border', 'warn', 'danger'];
        const token = (el: Element, name: string): string =>
            getComputedStyle(el).getPropertyValue(`--bubble-${name}`).trim();

        it('exposes one token set on every bubble, defaulting to the stock look', () => {
            const host = create(buildMessage());
            const bubble = host.querySelector('.bubble')!;
            for (const name of TOKENS) {
                expect(token(bubble, name)).withContext(name).not.toBe('');
            }
        });

        it('maps the incoming kind from --bubble-other-* and ignores the own set', () => {
            const host = create(buildMessage());
            host.style.setProperty('--bubble-other-fg', 'rgb(1, 2, 3)');
            host.style.setProperty('--bubble-other-surface', 'rgb(4, 5, 6)');
            host.style.setProperty('--bubble-own-fg', 'rgb(9, 9, 9)');
            const bubble = host.querySelector('.bubble') as HTMLElement;
            expect(token(bubble, 'fg')).toBe('rgb(1, 2, 3)');
            expect(token(bubble, 'surface')).toBe('rgb(4, 5, 6)');
            expect(getComputedStyle(bubble).color).toBe('rgb(1, 2, 3)');
        });

        it('maps the outgoing kind from --bubble-own-*', () => {
            (TestBed.inject(DirectoryService).isMe as jasmine.Spy).and.returnValue(true);
            const host = create(buildMessage());
            host.style.setProperty('--bubble-own-fg', 'rgb(7, 8, 9)');
            host.style.setProperty('--bubble-own-accent', 'rgb(10, 11, 12)');
            host.style.setProperty('--bubble-own-border', 'rgb(13, 14, 15)');
            const bubble = host.querySelector('.bubble') as HTMLElement;
            expect(getComputedStyle(bubble).color).toBe('rgb(7, 8, 9)');
            expect(token(bubble, 'accent')).toBe('rgb(10, 11, 12)');
            expect(token(bubble, 'border')).toBe('rgb(13, 14, 15)');
        });

        it('paints a translucent custom colour as it is, so the chat background shows through', () => {
            const host = create(buildMessage());
            host.style.setProperty('--bubble-other-bg', '#ffffff4d');
            const bg = getComputedStyle(host.querySelector('.bubble') as HTMLElement).backgroundColor;
            expect(bg).toMatch(/^rgba\(255, 255, 255, 0\.3/);
        });

        it('draws attachment rows and secondary notes from the tokens', () => {
            const host = create(
                buildMessage({
                    attachments: [
                        buildAttachment({
                            kind: 'file',
                            name: 'doc.pdf',
                            content_type: 'application/pdf',
                            decryptionKey: new Uint8Array(32),
                        }),
                    ],
                })
            );
            host.style.setProperty('--bubble-other-surface', 'rgb(20, 30, 40)');
            host.style.setProperty('--bubble-other-border', 'rgb(50, 60, 70)');
            const row = host.querySelector('.attachment') as HTMLElement;
            expect(getComputedStyle(row).backgroundColor).toBe('rgb(20, 30, 40)');
            expect(getComputedStyle(row).borderTopColor).toBe('rgb(50, 60, 70)');
        });

        describe('status tones keep their meaning on any theme', () => {
            const themed = (status: DecryptStatus, text: string | null): { host: HTMLElement; bubble: HTMLElement } => {
                const host = create(buildMessage({ status, text }));
                host.style.setProperty('--bubble-other-bg', '#f5f5f5');
                host.style.setProperty('--bubble-other-fg', 'rgb(17, 17, 17)');
                host.style.setProperty('--bubble-other-warn', 'rgb(120, 80, 0)');
                host.style.setProperty('--bubble-other-danger', 'rgb(160, 20, 20)');
                host.style.setProperty('--bubble-other-border', 'rgb(0, 0, 0)');
                return { host, bubble: host.querySelector('.bubble') as HTMLElement };
            };

            it('unverified: a warn border and icon over the bubble colour, never a fixed fill', () => {
                const { host, bubble } = themed('unverified', 'x');
                const style = getComputedStyle(bubble);
                expect(style.borderTopColor).toBe('rgb(120, 80, 0)');
                expect(style.backgroundColor).toBe('rgb(245, 245, 245)');
                expect(style.backgroundImage).toContain('gradient');
                expect(getComputedStyle(host.querySelector('.status-icon')!).color).toBe('rgb(120, 80, 0)');
            });

            it('failed: a danger border and icon over the bubble colour', () => {
                const { host, bubble } = themed('failed', null);
                const style = getComputedStyle(bubble);
                expect(style.borderTopColor).toBe('rgb(160, 20, 20)');
                expect(style.backgroundColor).toBe('rgb(245, 245, 245)');
                expect(getComputedStyle(host.querySelector('.status-icon')!).color).toBe('rgb(160, 20, 20)');
            });

            it('legacy: a dotted outline in the bubble border colour, with no opacity', () => {
                const { bubble } = themed('legacy', null);
                const style = getComputedStyle(bubble);
                expect(style.borderTopStyle).toBe('dotted');
                expect(style.opacity).toBe('1');
                expect(style.backgroundColor).toBe('rgb(245, 245, 245)');
            });

            it('no_key: a dashed outline', () => {
                const { bubble } = themed('no_key', null);
                expect(getComputedStyle(bubble).borderTopStyle).toBe('dashed');
            });

            it('keeps the four tones distinct from one another by border style or colour', () => {
                const seen = new Set<string>();
                for (const status of ['no_key', 'unverified', 'failed', 'legacy'] as DecryptStatus[]) {
                    const style = getComputedStyle(themed(status, null).bubble);
                    seen.add(`${style.borderTopStyle} ${style.borderTopColor}`);
                    fixture.destroy();
                }
                expect(seen.size).toBe(4);
            });
        });
    });
});
