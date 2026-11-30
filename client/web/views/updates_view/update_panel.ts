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
import {classMap} from 'lit/directives/class-map.js';

import {
  bannerFor,
  installWarning,
  UpdateService,
  UpdatesContext,
  UpdateStateView,
} from '../../app/updates';

/**
 * In-app update UI. variant="banner": the notice on the home screen (only when there is something
 * to say). variant="page": Settings → Updates, with the full state and the settings. Installing
 * always goes through an in-app confirmation that says what it interrupts.
 */
@customElement('update-panel')
export class UpdatePanel extends LitElement {
  @property({attribute: false}) updates: UpdateService | null = null;
  @property({type: Object}) localize: Localizer = (k: string) => k;
  @property({type: String}) variant: 'banner' | 'page' = 'banner';

  @state() private s: UpdateStateView | null = null;
  /** The install confirmation being shown, with what it interrupts. */
  @state() private confirm: {message: string; interrupts: boolean} | null =
    null;
  @state() private notesOpen = false;
  @state() private busy = false;

  private unsubscribe: (() => void) | null = null;
  private subscribedTo: UpdateService | null = null;

  static styles = css`
    :host {
      display: block;
    }
    .card {
      border-radius: var(--grid-radius-md, 12px);
      padding: 12px 14px;
      background: var(--grid-surface-inset, rgb(91 91 214 / 8%));
      color: var(--outline-text-color);
      font-size: 0.875rem;
      display: flex;
      flex-direction: column;
      gap: 8px;
    }
    .card.prominent {
      background: rgb(217 130 43 / 16%);
      border: 1px solid rgb(217 130 43 / 60%);
    }
    .card.error {
      background: rgb(220 38 38 / 10%);
    }
    .title {
      font-weight: 600;
    }
    .row {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
      align-items: center;
    }
    button {
      font: inherit;
      border-radius: 999px;
      padding: 6px 14px;
      cursor: pointer;
      border: 1px solid transparent;
    }
    button.primary {
      background: var(--outline-primary, #5b5bd6);
      color: #fff;
    }
    button.secondary {
      background: transparent;
      color: var(--outline-text-color);
      border-color: var(--outline-label-color, #888);
    }
    button.link {
      background: none;
      border: none;
      padding: 0;
      color: var(--outline-primary, #5b5bd6);
      text-decoration: underline;
    }
    button:disabled {
      opacity: 0.6;
      cursor: default;
    }
    .muted {
      color: var(--outline-label-color);
      font-size: 0.8125rem;
    }
    .notes {
      white-space: pre-wrap;
      max-height: 220px;
      overflow: auto;
      margin: 0;
      font-family: inherit;
    }
    progress {
      width: 100%;
    }
    .page {
      padding: 16px;
      display: flex;
      flex-direction: column;
      gap: 16px;
      max-width: 640px;
    }
    .setting {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
    }
    select {
      font: inherit;
      padding: 4px 8px;
    }
  `;

  private t(key: string, fallback: string, ...args: string[]): string {
    const v = this.localize(key, ...args);
    return v && v !== key ? v : fallback;
  }

  updated(changed: Map<string, unknown>) {
    if (changed.has('updates') && this.updates !== this.subscribedTo) {
      this.unsubscribe?.();
      this.subscribedTo = this.updates;
      this.unsubscribe = this.updates?.onState(s => (this.s = s)) ?? null;
      void this.updates?.get().then(ctx => (this.s = ctx.state));
    }
  }

  disconnectedCallback() {
    super.disconnectedCallback();
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.subscribedTo = null;
  }

  private async run(fn: () => Promise<unknown>) {
    this.busy = true;
    try {
      await fn();
    } catch (e) {
      console.error('update action failed', e);
    } finally {
      this.busy = false;
    }
  }

  /** First step of installing: say what it interrupts, then wait for Continue. */
  private async askInstall() {
    if (!this.updates) return;
    const ctx: UpdatesContext = await this.updates.get();
    this.s = ctx.state;
    this.confirm = installWarning(ctx);
  }

  private confirmInstall() {
    this.confirm = null;
    void this.run(() => this.updates!.install());
  }

  render() {
    if (!this.updates || !this.s) return nothing;
    return this.variant === 'page'
      ? this.renderPage(this.s)
      : this.renderBanner(this.s);
  }

  private renderConfirm() {
    const c = this.confirm!;
    return html`<div
      class=${classMap({card: true, prominent: c.interrupts})}
      role="alertdialog"
      data-test="update-confirm"
    >
      <span>${c.message}</span>
      <div class="row">
        <button
          class="primary"
          data-test="update-confirm-continue"
          @click=${() => this.confirmInstall()}
        >
          ${this.t('update-continue', 'Continue')}
        </button>
        <button
          class="secondary"
          data-test="update-confirm-later"
          @click=${(): void => {
            this.confirm = null;
          }}
        >
          ${this.t('update-later', 'Later')}
        </button>
      </div>
    </div>`;
  }

  private renderNotes(a: NonNullable<UpdateStateView['available']>) {
    if (!a.notes && !a.notesUrl) return nothing;
    return html`<div>
      <button class="link" @click=${() => (this.notesOpen = !this.notesOpen)}>
        ${this.t('update-whats-new', "What's new")}
      </button>
      ${this.notesOpen
        ? html`${a.notes ? html`<pre class="notes">${a.notes}</pre>` : nothing}
          ${a.notesUrl && /^https:\/\//.test(a.notesUrl)
            ? html`<a href=${a.notesUrl} target="_blank" rel="noopener"
                >${this.t('update-release-notes', 'Release notes')}</a
              >`
            : nothing}`
        : nothing}
    </div>`;
  }

  private renderBanner(s: UpdateStateView) {
    if (this.confirm) return this.renderConfirm();
    const kind = bannerFor(s, Date.now());
    const a = s.available;
    switch (kind) {
      case 'none':
        return nothing;
      case 'updated':
        return html`<div class="card" role="status" data-test="update-updated">
          <span
            >${this.t(
              'update-updated',
              `Updated to ProxyGridVPN ${s.justUpdated!.to}.`,
              'version',
              s.justUpdated!.to
            )}</span
          >
          <div class="row">
            <button
              class="secondary"
              @click=${(): void => void this.updates!.dismiss()}
            >
              ${this.t('update-ok', 'OK')}
            </button>
          </div>
        </div>`;
      case 'unfinished':
        return html`<div
          class="card error"
          role="alert"
          data-test="update-unfinished"
        >
          <span
            >${this.t(
              'update-unfinished',
              "The update didn't finish. Your previous version is still installed."
            )}</span
          >
          <div class="row">
            <button
              class="primary"
              ?disabled=${this.busy}
              @click=${(): void => void this.run(() => this.updates!.retry())}
            >
              ${this.t('update-try-again', 'Try again')}
            </button>
            <button
              class="secondary"
              ?disabled=${this.busy}
              @click=${(): void =>
                void this.run(() => this.updates!.openInstaller())}
            >
              ${this.t('update-open-installer', 'Open installer')}
            </button>
          </div>
        </div>`;
      case 'installing':
        return html`<div
          class="card"
          role="status"
          data-test="update-installing"
        >
          ${this.t(
            'update-installing',
            'Installing the update. ProxyGridVPN will restart.'
          )}
        </div>`;
      default:
        break;
    }
    const prominent = !!a && (a.critical || a.required);
    const title = this.t(
      'update-available',
      `Update available: ProxyGridVPN ${a!.version} (you have ${s.currentVersion})`,
      'version',
      a!.version,
      'current',
      s.currentVersion
    );
    return html`<div
      class=${classMap({card: true, prominent, error: kind === 'error'})}
      role="status"
      data-test="update-banner"
      data-kind=${kind}
    >
      <span class="title">${title}</span>
      ${a!.required
        ? html`<span
            >${this.t(
              'update-required',
              'This version is no longer supported. Please update.'
            )}</span
          >`
        : a!.critical
          ? html`<span
              >${this.t(
                'update-critical',
                'This is an important security or reliability update.'
              )}</span
            >`
          : nothing}
      ${kind === 'error' ? html`<span>${s.error!.message}</span>` : nothing}
      ${kind === 'downloading' && s.progress
        ? html`<progress
              max=${s.progress.total}
              value=${s.progress.received}
            ></progress>
            <span class="muted"
              >${s.phase === 'verifying'
                ? this.t('update-verifying', 'Verifying…')
                : this.t('update-downloading', 'Downloading…')}</span
            >`
        : nothing}
      ${this.renderNotes(a!)}
      <div class="row">${this.renderActions(s, kind)}</div>
    </div>`;
  }

  private renderActions(s: UpdateStateView, kind: string) {
    const a = s.available!;
    const later = a.required
      ? nothing
      : html`<button
          class="secondary"
          data-test="update-remind-later"
          @click=${(): void => void this.updates!.snooze(a.version)}
        >
          ${this.t('update-remind-later', 'Remind me later')}
        </button>`;
    if (kind === 'ready' || (kind === 'error' && s.phase === 'ready')) {
      return html`<button
          class="primary"
          data-test="update-install"
          ?disabled=${this.busy}
          @click=${(): void => void this.askInstall()}
        >
          ${this.t('update-now', 'Update now')}
        </button>
        ${later}`;
    }
    if (kind === 'downloading') return later;
    return html`<button
        class="primary"
        data-test="update-download"
        ?disabled=${this.busy}
        @click=${(): void => void this.run(() => this.updates!.download())}
      >
        ${kind === 'error'
          ? this.t('update-try-again', 'Try again')
          : this.t('update-now', 'Update now')}
      </button>
      ${later}`;
  }

  private renderPage(s: UpdateStateView) {
    const lastCheck = s.lastCheckAt
      ? new Date(s.lastCheckAt).toLocaleString()
      : this.t('update-never', 'never');
    const result =
      s.phase === 'checking'
        ? this.t('update-checking', 'Checking…')
        : s.lastResult === 'up_to_date'
          ? this.t('update-up-to-date', 'ProxyGridVPN is up to date.')
          : s.lastResult === 'no_info'
            ? this.t(
                'update-no-info',
                'No update information is published yet.'
              )
            : s.lastResult === 'error' && s.error
              ? s.error.message
              : '';
    return html`<div class="page">
      <div>
        <div class="title">
          ${this.t(
            'update-current-version',
            `Current version: ${s.currentVersion}`,
            'version',
            s.currentVersion
          )}
        </div>
        <div class="muted" data-test="update-last-check">
          ${this.t(
            'update-last-check',
            `Last checked: ${lastCheck}`,
            'time',
            lastCheck
          )}
        </div>
        ${result
          ? html`<div data-test="update-result">${result}</div>`
          : nothing}
      </div>
      ${!s.supported
        ? html`<div class="card">
            ${s.error?.message ??
            this.t(
              'update-unsupported',
              'In-app updates are not available for this build.'
            )}
          </div>`
        : html`
            ${this.confirm ? this.renderConfirm() : nothing}
            ${s.available || s.justUpdated || s.updateDidNotFinish
              ? this.renderBannerForPage(s)
              : nothing}
            <div class="row">
              <button
                class="primary"
                data-test="update-check-now"
                ?disabled=${this.busy || s.phase === 'checking'}
                @click=${(): void => void this.run(() => this.updates!.check())}
              >
                ${this.t('update-check-now', 'Check for updates')}
              </button>
            </div>
            <label class="setting">
              <span
                >${this.t(
                  'update-auto-check',
                  'Check for updates automatically'
                )}</span
              >
              <input
                type="checkbox"
                data-test="update-auto-check"
                .checked=${s.settings.autoCheck}
                @change=${(e: Event): void =>
                  void this.updates!.setSettings({
                    autoCheck: (e.target as HTMLInputElement).checked,
                  })}
              />
            </label>
            <label class="setting">
              <span
                >${this.t(
                  'update-auto-download',
                  'Download updates in the background (install only when you choose)'
                )}</span
              >
              <input
                type="checkbox"
                .checked=${s.settings.autoDownload}
                @change=${(e: Event): void =>
                  void this.updates!.setSettings({
                    autoDownload: (e.target as HTMLInputElement).checked,
                  })}
              />
            </label>
            <label class="setting">
              <span>${this.t('update-channel', 'Update channel')}</span>
              <select
                data-test="update-channel"
                .value=${s.settings.channel}
                @change=${(e: Event): void =>
                  void this.updates!.setSettings({
                    channel: (e.target as HTMLSelectElement).value as
                      | 'stable'
                      | 'beta',
                  })}
              >
                <option value="stable">
                  ${this.t('update-channel-stable', 'Stable')}
                </option>
                <option value="beta">
                  ${this.t('update-channel-beta', 'Beta')}
                </option>
              </select>
            </label>
            <p class="muted">
              ${this.t(
                'update-privacy',
                'Update checks download a signed file from proxygrid.net. They send no account, device or installation ID. Updates are verified before they run, and installing always asks first.'
              )}
            </p>
          `}
    </div>`;
  }

  /** On the page, show the same notice even when snoozed. */
  private renderBannerForPage(s: UpdateStateView) {
    if (s.available && s.available.snoozedUntil) {
      return this.renderBanner({
        ...s,
        available: {...s.available, snoozedUntil: null},
      });
    }
    return this.renderBanner(s);
  }
}
