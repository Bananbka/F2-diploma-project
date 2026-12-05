import {
    afterNextRender,
    ChangeDetectionStrategy,
    Component,
    computed,
    effect,
    ElementRef,
    inject,
    signal,
    viewChild,
} from '@angular/core';
import { ArrowLeft, ChevronRight, Info, LucideAngularModule, Search, TriangleAlert, X } from 'lucide-angular';

import { findArticle, HelpService } from '../../core/help/help.service';
import { articleSearchText, HelpArticle, HelpBlock, HelpLinkTarget } from '../../core/help/help-article.model';
import { HELP_ARTICLES, HELP_CATEGORIES } from '../../core/help/help-articles';
import { DismissOnEscapeDirective } from '../../shared/ui/dismiss/dismiss-on-escape.directive';
import { trapTab } from '../../shared/ui/focus-trap';
import { SettingsService } from '../settings/settings.service';

interface IndexGroup {
    readonly id: string;
    readonly label: string;
    readonly articles: readonly HelpArticle[];
}

/**
 * The in-app help centre: an index of articles by category with a search box, and an article view. It
 * is a dialog over whatever the user is doing, opened by `HelpService`. Articles are structured data
 * (`core/help`), rendered with plain template blocks, so nothing is ever bound as HTML.
 */
@Component({
    selector: 'app-help-centre',
    imports: [LucideAngularModule, DismissOnEscapeDirective],
    templateUrl: './help-centre.component.html',
    styleUrl: './help-centre.component.scss',
    changeDetection: ChangeDetectionStrategy.OnPush,
})
export class HelpCentreComponent {
    protected readonly help = inject(HelpService);
    private readonly settings = inject(SettingsService);
    private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
    private readonly searchInput = viewChild<ElementRef<HTMLInputElement>>('searchInput');
    private readonly heading = viewChild<ElementRef<HTMLElement>>('articleHeading');
    private readonly body = viewChild<ElementRef<HTMLElement>>('body');

    readonly query = signal('');

    readonly article = computed(() => findArticle(this.help.slug()));

    /** Index entries, filtered by the search box and grouped by category in display order. */
    readonly groups = computed<IndexGroup[]>(() => {
        const terms = this.query().trim().toLowerCase().split(/\s+/).filter(Boolean);
        const matching = HELP_ARTICLES.filter((article) => {
            if (terms.length === 0) {
                return true;
            }
            const haystack = articleSearchText(article);
            return terms.every((term) => haystack.includes(term));
        });
        return HELP_CATEGORIES.map((category) => ({
            id: category.id,
            label: category.label,
            articles: matching.filter((article) => article.category === category.id),
        })).filter((group) => group.articles.length > 0);
    });

    readonly resultCount = computed(() => this.groups().reduce((total, group) => total + group.articles.length, 0));
    readonly isSearching = computed(() => this.query().trim().length > 0);

    readonly backIcon = ArrowLeft;
    readonly closeIcon = X;
    readonly searchIcon = Search;
    readonly chevronIcon = ChevronRight;
    readonly infoIcon = Info;
    readonly warnIcon = TriangleAlert;

    constructor() {
        afterNextRender(() => this.searchInput()?.nativeElement.focus());
        // Opening an article starts at its top with focus on its title; going back to the index puts
        // focus on the search box again.
        effect(() => {
            const open = this.article();
            queueMicrotask(() => {
                this.body()?.nativeElement.scrollTo({ top: 0 });
                if (open) {
                    this.heading()?.nativeElement.focus({ preventScroll: true });
                } else {
                    this.searchInput()?.nativeElement.focus({ preventScroll: true });
                }
            });
        });
    }

    onQuery(value: string): void {
        this.query.set(value);
    }

    openArticle(article: HelpArticle): void {
        this.help.open(article.slug);
    }

    follow(target: HelpLinkTarget): void {
        if ('slug' in target) {
            this.help.open(target.slug);
        } else {
            this.help.close();
            this.settings.open(target.settings);
        }
    }

    labelOf(block: Extract<HelpBlock, { type: 'link' }>): string {
        return 'slug' in block.to ? block.label : `${block.label} (Settings)`;
    }

    onKeydown(event: KeyboardEvent): void {
        trapTab(event, this.host.nativeElement);
    }
}
