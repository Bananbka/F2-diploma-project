import { ChangeDetectionStrategy, Component, inject } from '@angular/core';

import { HelpService } from '../../core/help/help.service';
import { HelpCentreComponent } from './help-centre.component';

/** Mounted once in the app root; renders the help centre while the service says it is open. */
@Component({
    selector: 'app-help-centre-host',
    imports: [HelpCentreComponent],
    template: `
        @if (help.isOpen()) {
            <app-help-centre />
        }
    `,
    changeDetection: ChangeDetectionStrategy.OnPush,
})
export class HelpCentreHostComponent {
    protected readonly help = inject(HelpService);
}
