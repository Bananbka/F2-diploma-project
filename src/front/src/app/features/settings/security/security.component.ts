import { ChangeDetectionStrategy, Component } from '@angular/core';

import { HelpTipComponent } from '../../../shared/ui/help-tip/help-tip.component';
import { ChangePasswordComponent } from '../change-password/change-password.component';
import { DevicesComponent } from '../devices/devices.component';

/** The Security tab: password, devices and the prekey, plus a one-line pointer to safety numbers. */
@Component({
    selector: 'app-security',
    imports: [HelpTipComponent, ChangePasswordComponent, DevicesComponent],
    template: `
        <app-change-password />
        <app-devices />

        <p class="note">
            Verify a contact's keys from the shield in a chat.
            <app-help-tip key="safetyNumbersHub" />
        </p>
    `,
    styles: `
        :host {
            display: block;
        }

        app-devices {
            display: block;
            margin-top: 1rem;
        }

        .note {
            margin: 1.5rem 0 0;
            color: var(--muted-foreground);
            font-size: 0.8125rem;
            line-height: 1.55;
        }
    `,
    changeDetection: ChangeDetectionStrategy.OnPush,
})
export class SecurityComponent {}
