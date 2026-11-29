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
  LaunchResult,
  PROXYGRID_BROWSER_ID,
  RoutingBrowserChoice,
} from '../../app/proxygrid/browser_routing';
import {userMessage} from '../../app/proxygrid/errors';
import type {
  CatalogCountry,
  CatalogLocation,
  RoutingChoice,
} from '../../app/proxygrid/exits';

const POLL_MS = 3000;
const CATALOG_MS = 60_000;
const AUTO = '';

/**
 * Browser Routing: pick a browser, then a country, a location (or Auto) and an exit (or Auto),
 * and launch a new, separate browser session whose traffic goes through that ProxyGrid VPN exit.
 * Running sessions keep their exit (sticky) and show their measured exit IP and status.
 */
@customElement('browser-routing-panel')
export class BrowserRoutingPanel extends LitElement {
  @property({attribute: false}) controller: BrowserRoutingController | null =
    null;
  @property({type: Object}) localize: Localizer = (k: string) => k;
  /** Changes when the account refreshes, so the fallback catalog follows it. */
  @property({attribute: false}) accountVersion: unknown = null;

  @state() private browsers: RoutingBrowserChoice[] = [];
  @state() private sessions: RoutingSession[] = [];
  @state() private browserId = '';
  @state() private country = '';
  @state() private location = AUTO;
  @state() private exitId = AUTO;
  @state() private busy = false;
  @state() private error = '';
  @state() private notice = '';
  @state() private catalogTick = 0;

  private timer: ReturnType<typeof setInterval> | null = null;
  private catalogTimer: ReturnType<typeof setInterval> | null = null;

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
    this.timer = setInterval(() => {
      void this.refresh();
    }, POLL_MS);
    this.catalogTimer = setInterval(() => {
      void this.loadCatalog();
    }, CATALOG_MS);
  }

  disconnectedCallback() {
    super.disconnectedCallback();
    if (this.timer) clearInterval(this.timer);
    if (this.catalogTimer) clearInterval(this.catalogTimer);
    this.timer = this.catalogTimer = null;
  }

  private t(key: string, fallback: string, ...args: string[]): string {
    const s = this.localize(key, ...args);
    return s && s !== key ? s : fallback;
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
    await Promise.all([this.loadCatalog(), this.refresh()]);
  }

  private async loadCatalog() {
    try {
      await this.controller?.catalog();
    } catch {
      // Keep the last catalog (or the region fallback).
    }
    this.catalogTick++;
  }

  private async refresh() {
    if (!this.controller) return;
    try {
      this.sessions = await this.controller.list();
    } catch {
      // Keep the last list; the next poll retries.
    }
  }

  private get countries(): CatalogCountry[] {
    return this.controller?.catalogNow.countries ?? [];
  }

  private selectedCountry(): CatalogCountry | undefined {
    return (
      this.countries.find(c => c.country === this.country) ??
      this.countries.find(c => c.available) ??
      this.countries[0]
    );
  }

  /** The location whose exits are offered: the chosen one, or the only one. */
  private exitLocation(country?: CatalogCountry): CatalogLocation | undefined {
    if (!country) return undefined;
    if (this.location) {
      return country.locations.find(l => l.location === this.location);
    }
    return country.locations.length === 1 ? country.locations[0] : undefined;
  }

  private choice(): RoutingChoice | null {
    const country = this.selectedCountry();
    if (!country) return null;
    return {
      country: country.country,
      location: this.location || null,
      exitId: this.exitId || null,
    };
  }

  private showResult(r: LaunchResult) {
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
    } else if (r.notice) {
      this.notice = r.notice;
    }
  }

  private async run(fn: () => Promise<void>) {
    this.busy = true;
    this.error = '';
    this.notice = '';
    try {
      await fn();
    } catch (e) {
      this.error =
        e instanceof Error && !('status' in e) ? e.message : userMessage(e);
    } finally {
      this.busy = false;
      await this.refresh();
    }
  }

  private launch() {
    const choice = this.choice();
    if (!this.controller || !choice || !this.browserId) return;
    return this.run(async () => {
      this.showResult(await this.controller!.launch(this.browserId, choice));
    });
  }

  private switchTo(id: string) {
    const choice = this.choice();
    if (!this.controller || !choice) return;
    return this.run(async () => {
      this.showResult(await this.controller!.switchSession(id, choice));
    });
  }

  private stop(id: string) {
    return this.run(async () => {
      await this.controller?.stop(id);
    });
  }

  private checkExit(id: string) {
    return this.run(async () => {
      await this.controller?.checkExit(id);
    });
  }

  private renderLocationPicker(country: CatalogCountry) {
    if (country.locations.length === 1) {
      return html`<label>
        ${this.t('proxygridvpn-routing-location', 'Location')}
        <span class="fixed-exit">${country.locations[0].label}</span>
      </label>`;
    }
    return html`<label>
      ${this.t('proxygridvpn-routing-location', 'Location')}
      <select
        @change=${(e: Event) => {
          this.location = (e.target as HTMLSelectElement).value;
          // Another location has its own exits: back to Auto.
          this.exitId = AUTO;
        }}
      >
        <option value=${AUTO} ?selected=${!this.location}>
          ${country.label}: ${this.t('proxygridvpn-routing-auto', 'Auto')}
        </option>
        ${country.locations.map(
          l =>
            html`<option
              value=${l.location}
              ?selected=${l.location === this.location}
              ?disabled=${!l.available}
            >
              ${l.label}${l.available
                ? ''
                : ` (${this.t('proxygridvpn-routing-unavailable', 'unavailable')})`}
            </option>`
        )}
      </select>
    </label>`;
  }

  private renderExitPicker(location: CatalogLocation | undefined) {
    if (!location) {
      return html`<label>
        ${this.t('proxygridvpn-routing-exit', 'Exit IP')}
        <span class="fixed-exit"
          >${this.t(
            'proxygridvpn-routing-exit-auto',
            'Auto (the server picks a healthy exit)'
          )}</span
        >
      </label>`;
    }
    if (location.exits.length === 1) {
      // One exit: show it, never a made-up choice.
      const only = location.exits[0];
      return html`<label>
        ${this.t('proxygridvpn-routing-exit', 'Exit IP')}
        <span class="fixed-exit"
          >${only.ipv4
            ? `${only.label} · ${only.ipv4}`
            : this.t(
                'proxygridvpn-routing-exit-after',
                "This location's server (IP shown after launch)"
              )}</span
        >
      </label>`;
    }
    return html`<label>
      ${this.t('proxygridvpn-routing-exit', 'Exit IP')}
      <select
        @change=${(e: Event) =>
          (this.exitId = (e.target as HTMLSelectElement).value)}
      >
        <option value=${AUTO} ?selected=${!this.exitId}>
          ${this.t('proxygridvpn-routing-auto-least', 'Auto (least busy)')}
        </option>
        ${location.exits.map(
          e =>
            html`<option
              value=${e.id ?? ''}
              ?selected=${e.id === this.exitId}
              ?disabled=${!e.available}
            >
              ${e.label}${e.ipv4 ? ` · ${e.ipv4}` : ''}${e.available
                ? e.load
                  ? ` · ${e.load}`
                  : ''
                : ` (${this.t('proxygridvpn-routing-unavailable', 'unavailable')})`}
            </option>`
        )}
      </select>
    </label>`;
  }

  private statusText(s: RoutingSession): string {
    switch (s.status) {
      case 'connected':
        return this.t('proxygridvpn-routing-connected', 'Routed');
      case 'upstream_down':
        return this.t(
          'proxygridvpn-routing-down',
          'Exit unreachable · blocked'
        );
      case 'exit_mismatch':
        return this.t('proxygridvpn-routing-mismatch', 'Exit IP mismatch');
      case 'stopped':
        return this.t('proxygridvpn-routing-stopped', 'Stopped');
      default:
        return this.t('proxygridvpn-routing-starting', 'Starting…');
    }
  }

  private renderSession(s: RoutingSession) {
    const bad = s.status === 'upstream_down' || s.status === 'exit_mismatch';
    return html`<li>
      <span class="name">${s.browserName} · ${s.regionLabel}</span>
      <span
        class="chip ${s.status === 'connected'
          ? 'connected'
          : bad
            ? 'down'
            : ''}"
        >${this.statusText(s)}</span
      >
      <span class="meta">
        ${s.exitLabel ? html`${s.exitLabel} · ` : nothing}
        ${this.t('proxygridvpn-routing-exit-ip', 'Exit IP')}:
        <span class="ip"
          >${s.exitIp ??
          this.t('proxygridvpn-routing-unknown', 'not measured')}</span
        >
        ${s.status === 'exit_mismatch' && s.expectedExitIp
          ? html`<span class="error">
              (${this.t('proxygridvpn-routing-expected', 'expected')}
              ${s.expectedExitIp})</span
            >`
          : nothing}
        · ↑${formatBytes(s.bytesUp)} ↓${formatBytes(s.bytesDown)}
      </span>
      <span class="actions">
        <button
          class="small"
          ?disabled=${this.busy}
          @click=${() => this.checkExit(s.id)}
        >
          ${this.t('proxygridvpn-routing-check', 'Check IP')}
        </button>
        <button
          class="small"
          ?disabled=${this.busy}
          title=${this.t(
            'proxygridvpn-routing-switch-hint',
            'Restart this browser on the exit selected above'
          )}
          @click=${() => this.switchTo(s.id)}
        >
          ${this.t('proxygridvpn-routing-switch', 'Switch exit')}
        </button>
        <button
          class="small"
          ?disabled=${this.busy}
          @click=${() => this.stop(s.id)}
        >
          ${this.t('proxygridvpn-routing-stop', 'Stop')}
        </button>
      </span>
    </li>`;
  }

  render() {
    if (!this.controller) return nothing;
    void this.catalogTick;
    const countries = this.countries;
    const country = this.selectedCountry();
    return html`<div class="card">
      <p class="section-title">
        ${this.t('proxygridvpn-routing-title', 'Browser Routing')}
      </p>
      <p>
        ${this.t(
          'proxygridvpn-routing-explainer',
          "Opens a browser whose traffic goes through a ProxyGrid VPN exit (proxy routing for that browser only, not a per-app VPN). Each browser starts in a new, separate profile and keeps its exit until you stop or switch it; your other browser windows and profiles aren't touched. If the exit can't be reached, that browser's pages fail to load; they never go direct."
        )}
      </p>
      <label>
        ${this.t('proxygridvpn-routing-browser', 'Browser')}
        <select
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
          @change=${(e: Event) => {
            this.country = (e.target as HTMLSelectElement).value;
            this.location = AUTO;
            this.exitId = AUTO;
          }}
        >
          ${countries.map(
            c =>
              html`<option
                value=${c.country}
                ?selected=${c.country === country?.country}
                ?disabled=${!c.available}
              >
                ${c.label}
              </option>`
          )}
        </select>
      </label>
      ${country ? this.renderLocationPicker(country) : nothing}
      ${this.renderExitPicker(this.exitLocation(country))}
      <button
        class="btn"
        ?disabled=${this.busy || !country || !this.browserId}
        @click=${() => this.launch()}
      >
        ${this.busy
          ? this.t('proxygridvpn-routing-launching', 'Working…')
          : this.t('proxygridvpn-routing-launch', 'Launch browser')}
      </button>
      ${this.error
        ? html`<p class="error" role="alert">${this.error}</p>`
        : nothing}
      ${this.notice ? html`<p role="status">${this.notice}</p>` : nothing}
      ${this.sessions.length
        ? html`<ul>
            ${this.sessions.map(s => this.renderSession(s))}
          </ul>`
        : nothing}
    </div>`;
  }
}
