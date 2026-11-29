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
import {css, html, LitElement, nothing} from 'lit';
import {customElement, property, state} from 'lit/decorators.js';

import type {RoutingSession} from '../../app/platform';
import {formatBytes} from '../../app/proxygrid/api';
import {
  BrowserRoutingController,
  PROXYGRID_BROWSER_ID,
  RoutingBrowserChoice,
} from '../../app/proxygrid/browser_routing';
import {userMessage} from '../../app/proxygrid/errors';
import type {RoutingRegion} from '../../app/proxygrid/exits';

const POLL_MS = 3000;
const AUTO = '';

/**
 * Browser Routing: pick a browser, a country, then an exit IP (or Auto), and launch a new,
 * separate browser session whose traffic goes through that ProxyGrid VPN server. Lists the running
 * sessions with their measured exit IP and status.
 */
@customElement('browser-routing-panel')
export class BrowserRoutingPanel extends LitElement {
  @property({attribute: false}) controller: BrowserRoutingController | null =
    null;
  @property({type: Object}) localize: Localizer = (k: string) => k;
  /** Changes when the account refreshes, so the region list follows it. */
  @property({attribute: false}) accountVersion: unknown = null;

  @state() private browsers: RoutingBrowserChoice[] = [];
  @state() private sessions: RoutingSession[] = [];
  @state() private browserId = '';
  @state() private region = '';
  @state() private exitChoice = AUTO;
  @state() private busy = false;
  @state() private error = '';
  @state() private notice = '';

  private timer: ReturnType<typeof setInterval> | null = null;

  static styles = css`
    :host {
      display: block;
    }
    .card {
      background: var(--outline-card-background);
      border: var(--outline-hairline);
      border-radius: var(--grid-radius-lg);
      padding: 16px;
      display: flex;
      flex-direction: column;
      gap: 12px;
    }
    .section-title {
      font-size: 0.6875rem;
      font-weight: 600;
      letter-spacing: 0.08em;
      text-transform: uppercase;
      color: var(--outline-label-color);
      margin: 0;
    }
    p {
      margin: 0;
      font-size: 0.8125rem;
      line-height: 1.45;
      color: var(--outline-label-color);
    }
    label {
      font-size: 0.8125rem;
      font-weight: 600;
      display: flex;
      flex-direction: column;
      gap: 6px;
    }
    select {
      font: inherit;
      font-weight: 400;
      padding: 9px 10px;
      border-radius: var(--grid-radius-md);
      border: var(--outline-hairline);
      background: var(--outline-card-background);
      color: var(--outline-text-color);
    }
    .fixed-exit {
      font-weight: 400;
      font-size: 0.875rem;
      color: var(--outline-text-color);
    }
    .btn {
      font: inherit;
      font-weight: 600;
      font-size: 0.9375rem;
      padding: 11px 16px;
      border: 0;
      border-radius: var(--grid-radius-md);
      background: var(--grid-vpn);
      color: #fff;
      cursor: pointer;
    }
    .btn[disabled] {
      opacity: 0.6;
      cursor: progress;
    }
    .small {
      font: inherit;
      font-size: 0.8125rem;
      padding: 6px 10px;
      border-radius: var(--grid-radius-md);
      border: var(--outline-hairline);
      background: transparent;
      color: var(--outline-text-color);
      cursor: pointer;
    }
    ul {
      list-style: none;
      margin: 0;
      padding: 0;
      display: flex;
      flex-direction: column;
      gap: 8px;
    }
    li {
      border: var(--outline-hairline);
      border-radius: var(--grid-radius-md);
      padding: 10px 12px;
      display: grid;
      grid-template-columns: 1fr auto;
      gap: 4px 8px;
      align-items: center;
    }
    .name {
      font-weight: 600;
      font-size: 0.9375rem;
    }
    .meta {
      font-size: 0.8125rem;
      color: var(--outline-label-color);
    }
    .ip {
      font-family: var(--outline-mono-font-family, ui-monospace, monospace);
    }
    .chip {
      font-size: 0.75rem;
      font-weight: 600;
      padding: 2px 8px;
      border-radius: 999px;
      background: var(--grid-surface-inset);
    }
    .chip.connected {
      background: var(--grid-vpn-soft);
      color: var(--grid-vpn);
    }
    .chip.down {
      background: rgba(220, 38, 38, 0.12);
      color: #b91c1c;
    }
    .actions {
      display: flex;
      gap: 6px;
      justify-content: flex-end;
    }
    .error {
      color: #b91c1c;
    }
  `;

  connectedCallback() {
    super.connectedCallback();
    void this.load();
    this.timer = setInterval(() => void this.refresh(), POLL_MS);
  }

  disconnectedCallback() {
    super.disconnectedCallback();
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  private t(key: string, fallback: string, ...args: string[]): string {
    const s = this.localize(key, ...args);
    return s && s !== key ? s : fallback;
  }

  private get regions(): RoutingRegion[] {
    return this.controller?.regions() ?? [];
  }

  private async load() {
    if (!this.controller) return;
    try {
      this.browsers = await this.controller.browsers();
      if (!this.browserId) {
        this.browserId =
          this.browsers.find(b => b.id !== PROXYGRID_BROWSER_ID)?.id ??
          this.browsers[0]?.id ??
          '';
      }
    } catch (e) {
      this.error = userMessage(e);
    }
    await this.refresh();
  }

  private async refresh() {
    if (!this.controller) return;
    try {
      this.sessions = await this.controller.list();
    } catch {
      // Keep the last list; the next poll retries.
    }
  }

  private selectedRegion(): RoutingRegion | undefined {
    const regions = this.regions;
    return regions.find(r => r.region === this.region) ?? regions[0];
  }

  private async launch() {
    const region = this.selectedRegion();
    if (!this.controller || !region || !this.browserId) return;
    this.busy = true;
    this.error = '';
    this.notice = '';
    try {
      const r = await this.controller.launch(
        this.browserId,
        region.region,
        this.exitChoice || null
      );
      if (r.kind === 'handed-off') {
        this.notice = this.t(
          'proxygridvpn-routing-handed-off',
          'ProxyGrid Browser is opening a profile on its own VPN route.'
        );
      } else if (r.kind === 'browser-not-installed') {
        this.error = this.t(
          'proxygridvpn-routing-no-pgb',
          'ProxyGrid Browser is not installed.'
        );
      }
      await this.refresh();
    } catch (e) {
      this.error = userMessage(e);
    } finally {
      this.busy = false;
    }
  }

  private async stop(id: string) {
    try {
      await this.controller?.stop(id);
    } catch (e) {
      this.error = userMessage(e);
    }
    await this.refresh();
  }

  private async checkExit(id: string) {
    try {
      await this.controller?.checkExit(id);
    } catch (e) {
      this.error = userMessage(e);
    }
    await this.refresh();
  }

  private renderExitPicker(region: RoutingRegion | undefined) {
    if (!region) return nothing;
    if (region.selectable) {
      return html`<label>
        ${this.t('proxygridvpn-routing-exit', 'Exit IP')}
        <select
          .value=${this.exitChoice}
          @change=${(e: Event) =>
            (this.exitChoice = (e.target as HTMLSelectElement).value)}
        >
          <option value=${AUTO}>
            ${this.t('proxygridvpn-routing-auto', 'Auto (least busy)')}
          </option>
          ${region.exits
            .filter(e => e.healthy)
            .map(e => html`<option value=${e.id}>${e.label}</option>`)}
        </select>
      </label>`;
    }
    // One exit: show it, never a made-up choice.
    const only = region.exits.find(e => e.healthy);
    return html`<label>
      ${this.t('proxygridvpn-routing-exit', 'Exit IP')}
      <span class="fixed-exit"
        >${only?.ip ??
        this.t(
          'proxygridvpn-routing-exit-after',
          "This location's server (IP shown after launch)"
        )}</span
      >
    </label>`;
  }

  private statusText(s: RoutingSession['status']): string {
    switch (s) {
      case 'connected':
        return this.t('proxygridvpn-routing-connected', 'Routed');
      case 'upstream_down':
        return this.t(
          'proxygridvpn-routing-down',
          'Server unreachable · blocked'
        );
      case 'stopped':
        return this.t('proxygridvpn-routing-stopped', 'Stopped');
      default:
        return this.t('proxygridvpn-routing-starting', 'Starting…');
    }
  }

  render() {
    if (!this.controller) return nothing;
    const regions = this.regions;
    const region = this.selectedRegion();
    return html`<div class="card">
      <p class="section-title">
        ${this.t('proxygridvpn-routing-title', 'Browser Routing')}
      </p>
      <p>
        ${this.t(
          'proxygridvpn-routing-explainer',
          "Opens a browser whose traffic goes through a ProxyGrid VPN server (proxy routing for that browser only, not a per-app VPN). It always starts in a new, separate profile: your other browser windows and profiles aren't touched. If the server can't be reached, that browser's pages fail to load; they never go direct."
        )}
      </p>
      <label>
        ${this.t('proxygridvpn-routing-browser', 'Browser')}
        <select
          .value=${this.browserId}
          @change=${(e: Event) =>
            (this.browserId = (e.target as HTMLSelectElement).value)}
        >
          ${this.browsers.map(
            b =>
              html`<option value=${b.id} ?selected=${b.id === this.browserId}>
                ${b.name}
              </option>`
          )}
        </select>
      </label>
      <label>
        ${this.t('proxygridvpn-routing-country', 'Country')}
        <select
          .value=${region?.region ?? ''}
          @change=${(e: Event) => {
            this.region = (e.target as HTMLSelectElement).value;
            // A new country has its own exits: go back to Auto.
            this.exitChoice = AUTO;
          }}
        >
          ${regions.map(
            r =>
              html`<option
                value=${r.region}
                ?selected=${r.region === region?.region}
              >
                ${r.label}
              </option>`
          )}
        </select>
      </label>
      ${this.browserId === PROXYGRID_BROWSER_ID
        ? nothing
        : this.renderExitPicker(region)}
      <button
        class="btn"
        ?disabled=${this.busy || !region || !this.browserId}
        @click=${() => {
          void this.launch();
        }}
      >
        ${this.busy
          ? this.t('proxygridvpn-routing-launching', 'Launching…')
          : this.t('proxygridvpn-routing-launch', 'Launch browser')}
      </button>
      ${this.error
        ? html`<p class="error" role="alert">${this.error}</p>`
        : nothing}
      ${this.notice ? html`<p role="status">${this.notice}</p>` : nothing}
      ${this.sessions.length
        ? html`<ul>
            ${this.sessions.map(
              s =>
                html`<li>
                  <span class="name">${s.browserName} · ${s.regionLabel}</span>
                  <span
                    class="chip ${s.status === 'connected'
                      ? 'connected'
                      : s.status === 'upstream_down'
                        ? 'down'
                        : ''}"
                    >${this.statusText(s.status)}</span
                  >
                  <span class="meta">
                    ${this.t('proxygridvpn-routing-exit-ip', 'Exit IP')}:
                    <span class="ip"
                      >${s.exitIp ??
                      this.t(
                        'proxygridvpn-routing-unknown',
                        'not measured'
                      )}</span
                    >
                    · ↑${formatBytes(s.bytesUp)} ↓${formatBytes(s.bytesDown)}
                  </span>
                  <span class="actions">
                    <button
                      class="small"
                      @click=${() => {
                        void this.checkExit(s.id);
                      }}
                    >
                      ${this.t('proxygridvpn-routing-check', 'Check IP')}
                    </button>
                    <button
                      class="small"
                      @click=${() => {
                        void this.stop(s.id);
                      }}
                    >
                      ${this.t('proxygridvpn-routing-stop', 'Stop')}
                    </button>
                  </span>
                </li>`
            )}
          </ul>`
        : nothing}
    </div>`;
  }
}
