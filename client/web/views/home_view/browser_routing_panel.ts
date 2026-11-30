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

import type {ProxyGridAccountState} from '../../app/proxygrid/account';
import {formatBytes} from '../../app/proxygrid/api';
import {
  BrowserRoutingController,
  LaunchResult,
  PROXYGRID_BROWSER_ID,
  RoutingBrowserChoice,
} from '../../app/proxygrid/browser_routing';
import {userMessage} from '../../app/proxygrid/errors';
import {flagIcon, flagStyles} from '../../app/proxygrid/flags';
import type {RoutingSession} from '../../app/proxygrid/routing_types';

const POLL_MS = 3000;
const CATALOG_MS = 60_000;
const AUTO = '';
const PREF_COUNTRY = 'proxygrid_routing_country';

function readPref(name: string): string | null {
  try {
    return window.localStorage.getItem(name);
  } catch {
    return null;
  }
}

function writePref(name: string, value: string) {
  try {
    window.localStorage.setItem(name, value);
  } catch {
    // Not persisted; the choice still applies for this run.
  }
}

/**
 * Browser Routing with a strict country lock: one selected country, and every managed browser
 * gets an exit in that country only (distinct exits while enough exist). Shows the country's
 * exits, the routes with their verified exit IPs, and per-route controls.
 */
@customElement('browser-routing-panel')
export class BrowserRoutingPanel extends LitElement {
  @property({attribute: false}) controller: BrowserRoutingController | null =
    null;
  @property({type: Object}) localize: Localizer = (k: string) => k;
  /** The account state (for the shared data allowance and the region fallback). */
  @property({attribute: false}) accountVersion: ProxyGridAccountState | null =
    null;

  @state() private browsers: RoutingBrowserChoice[] = [];
  @state() private sessions: RoutingSession[] = [];
  @state() private selected = new Set<string>();
  @state() private exitFor = new Map<string, string>();
  @state() private busy = false;
  @state() private error = '';
  @state() private notices: string[] = [];
  @state() private tick = 0;

  private timer: ReturnType<typeof setInterval> | null = null;
  private catalogTimer: ReturnType<typeof setInterval> | null = null;

  static styles = [
    flagStyles,
    css`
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
      .country-pick {
        display: flex;
        align-items: center;
        gap: 8px;
        font-size: 1rem;
      }
      .country-pick select {
        flex: 1;
        min-width: 0;
        font-size: 0.8125rem;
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
      .row {
        display: flex;
        gap: 8px;
        flex-wrap: wrap;
        align-items: center;
      }
      .exits {
        display: flex;
        flex-wrap: wrap;
        gap: 6px;
      }
      .exit {
        font-size: 0.8125rem;
        padding: 4px 8px;
        border-radius: var(--grid-radius-md);
        border: var(--outline-hairline);
      }
      .exit.down {
        opacity: 0.55;
        text-decoration: line-through;
      }
      .browser-row {
        display: grid;
        grid-template-columns: auto 1fr auto;
        gap: 8px;
        align-items: center;
        font-size: 0.875rem;
      }
      table {
        width: 100%;
        border-collapse: collapse;
        font-size: 0.8125rem;
      }
      th,
      td {
        text-align: start;
        padding: 6px 4px;
        border-bottom: var(--outline-hairline);
        vertical-align: top;
      }
      th {
        color: var(--outline-label-color);
        font-weight: 600;
      }
      .switch {
        display: flex;
        align-items: center;
        gap: 8px;
        font-size: 0.875rem;
        font-weight: 600;
        flex-direction: row;
      }
      .note {
        font-size: 0.75rem;
      }
    `,
  ];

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
    const c = this.controller;
    if (!c) return;
    try {
      this.browsers = await c.browsers();
      if (!this.selected.size) {
        this.selected = new Set(
          this.browsers
            .filter(b => b.id !== PROXYGRID_BROWSER_ID)
            .map(b => b.id)
        );
      }
    } catch (e) {
      this.error = userMessage(e);
    }
    await this.loadCatalog();
    if (!c.country) {
      const saved = readPref(PREF_COUNTRY);
      const countries = c.catalogNow.countries;
      const pick =
        countries.find(x => x.country === saved) ??
        countries.find(x => x.available) ??
        countries[0];
      if (pick) await c.setCountry(pick.country);
    }
    await this.refresh();
  }

  private async loadCatalog() {
    try {
      await this.controller?.catalog();
    } catch {
      // Keep the last catalog (or the region fallback).
    }
    this.tick++;
  }

  private async refresh() {
    const c = this.controller;
    if (!c) return;
    try {
      this.sessions = await c.list();
      const moved = await c.handleFailures(this.sessions);
      if (moved.length) {
        this.notices = [...this.notices, ...moved];
        this.sessions = await c.list();
      }
    } catch {
      // Keep the last list; the next poll retries.
    }
  }

  private async run(fn: () => Promise<void>) {
    this.busy = true;
    this.error = '';
    this.notices = [];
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

  private noteResults(results: LaunchResult[], errors: string[] = []) {
    const out: string[] = [];
    for (const r of results) {
      if (r.kind === 'session' && r.notice) out.push(r.notice);
      if (r.kind === 'handed-off') {
        out.push(
          this.t(
            'proxygridvpn-routing-handed-off',
            `ProxyGrid Browser is opening a profile on ${r.handoff.exitLabel} (its own VPN route).`
          )
        );
      }
      if (r.kind === 'browser-not-installed') {
        out.push(
          this.t(
            'proxygridvpn-routing-no-pgb',
            'ProxyGrid Browser is not installed.'
          )
        );
      }
    }
    this.notices = [...this.notices, ...out];
    if (errors.length) this.error = errors.join('\n');
  }

  private changeCountry(country: string) {
    const c = this.controller;
    if (!c || country === c.country) return;
    const running = this.sessions.filter(s => s.status !== 'stopped').length;
    const label =
      c.catalogNow.countries.find(x => x.country === country)?.label ?? country;
    if (
      running &&
      !window.confirm(
        this.t(
          'proxygridvpn-routing-country-confirm',
          `Changing the country stops all ${running} browser routes (their pages stop loading) and starts them again in ${label}. Continue?`
        )
      )
    ) {
      this.tick++;
      return;
    }
    return this.run(async () => {
      writePref(PREF_COUNTRY, country);
      this.exitFor = new Map();
      const r = await c.setCountry(country);
      if (r.stopped) {
        this.notices = [
          `All ${r.stopped} browser routes were stopped and reassigned in ${label}.`,
        ];
      }
      this.noteResults(r.results, r.errors);
    });
  }

  private autoAssign() {
    const c = this.controller;
    if (!c) return;
    return this.run(async () => {
      const running = new Set(
        this.sessions.filter(s => s.status !== 'failed').map(s => s.browserId)
      );
      const ids = this.browsers
        .map(b => b.id)
        .filter(id => this.selected.has(id) && !running.has(id));
      const results: LaunchResult[] = [];
      const errors: string[] = [];
      for (const id of ids) {
        const manual = this.exitFor.get(id) || null;
        try {
          results.push(await c.launch(id, manual));
        } catch (e) {
          const name = this.browsers.find(b => b.id === id)?.name ?? id;
          errors.push(`${name}: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
      if (!ids.length) {
        this.notices = [
          this.t(
            'proxygridvpn-routing-nothing',
            'Every selected browser already has a route.'
          ),
        ];
      }
      this.noteResults(results, errors);
    });
  }

  private turnOff() {
    return this.run(async () => {
      await this.controller?.stopAll();
      this.notices = [
        this.t('proxygridvpn-routing-off', 'All browser routes are stopped.'),
      ];
    });
  }

  private addBrowser() {
    return this.run(async () => {
      const b = await this.controller?.addBrowser();
      if (b) {
        this.browsers = (await this.controller?.browsers()) ?? this.browsers;
        this.selected = new Set([...this.selected, b.id]);
      }
    });
  }

  private toggleBrowser(id: string, on: boolean) {
    const next = new Set(this.selected);
    if (on) next.add(id);
    else next.delete(id);
    this.selected = next;
  }

  private statusText(s: RoutingSession): string {
    switch (s.status) {
      case 'connected':
        return s.verified
          ? this.t('proxygridvpn-routing-connected', 'Connected · verified')
          : this.t('proxygridvpn-routing-unverified', 'Not verified');
      case 'failed':
        return this.t('proxygridvpn-routing-failed', 'Failed · blocked');
      case 'stopped':
        return this.t('proxygridvpn-routing-stopped', 'Stopped');
      default:
        return this.t('proxygridvpn-routing-verifying', 'Verifying exit…');
    }
  }

  private renderRoutes() {
    const c = this.controller!;
    const handoffs = c.handedOff;
    if (!this.sessions.length && !handoffs.length) return nothing;
    return html`<table>
      <thead>
        <tr>
          <th>${this.t('proxygridvpn-routing-browser', 'Browser')}</th>
          <th>${this.t('proxygridvpn-routing-exit', 'Exit')}</th>
          <th>${this.t('proxygridvpn-routing-verified-ip', 'Verified IP')}</th>
          <th>${this.t('proxygridvpn-routing-status', 'Status')}</th>
          <th>${this.t('proxygridvpn-routing-data', 'Data')}</th>
          <th></th>
        </tr>
      </thead>
      <tbody>
        ${this.sessions.map(
          s =>
            html`<tr>
              <td>${s.browserName}</td>
              <td>${s.exitLabel ?? s.regionLabel}</td>
              <td class="ip">
                ${s.verified && s.exitIp
                  ? s.exitIp
                  : html`<span class="meta">—</span>`}
              </td>
              <td>
                <span
                  class="chip ${s.status === 'connected' && s.verified
                    ? 'connected'
                    : s.status === 'failed'
                      ? 'down'
                      : ''}"
                  >${this.statusText(s)}</span
                >
                ${s.error
                  ? html`<div class="error note">${s.error}</div>`
                  : nothing}
              </td>
              <td class="meta">
                ↑${formatBytes(s.bytesUp)} ↓${formatBytes(s.bytesDown)}
              </td>
              <td class="actions">
                <button
                  class="small"
                  ?disabled=${this.busy || s.status === 'failed'}
                  @click=${() =>
                    this.run(async () => {
                      await c.checkExit(s.id);
                    })}
                >
                  ${this.t('proxygridvpn-routing-verify', 'Verify')}
                </button>
                <button
                  class="small"
                  ?disabled=${this.busy}
                  @click=${() =>
                    this.run(async () => {
                      this.noteResults([await c.restart(s.id)]);
                    })}
                >
                  ${this.t('proxygridvpn-routing-restart', 'Restart')}
                </button>
                <button
                  class="small"
                  ?disabled=${this.busy}
                  @click=${() =>
                    this.run(async () => {
                      await c.stop(s.id);
                    })}
                >
                  ${this.t('proxygridvpn-routing-stop', 'Stop')}
                </button>
              </td>
            </tr>`
        )}
        ${handoffs.map(
          h =>
            html`<tr>
              <td>ProxyGrid Browser</td>
              <td>${h.exitLabel}</td>
              <td class="meta">
                ${this.t(
                  'proxygridvpn-routing-pgb-verifies',
                  'checked by ProxyGrid Browser'
                )}
              </td>
              <td>
                <span class="chip"
                  >${this.t('proxygridvpn-routing-handed', 'Handed off')}</span
                >
              </td>
              <td></td>
              <td></td>
            </tr>`
        )}
      </tbody>
    </table>`;
  }

  render() {
    const c = this.controller;
    if (!c) return nothing;
    void this.tick;
    const catalog = c.catalogNow;
    const countries = catalog.countries;
    const exits = c.exits(catalog);
    const healthy = exits.filter(e => e.available);
    const remaining = this.accountVersion?.status?.remaining_bytes;
    return html`<div class="card">
      <div class="row" style="justify-content: space-between">
        <p class="section-title">
          ${this.t('proxygridvpn-routing-title', 'Browser Routing')}
        </p>
        <button
          class="small"
          ?disabled=${this.busy || !this.sessions.length}
          @click=${() => this.turnOff()}
        >
          ${this.t('proxygridvpn-routing-turn-off', 'Stop all routes')}
        </button>
      </div>
      <p>
        ${this.t(
          'proxygridvpn-routing-explainer',
          "Pick one country. Each browser you choose opens in its own new, separate profile and gets an exit IP in that country only, a different one per browser while enough exits are available. Your personal browser profiles, cookies, extensions and bookmarks aren't touched. This routes each browser through the VPN as a proxy; it isn't a VPN for the whole computer. If an exit can't be reached, that browser's pages stop loading; they never go direct or through another country."
        )}
      </p>
      <label>
        ${this.t('proxygridvpn-routing-country', 'Country')}
        <span class="country-pick">
          ${flagIcon(c.country)}
          <select
            ?disabled=${this.busy}
            @change=${(e: Event) =>
              this.changeCountry((e.target as HTMLSelectElement).value)}
          >
            ${countries.map(
              x =>
                html`<option
                  value=${x.country}
                  ?selected=${x.country === c.country}
                  ?disabled=${!x.available}
                >
                  ${x.label}
                </option>`
            )}
          </select>
        </span>
      </label>
      <div>
        <p class="meta">
          ${this.t('proxygridvpn-routing-exits', 'Exits in this country')}
          (${healthy.length}
          ${this.t('proxygridvpn-routing-healthy', 'healthy')})
        </p>
        <div class="exits">
          ${exits.map(
            e =>
              html`<span class="exit ${e.available ? '' : 'down'}"
                >${e.label}${e.ipv4
                  ? html` · <span class="ip">${e.ipv4}</span>`
                  : nothing}${e.load ? ` · ${e.load}` : ''}</span
              >`
          )}
        </div>
        ${catalog.source === 'regions'
          ? html`<p class="note">
              ${this.t(
                'proxygridvpn-routing-one-exit',
                'One exit per location for now; more exits appear here as they come online.'
              )}
            </p>`
          : nothing}
      </div>
      <div>
        <p class="meta">
          ${this.t('proxygridvpn-routing-browsers', 'Browsers')}
        </p>
        ${this.browsers.map(
          b =>
            html`<div class="browser-row">
              <input
                type="checkbox"
                .checked=${this.selected.has(b.id)}
                @change=${(e: Event) =>
                  this.toggleBrowser(
                    b.id,
                    (e.target as HTMLInputElement).checked
                  )}
                aria-label=${b.name}
              />
              <span>${b.name}</span>
              <select
                aria-label=${`${b.name} exit`}
                @change=${(e: Event) => {
                  const m = new Map(this.exitFor);
                  m.set(b.id, (e.target as HTMLSelectElement).value);
                  this.exitFor = m;
                }}
              >
                <option value=${AUTO}>
                  ${this.t('proxygridvpn-routing-auto', 'Auto')}
                </option>
                ${healthy.map(
                  e =>
                    html`<option
                      value=${e.key}
                      ?selected=${this.exitFor.get(b.id) === e.key}
                    >
                      ${e.label}
                    </option>`
                )}
              </select>
            </div>`
        )}
        <button
          class="small"
          ?disabled=${this.busy}
          @click=${() => this.addBrowser()}
        >
          ${this.t('proxygridvpn-routing-add-browser', 'Add a browser…')}
        </button>
      </div>
      <label class="switch">
        <input
          type="checkbox"
          .checked=${c.failover}
          @change=${(e: Event) => {
            c.failover = (e.target as HTMLInputElement).checked;
            this.tick++;
          }}
        />
        ${this.t(
          'proxygridvpn-routing-failover',
          'If an exit fails, switch that browser to another exit in the same country'
        )}
      </label>
      <div class="row">
        <button
          class="btn"
          ?disabled=${this.busy || !c.country || !healthy.length}
          @click=${() => this.autoAssign()}
        >
          ${this.busy
            ? this.t('proxygridvpn-routing-working', 'Working…')
            : this.t('proxygridvpn-routing-assign', 'Auto Assign')}
        </button>
        <button
          class="small"
          ?disabled=${this.busy || !this.sessions.length}
          @click=${() =>
            this.run(async () => {
              await c.verifyAll();
            })}
        >
          ${this.t('proxygridvpn-routing-verify-all', 'Verify Exit IPs')}
        </button>
      </div>
      ${c.country && !healthy.length
        ? html`<p class="error" role="alert">
            ${this.t(
              'proxygridvpn-routing-blocked',
              'No healthy exit is available in this country right now. Browser Routing is blocked; it never uses another country.'
            )}
          </p>`
        : nothing}
      ${this.error
        ? html`<p class="error" role="alert" style="white-space: pre-line">
            ${this.error}
          </p>`
        : nothing}
      ${this.notices.map(n => html`<p role="status">${n}</p>`)}
      ${this.renderRoutes()}
      ${typeof remaining === 'number'
        ? html`<p class="note">
            ${this.t(
              'proxygridvpn-routing-quota',
              `All routes share your plan's data: ${formatBytes(remaining)} left this period.`,
              'amount',
              formatBytes(remaining)
            )}
          </p>`
        : nothing}
    </div>`;
  }
}
