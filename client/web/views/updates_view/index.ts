// Copyright 2026 ProxyGrid
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//      http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

import {Localizer} from '@outline/infrastructure/i18n';
import {css, html, LitElement} from 'lit';
import {customElement, property} from 'lit/decorators.js';

import './update_panel';
import {UpdateService} from '../../app/updates';

/** Settings → Updates (desktop). */
@customElement('updates-view')
export class UpdatesView extends LitElement {
  @property({attribute: false}) updates: UpdateService | null = null;
  @property({type: Object}) localize: Localizer = (k: string) => k;

  static styles = css`
    :host {
      display: block;
      height: 100%;
      width: 100%;
      background-color: var(--outline-background);
      color: var(--outline-text-color);
      overflow: auto;
    }
  `;

  render() {
    return html`<update-panel
      variant="page"
      .updates=${this.updates}
      .localize=${this.localize}
    ></update-panel>`;
  }
}
