import { ChangeDetectionStrategy, Component, computed, effect, inject, signal } from '@angular/core';
import { Check, LucideAngularModule, LucideIconData, Monitor, Moon, Sun } from 'lucide-angular';

import {
    AppearanceFontFamily,
    AppearanceGradient,
    BACKGROUND_SWATCHES,
    BUBBLE_RADIUS_MAX,
    BUBBLE_RADIUS_MIN,
    BUBBLE_SWATCHES,
    DEFAULT_BACKGROUND_IMAGE,
    FONT_FAMILIES,
    FONT_LABELS,
    FONT_SIZE_MAX,
    FONT_SIZE_MIN,
    FONT_STACKS,
    GRADIENT_CSS,
    GRADIENT_PRESETS,
} from '../../../core/models/appearance.model';
import { alphaOf, stripAlpha } from '../../../core/models/rgba-color';
import { appearanceVars, backdropSamples } from '../../../core/services/appearance-css';
import { AppearanceStore } from '../../../core/services/appearance-store.service';
import { BackgroundImageService } from '../../../core/services/background-image.service';
import { bubbleReadability, TEXT_CONTRAST } from '../../../core/services/bubble-theme';
import { ThemeMode, ThemeService } from '../../../core/services/theme.service';
import { ColorPickerComponent } from '../../../shared/ui/color-picker/color-picker.component';
import { ConfirmService } from '../../../shared/ui/confirm-dialog/confirm.service';
import { SelectComponent, SelectOption } from '../../../shared/ui/select/select.component';
import { ChatBackgroundComponent } from '../../chat/chat-background/chat-background.component';
import { ReactionChipComponent } from '../../chat/reaction-chip/reaction-chip.component';
import { BackgroundEditorComponent } from './background-editor/background-editor.component';
import { RgbaEditorComponent } from './rgba-editor/rgba-editor.component';

const DEFAULT_OWN_PICKER = '#7c3aed';
const DEFAULT_OTHER_PICKER = '#1b1824';
const DEFAULT_BG_PICKER = '#0a090d';

/**
 * The Appearance tab. Every control writes straight to `AppearanceStore`, which applies the change
 * everywhere at once and saves it after a pause, so the preview here and the real chat behind the
 * dialog always agree. None of the settings are required.
 */
@Component({
    selector: 'app-appearance',
    imports: [
        SelectComponent,
        ColorPickerComponent,
        ChatBackgroundComponent,
        BackgroundEditorComponent,
        ReactionChipComponent,
        RgbaEditorComponent,
        LucideAngularModule,
    ],
    templateUrl: './appearance.component.html',
    styleUrl: './appearance.component.scss',
    changeDetection: ChangeDetectionStrategy.OnPush,
})
export class AppearanceComponent {
    private readonly store = inject(AppearanceStore);
    private readonly confirm = inject(ConfirmService);
    protected readonly theme = inject(ThemeService);

    readonly value = this.store.value;
    private readonly images = inject(BackgroundImageService);
    private readonly imageColor = signal<string | null>(null);
    readonly previewStyle = computed(() => appearanceVars(this.value(), this.imageColor(), this.theme.backdrop()));

    /** The sent tick on the sample own message, as in a real bubble. */
    readonly tickIcon = Check;

    readonly themeOptions: readonly { value: ThemeMode; label: string; icon: LucideIconData }[] = [
        { value: 'dark', label: 'Dark', icon: Moon },
        { value: 'light', label: 'Light', icon: Sun },
        { value: 'system', label: 'System', icon: Monitor },
    ];

    /** Arrow keys move the choice within the radiogroup, as a native radio set would. */
    onThemeKey(event: KeyboardEvent): void {
        const step =
            event.key === 'ArrowRight' || event.key === 'ArrowDown'
                ? 1
                : event.key === 'ArrowLeft' || event.key === 'ArrowUp'
                  ? -1
                  : 0;
        if (!step) {
            return;
        }
        event.preventDefault();
        const i = this.themeOptions.findIndex((o) => o.value === this.theme.mode());
        const next = this.themeOptions[(i + step + this.themeOptions.length) % this.themeOptions.length];
        this.theme.setMode(next.value);
        (event.currentTarget as HTMLElement).querySelector<HTMLElement>(`[data-theme-mode="${next.value}"]`)?.focus();
    }

    readonly radiusMin = BUBBLE_RADIUS_MIN;
    readonly radiusMax = BUBBLE_RADIUS_MAX;

    readonly image = computed(() => this.value().background.image ?? null);
    readonly editorOpen = signal(false);
    readonly previewImage = computed(() => (this.value().background.kind === 'image' ? this.image() : null));
    readonly hasUploadedImage = computed(() => !!this.value().background_image_version);
    readonly imageError = signal<string | null>(null);
    readonly uploading = signal(false);
    readonly dragOver = signal(false);

    constructor() {
        effect((onCleanup) => {
            const value = this.value();
            const version = value.background.image?.version ?? value.background_image_version;
            this.imageColor.set(null);
            if (value.background.kind !== 'image' || !version) {
                return;
            }
            let cancelled = false;
            onCleanup(() => (cancelled = true));
            void this.images.colorFor(version).then((color) => {
                if (!cancelled) {
                    this.imageColor.set(color);
                }
            });
        });
    }

    setRadius(raw: string): void {
        const n = Math.round(Number(raw));
        if (Number.isFinite(n)) {
            this.store.update({ bubble_radius: Math.min(BUBBLE_RADIUS_MAX, Math.max(BUBBLE_RADIUS_MIN, n)) });
        }
    }

    stepRadius(delta: number): void {
        this.setRadius(String(this.value().bubble_radius + delta));
    }

    /** Pick the already uploaded picture again (after another background was chosen), or ask for a new one. */
    useImage(input: HTMLInputElement): void {
        const version = this.value().background_image_version;
        if (version) {
            this.imageError.set(null);
            this.store.update({
                background: {
                    kind: 'image',
                    color: null,
                    gradient: null,
                    image: { ...(this.image() ?? DEFAULT_BACKGROUND_IMAGE), version },
                },
            });
        } else {
            input.click();
        }
    }

    onFileInput(event: Event): void {
        const input = event.target as HTMLInputElement;
        const file = input.files?.[0];
        input.value = '';
        if (file) {
            void this.upload(file);
        }
    }

    onDragOver(event: DragEvent): void {
        event.preventDefault();
        this.dragOver.set(true);
    }

    onDrop(event: DragEvent): void {
        event.preventDefault();
        this.dragOver.set(false);
        const file = event.dataTransfer?.files?.[0];
        if (file) {
            void this.upload(file);
        }
    }

    async upload(file: File): Promise<void> {
        this.imageError.set(null);
        this.uploading.set(true);
        try {
            const result = await this.store.uploadBackgroundImage(file);
            if (result.ok) {
                // A new picture goes straight to the editor to be fitted.
                this.editorOpen.set(true);
            } else {
                this.imageError.set(result.message);
            }
        } finally {
            this.uploading.set(false);
        }
    }

    readonly min = FONT_SIZE_MIN;
    readonly max = FONT_SIZE_MAX;
    readonly families = FONT_FAMILIES.map((id) => ({ id, label: FONT_LABELS[id], stack: FONT_STACKS[id] }));
    readonly fontOptions: readonly SelectOption[] = FONT_FAMILIES.map((id) => ({ value: id, label: FONT_LABELS[id] }));
    readonly bubbleSwatches = BUBBLE_SWATCHES;

    fontStack(id: string): string {
        return FONT_STACKS[id as AppearanceFontFamily];
    }
    readonly backgroundSwatches = BACKGROUND_SWATCHES;
    readonly gradients = GRADIENT_PRESETS.map((id) => ({ id, css: GRADIENT_CSS[id] }));

    readonly bgPicker = computed(() => this.value().background.color ?? DEFAULT_BG_PICKER);

    setFontSize(raw: string): void {
        const n = Math.round(Number(raw));
        if (Number.isFinite(n)) {
            this.store.update({ font_size: Math.min(FONT_SIZE_MAX, Math.max(FONT_SIZE_MIN, n)) });
        }
    }

    stepFontSize(delta: number): void {
        this.setFontSize(String(this.value().font_size + delta));
    }

    setFontFamily(id: string): void {
        this.store.update({ font_family: id as AppearanceFontFamily });
    }

    /**
     * A colour from a swatch or the picker is opaque; it keeps the opacity already chosen, so trying
     * a few hues does not silently reset the transparency. The RGBA editor and Reset pass it whole.
     */
    pickBubble(which: 'own' | 'other', color: string): void {
        const current = which === 'own' ? this.value().own_bubble_color : this.value().other_bubble_color;
        const alpha = alphaOf(current);
        const hex = alpha < 255 ? `${stripAlpha(color)}${alpha.toString(16).padStart(2, '0')}` : color;
        this.setBubble(which, hex);
    }

    isSwatchOn(which: 'own' | 'other', swatch: string): boolean {
        const current = which === 'own' ? this.value().own_bubble_color : this.value().other_bubble_color;
        return stripAlpha(current) === swatch;
    }

    setBubble(which: 'own' | 'other', color: string | null): void {
        this.store.update(which === 'own' ? { own_bubble_color: color } : { other_bubble_color: color });
    }

    /** Null while readable. A solid chat background always is; a gradient behind a translucent bubble may not be. */
    private warningFor(color: string | null): string | null {
        if (!color) {
            return null;
        }
        const ratio = bubbleReadability(color, backdropSamples(this.value(), this.imageColor(), this.theme.backdrop()));
        if (ratio === null || ratio >= TEXT_CONTRAST) {
            return null;
        }
        return `Text may be hard to read on this colour over parts of your chat background (contrast ${ratio.toFixed(1)}:1; ${TEXT_CONTRAST}:1 is recommended). Raise the opacity or pick a different colour.`;
    }

    readonly ownWarning = computed(() => this.warningFor(this.value().own_bubble_color));
    readonly otherWarning = computed(() => this.warningFor(this.value().other_bubble_color));
    readonly ownDefault = DEFAULT_OWN_PICKER;
    readonly otherDefault = DEFAULT_OTHER_PICKER;

    setBackgroundDefault(): void {
        this.store.update({ background: { kind: 'default', color: null, gradient: null } });
    }

    setBackgroundColor(color: string): void {
        this.store.update({ background: { kind: 'color', color, gradient: null } });
    }

    setBackgroundGradient(gradient: AppearanceGradient): void {
        this.store.update({ background: { kind: 'gradient', color: null, gradient } });
    }

    async reset(): Promise<void> {
        const ok = await this.confirm.ask({
            title: 'Reset appearance?',
            message: 'Font, bubble colours and background will go back to the defaults.',
            confirmLabel: 'Reset',
            danger: true,
        });
        if (ok) {
            await this.store.reset();
        }
    }
}
