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

/**
 * In-app updates for the desktop app. Checks a signed manifest, downloads the installer in the
 * background, verifies it against the signed size and SHA-256, and runs the official installer
 * only when the user clicks Install (after a warning if the VPN or Browser Routing is active).
 * Nothing is ever installed, disconnected or closed by itself.
 */

import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

import {
  Channel,
  CHANNELS,
  defaultChannel,
  ManifestError,
  PlatformAsset,
  PlatformKey,
  PublicKey,
  verifyManifest,
} from './manifest';

export interface UpdateSettings {
  /** Check for updates automatically. */
  autoCheck: boolean;
  /** Download an available update in the background (it installs only on click). */
  autoDownload: boolean;
  channel: Channel;
}

export type UpdatePhase =
  | 'idle'
  | 'checking'
  | 'available'
  | 'downloading'
  | 'verifying'
  | 'ready'
  | 'installing'
  | 'failed';

export type UpdateErrorCode =
  | 'offline'
  | 'server'
  | 'bad_signature'
  | 'manifest'
  | 'download'
  | 'bad_checksum'
  | 'low_disk'
  | 'install_cancelled'
  | 'install_failed'
  | 'unsupported';

export interface AvailableUpdate {
  version: string;
  critical: boolean;
  required: boolean;
  notesUrl: string | null;
  notes: string | null;
  size: number;
  /** Remind-me-later: hidden until this time (ms), or null. */
  snoozedUntil: number | null;
}

export interface UpdateState {
  supported: boolean;
  currentVersion: string;
  platform: PlatformKey | null;
  settings: UpdateSettings;
  phase: UpdatePhase;
  lastCheckAt: number | null;
  /** Outcome of the last check: up to date, an update, or no update information published. */
  lastResult: 'up_to_date' | 'available' | 'no_info' | 'error' | null;
  available: AvailableUpdate | null;
  progress: {received: number; total: number} | null;
  error: {code: UpdateErrorCode; message: string} | null;
  /** Set once after a successful update. */
  justUpdated: {from: string; to: string} | null;
  /** Set when an update was started but this version is still running. */
  updateDidNotFinish: {to: string} | null;
}

export interface UpdaterConfig {
  keys: readonly PublicKey[];
  /** Base URL of the manifests: <base>/<channel>.json and <channel>.json.sig */
  baseUrl: string;
  /** Test builds: allow http://127.0.0.1 for the manifest and installers. */
  test: boolean;
}

export interface UpdaterDeps {
  config: UpdaterConfig;
  currentVersion: string;
  platform: PlatformKey | null;
  /** Directory for updates.json, pending.json and downloads (Electron userData/updates). */
  dir: string;
  /** The previous "check automatically" preference (app-settings.json), for migration. */
  legacyAutoCheck: boolean;
  fetch: (
    url: string,
    init?: {headers?: Record<string, string>; signal?: AbortSignal}
  ) => Promise<Response>;
  now?: () => number;
  random?: () => number;
  /** Free bytes on the volume of `dir`, or null when unknown. */
  freeBytes: (dir: string) => Promise<number | null>;
  /** Stops Browser Routing and disconnects the VPN, keeping "reconnect after restart" if it was connected. */
  prepareForInstall: () => Promise<void>;
  /** Undoes prepareForInstall's reconnect marker when the install did not start. */
  installDidNotStart: () => Promise<void>;
  /** Starts the official installer. Resolves when it has started (Windows: after UAC). */
  launchInstaller: (
    file: string,
    mode: 'silent' | 'interactive'
  ) => Promise<void>;
  quit: () => void;
  onChange: (state: UpdateState) => void;
}

interface Persisted {
  settings?: Partial<UpdateSettings>;
  lastIssuedAt?: Partial<Record<Channel, number>>;
  snoozes?: Record<string, number>;
  lastCheckAt?: number;
  /** The installer of a finished update still has to be deleted (survives restarts). */
  cleanupDownloads?: boolean;
}

interface Pending {
  from: string;
  to: string;
  file: string;
  sha256: string;
  at: number;
}

const SNOOZE_MS = 24 * 60 * 60 * 1000;
const MIN_INTERVAL_MS = 6 * 60 * 60 * 1000;
const MAX_INTERVAL_MS = 12 * 60 * 60 * 1000;
const START_DELAY_MS = 60 * 1000;
const RESUME_DELAY_MS = 30 * 1000;
const STALL_TIMEOUT_MS = 60 * 1000;
const MANIFEST_TIMEOUT_MS = 30 * 1000;

export class Updater {
  private state: UpdateState;
  private persisted: Persisted = {};
  private asset: PlatformAsset | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private busy: Promise<void> | null = null;
  private readonly now: () => number;
  private readonly random: () => number;

  constructor(private readonly deps: UpdaterDeps) {
    this.now = deps.now ?? Date.now;
    this.random = deps.random ?? Math.random;
    const supported = deps.config.keys.length > 0 && deps.platform !== null;
    this.state = {
      supported,
      currentVersion: deps.currentVersion,
      platform: deps.platform,
      settings: {
        autoCheck: deps.legacyAutoCheck,
        autoDownload: true,
        channel: defaultChannel(deps.currentVersion),
      },
      phase: 'idle',
      lastCheckAt: null,
      lastResult: null,
      available: null,
      progress: null,
      error: supported
        ? null
        : {
            code: 'unsupported',
            message: 'In-app updates are not available for this build.',
          },
      justUpdated: null,
      updateDidNotFinish: null,
    };
  }

  get current(): UpdateState {
    return this.state;
  }

  private set(patch: Partial<UpdateState>) {
    this.state = {...this.state, ...patch};
    this.deps.onChange(this.state);
  }

  private file(name: string) {
    return path.join(this.deps.dir, name);
  }

  /** Loads saved settings and handles a finished or unfinished update. Call once at start. */
  async init(): Promise<void> {
    await fs.promises.mkdir(this.deps.dir, {recursive: true});
    try {
      this.persisted = JSON.parse(
        await fs.promises.readFile(this.file('updates.json'), 'utf8')
      );
    } catch {
      this.persisted = {};
    }
    const s = this.persisted.settings ?? {};
    this.state.settings = {
      autoCheck:
        typeof s.autoCheck === 'boolean'
          ? s.autoCheck
          : this.state.settings.autoCheck,
      autoDownload: typeof s.autoDownload === 'boolean' ? s.autoDownload : true,
      channel: CHANNELS.includes(s.channel as Channel)
        ? (s.channel as Channel)
        : this.state.settings.channel,
    };
    this.state.lastCheckAt = this.persisted.lastCheckAt ?? null;

    let pending: Pending | null = null;
    try {
      pending = JSON.parse(
        await fs.promises.readFile(this.file('pending.json'), 'utf8')
      );
    } catch {
      pending = null;
    }
    if (pending) {
      if (pending.to === this.deps.currentVersion) {
        this.state.justUpdated = {from: pending.from, to: pending.to};
        // The installer that just ran may still be finishing (its file locked on Windows), and the
        // app may be closed before the file can be deleted, so the cleanup is recorded first and
        // resumed on later starts until it succeeds. A failure never stops the updater.
        this.persisted.cleanupDownloads = true;
        await this.save().catch(() => {});
        await fs.promises
          .rm(this.file('pending.json'), {force: true})
          .catch(() => {});
      } else {
        // The installer did not finish (or was closed). This version still works; offer the
        // verified installer again.
        this.state.updateDidNotFinish = {to: pending.to};
      }
    }
    if (this.persisted.cleanupDownloads) void this.removeDownloads();
    this.deps.onChange(this.state);
  }

  /** Deletes the finished update's installer, retrying while it is locked. */
  private async removeDownloads(attempts = 10, delayMs = 30000): Promise<void> {
    for (let i = 0; i < attempts; i++) {
      // A newer update is being downloaded into the same folder: leave it to that update, whose
      // own install cleans the folder up.
      if (this.busy || ['downloading', 'ready'].includes(this.state.phase)) {
        delete this.persisted.cleanupDownloads;
        await this.save().catch(() => {});
        return;
      }
      try {
        await fs.promises.rm(this.file('download'), {
          recursive: true,
          force: true,
        });
        delete this.persisted.cleanupDownloads;
        await this.save().catch(() => {});
        return;
      } catch {
        await new Promise<void>(r => {
          const t = setTimeout(r, delayMs);
          (t as {unref?: () => void}).unref?.();
        });
      }
    }
  }

  private async save() {
    this.persisted.settings = this.state.settings;
    await fs.promises.writeFile(
      this.file('updates.json'),
      JSON.stringify(this.persisted),
      {mode: 0o600}
    );
  }

  /** Starts automatic checks: shortly after start, then every 6-12 h with jitter. */
  start() {
    this.schedule(START_DELAY_MS);
  }

  /** The computer woke up: check again soon if automatic checks are on. */
  onResume() {
    const last = this.state.lastCheckAt ?? 0;
    if (this.now() - last > 60 * 60 * 1000) this.schedule(RESUME_DELAY_MS);
  }

  private schedule(delay?: number) {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (!this.state.supported || !this.state.settings.autoCheck) return;
    const d =
      delay ??
      MIN_INTERVAL_MS +
        Math.floor(this.random() * (MAX_INTERVAL_MS - MIN_INTERVAL_MS));
    this.timer = setTimeout(() => {
      void this.check().finally(() => this.schedule());
    }, d);
    (this.timer as {unref?: () => void}).unref?.();
  }

  async setSettings(patch: Partial<UpdateSettings>): Promise<void> {
    const next = {...this.state.settings};
    if (typeof patch.autoCheck === 'boolean') next.autoCheck = patch.autoCheck;
    if (typeof patch.autoDownload === 'boolean')
      next.autoDownload = patch.autoDownload;
    if (patch.channel && CHANNELS.includes(patch.channel))
      next.channel = patch.channel;
    const channelChanged = next.channel !== this.state.settings.channel;
    this.set({settings: next});
    await this.save();
    if (channelChanged) {
      this.asset = null;
      this.set({available: null, phase: 'idle', progress: null, error: null});
    }
    this.schedule(channelChanged ? 1000 : undefined);
  }

  async snooze(version: string): Promise<void> {
    const until = this.now() + SNOOZE_MS;
    this.persisted.snoozes = {[version]: until};
    await this.save();
    if (this.state.available?.version === version) {
      this.set({available: {...this.state.available, snoozedUntil: until}});
    }
  }

  dismissNotices() {
    this.set({justUpdated: null});
  }

  /** Checks the manifest. Concurrent calls share one check. */
  check(): Promise<void> {
    if (!this.state.supported) return Promise.resolve();
    if (this.busy) return this.busy;
    if (['downloading', 'verifying', 'installing'].includes(this.state.phase))
      return Promise.resolve();
    this.busy = this.doCheck().finally(() => {
      this.busy = null;
    });
    return this.busy;
  }

  private async fetchBytes(
    url: string,
    limit: number
  ): Promise<{body: Buffer; html: boolean}> {
    const ac = new AbortController();
    const t = setTimeout(() => ac.abort(), MANIFEST_TIMEOUT_MS);
    try {
      const res = await this.deps.fetch(url, {
        headers: this.headers(),
        signal: ac.signal,
      });
      if (!res.ok) throw new HttpError(res.status);
      const body = Buffer.from(await res.arrayBuffer());
      if (body.length > limit)
        throw new ManifestError(
          'too_large',
          'The update information is too large.'
        );
      const html =
        /text\/html/i.test(res.headers.get('content-type') ?? '') ||
        body.subarray(0, 1).toString() === '<';
      return {body, html};
    } finally {
      clearTimeout(t);
    }
  }

  private headers(): Record<string, string> {
    // No account, installation or device identifiers: only the app version and platform.
    return {
      'User-Agent': `ProxyGridVPN/${this.deps.currentVersion} (${this.deps.platform ?? 'unknown'})`,
      'Cache-Control': 'no-cache',
    };
  }

  private async doCheck() {
    const channel = this.state.settings.channel;
    const base = this.deps.config.baseUrl.replace(/\/+$/, '');
    const before = this.state.phase;
    this.set({phase: 'checking', error: null});
    try {
      const [m, s] = await Promise.all([
        this.fetchBytes(`${base}/${channel}.json`, 64 * 1024),
        this.fetchBytes(`${base}/${channel}.json.sig`, 1024),
      ]);
      const checkedAt = this.now();
      this.persisted.lastCheckAt = checkedAt;
      if (m.html || s.html) {
        // Nothing published at this address (the website answers with its own page).
        this.asset = null;
        this.set({
          phase: 'idle',
          lastCheckAt: checkedAt,
          lastResult: 'no_info',
          available: null,
        });
        await this.save();
        return;
      }
      const result = verifyManifest(m.body, s.body.toString('utf8'), {
        keys: this.deps.config.keys,
        channel,
        installedVersion: this.deps.currentVersion,
        platform: this.deps.platform,
        now: checkedAt,
        lastIssuedAt: this.persisted.lastIssuedAt?.[channel] ?? 0,
        allowLoopbackHttp: this.deps.config.test,
      });
      this.persisted.lastIssuedAt = {
        ...this.persisted.lastIssuedAt,
        [channel]: result.issuedAt,
      };
      await this.save();
      if (result.kind !== 'available') {
        this.asset = null;
        this.set({
          phase: 'idle',
          lastCheckAt: checkedAt,
          lastResult: 'up_to_date',
          available: null,
        });
        return;
      }
      const v = result.manifest.version;
      const snoozedUntil = this.persisted.snoozes?.[v] ?? null;
      const sameAsBefore =
        this.asset?.sha256 === result.asset.sha256 &&
        ['ready', 'downloading', 'verifying'].includes(this.state.phase);
      this.asset = result.asset;
      this.set({
        lastCheckAt: checkedAt,
        lastResult: 'available',
        available: {
          version: v,
          critical: result.manifest.critical === true,
          required: result.required,
          notesUrl:
            typeof result.manifest.notes_url === 'string'
              ? result.manifest.notes_url
              : null,
          notes:
            typeof result.manifest.notes_markdown === 'string'
              ? result.manifest.notes_markdown.slice(0, 20000)
              : null,
          size: result.asset.size,
          snoozedUntil:
            snoozedUntil && snoozedUntil > checkedAt ? snoozedUntil : null,
        },
        phase: sameAsBefore ? this.state.phase : 'available',
      });
      if (!sameAsBefore && (await this.verifiedFile())) {
        this.set({phase: 'ready', progress: null});
      } else if (!sameAsBefore && this.state.settings.autoDownload) {
        // After this check releases the busy lock.
        setTimeout((): void => {
          void this.download();
        }, 0);
      }
    } catch (e) {
      // A failed re-check never discards an update that is already available or verified.
      const keep =
        (before === 'ready' || before === 'available') && this.state.available
          ? before
          : 'failed';
      this.set({
        phase: keep,
        lastCheckAt: this.now(),
        lastResult: 'error',
        error: checkError(e),
      });
    }
  }

  private downloadPaths() {
    const a = this.asset!;
    const name =
      path.basename(new URL(a.url).pathname).replace(/[^A-Za-z0-9._-]/g, '_') ||
      'installer';
    const dir = this.file('download');
    return {
      dir,
      final: path.join(dir, name),
      partial: path.join(dir, `${name}.partial`),
    };
  }

  /** The already-downloaded installer, if it is complete and matches the signed checksum. */
  private async verifiedFile(): Promise<string | null> {
    if (!this.asset) return null;
    const {final} = this.downloadPaths();
    try {
      const st = await fs.promises.stat(final);
      if (st.size !== this.asset.size) return null;
      return (await sha256File(final)) === this.asset.sha256 ? final : null;
    } catch {
      return null;
    }
  }

  /** Downloads the installer (resuming a partial download) and verifies it. */
  download(): Promise<void> {
    if (!this.asset || this.busy) return this.busy ?? Promise.resolve();
    if (!['available', 'failed'].includes(this.state.phase))
      return Promise.resolve();
    this.busy = this.doDownload().finally(() => {
      this.busy = null;
    });
    return this.busy;
  }

  private async doDownload() {
    const a = this.asset!;
    const {dir, final, partial} = this.downloadPaths();
    this.set({
      phase: 'downloading',
      error: null,
      progress: {received: 0, total: a.size},
    });
    try {
      await fs.promises.mkdir(dir, {recursive: true});
      const free = await this.deps.freeBytes(dir);
      if (free !== null && free < a.size * 2) {
        throw new UpdateError(
          'low_disk',
          'Not enough free disk space to download the update.'
        );
      }
      let have = 0;
      try {
        have = (await fs.promises.stat(partial)).size;
      } catch {
        have = 0;
      }
      if (have > a.size) {
        await fs.promises.rm(partial, {force: true});
        have = 0;
      }
      if (have < a.size) await this.fetchRange(a.url, partial, have, a.size);
      this.set({
        phase: 'verifying',
        progress: {received: a.size, total: a.size},
      });
      const st = await fs.promises.stat(partial);
      const sum = await sha256File(partial);
      if (st.size !== a.size || sum !== a.sha256) {
        await fs.promises.rm(partial, {force: true});
        throw new UpdateError(
          'bad_checksum',
          'The downloaded update did not match its signed checksum and was deleted. It was not run.'
        );
      }
      await fs.promises.rename(partial, final);
      this.set({phase: 'ready', progress: null});
    } catch (e) {
      this.set({phase: 'failed', progress: null, error: downloadError(e)});
    }
  }

  private async fetchRange(
    url: string,
    file: string,
    from: number,
    total: number
  ) {
    const ac = new AbortController();
    let stall = setTimeout(() => ac.abort(), STALL_TIMEOUT_MS);
    const headers: Record<string, string> = {...this.headers()};
    if (from > 0) headers.Range = `bytes=${from}-`;
    try {
      const res = await this.deps.fetch(url, {headers, signal: ac.signal});
      if (res.status === 200 && from > 0) {
        from = 0; // the server ignored the range: start over
      } else if (!(res.status === 200 || res.status === 206)) {
        throw new HttpError(res.status);
      }
      const out = fs.createWriteStream(file, {flags: from > 0 ? 'a' : 'w'});
      let received = from;
      try {
        const reader = res.body!.getReader();
        for (;;) {
          const {done, value} = await reader.read();
          if (done) break;
          clearTimeout(stall);
          stall = setTimeout(() => ac.abort(), STALL_TIMEOUT_MS);
          received += value.length;
          if (received > total)
            throw new UpdateError(
              'bad_checksum',
              'The download is larger than its signed size.'
            );
          if (!out.write(Buffer.from(value)))
            await new Promise(r => out.once('drain', r));
          this.set({progress: {received, total}});
        }
      } finally {
        await new Promise<void>(r => out.end(() => r()));
      }
      if (received < total)
        throw new UpdateError(
          'download',
          'The download was interrupted. Try again to resume it.'
        );
    } finally {
      clearTimeout(stall);
    }
  }

  /**
   * Installs the verified update. The UI has already warned about disconnecting the VPN and
   * Browser Routing. Windows: the official installer runs silently after its UAC prompt, then the
   * app restarts. If the installer does not start (UAC declined), this version keeps running.
   */
  install(): Promise<void> {
    if (this.busy) return this.busy;
    this.busy = this.doInstall().finally(() => {
      this.busy = null;
    });
    return this.busy;
  }

  private async doInstall() {
    if (this.state.phase !== 'ready' || !this.asset || !this.state.available)
      return;
    const file = await this.verifiedFile();
    if (!file) {
      this.set({
        phase: 'failed',
        error: {
          code: 'bad_checksum',
          message:
            'The downloaded update is no longer valid. Download it again.',
        },
      });
      return;
    }
    const pending: Pending = {
      from: this.deps.currentVersion,
      to: this.state.available.version,
      file,
      sha256: this.asset.sha256,
      at: this.now(),
    };
    this.set({phase: 'installing', error: null});
    await fs.promises.writeFile(
      this.file('pending.json'),
      JSON.stringify(pending),
      {mode: 0o600}
    );
    try {
      await this.deps.prepareForInstall();
      await this.deps.launchInstaller(file, 'silent');
    } catch (e) {
      await fs.promises.rm(this.file('pending.json'), {force: true});
      await this.deps.installDidNotStart().catch(() => {});
      const cancelled = /cancel/i.test(String((e as Error)?.message ?? e));
      this.set({
        phase: 'ready',
        error: cancelled
          ? {
              code: 'install_cancelled',
              message:
                'The update was not installed. The VPN is disconnected; reconnect when you are ready.',
            }
          : {
              code: 'install_failed',
              message: `The installer could not start: ${(e as Error)?.message ?? e}`,
            },
      });
      return;
    }
    // The installer replaces this app and starts the new version.
    setTimeout(() => this.deps.quit(), 1500);
  }

  /** After an unfinished update: open the verified installer in its normal (wizard) mode. */
  async openInstaller(): Promise<void> {
    let pending: Pending | null = null;
    try {
      pending = JSON.parse(
        await fs.promises.readFile(this.file('pending.json'), 'utf8')
      );
    } catch {
      pending = null;
    }
    if (!pending) return;
    const ok =
      path.dirname(pending.file) === this.file('download') &&
      /^[0-9a-f]{64}$/.test(pending.sha256) &&
      (await sha256File(pending.file).catch(() => '')) === pending.sha256;
    if (!ok) {
      await fs.promises.rm(this.file('pending.json'), {force: true});
      this.set({
        updateDidNotFinish: null,
        error: {
          code: 'bad_checksum',
          message:
            'The saved installer is no longer valid. Check for updates again.',
        },
      });
      return;
    }
    await this.deps.launchInstaller(pending.file, 'interactive');
  }

  /** After an unfinished update: forget it and check again. */
  async retryAfterUnfinished(): Promise<void> {
    await fs.promises.rm(this.file('pending.json'), {force: true});
    this.set({updateDidNotFinish: null});
    await this.check();
  }

  stop() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }
}

class HttpError extends Error {
  constructor(readonly status: number) {
    super(`HTTP ${status}`);
  }
}

class UpdateError extends Error {
  constructor(
    readonly code: UpdateErrorCode,
    message: string
  ) {
    super(message);
  }
}

function isOffline(e: unknown) {
  return /ERR_INTERNET_DISCONNECTED|ERR_NAME_NOT_RESOLVED|ENOTFOUND|ECONNREFUSED|ERR_CONNECTION|ERR_NETWORK_CHANGED|fetch failed/i.test(
    String((e as Error)?.message ?? e)
  );
}

function checkError(e: unknown): {code: UpdateErrorCode; message: string} {
  if (e instanceof ManifestError) {
    return {
      code: e.code === 'bad_signature' ? 'bad_signature' : 'manifest',
      message: e.message,
    };
  }
  if (e instanceof HttpError)
    return {
      code: 'server',
      message: `The update server answered ${e.message}. Try again later.`,
    };
  if (isOffline(e))
    return {
      code: 'offline',
      message: 'You appear to be offline. Try again later.',
    };
  if ((e as Error)?.name === 'AbortError')
    return {
      code: 'server',
      message: 'The update server did not answer in time.',
    };
  return {
    code: 'server',
    message: `Could not check for updates: ${(e as Error)?.message ?? e}`,
  };
}

function downloadError(e: unknown): {code: UpdateErrorCode; message: string} {
  if (e instanceof UpdateError) return {code: e.code, message: e.message};
  if (e instanceof HttpError)
    return {
      code: 'download',
      message: `The download failed (${e.message}). Try again.`,
    };
  if ((e as Error)?.name === 'AbortError' || isOffline(e)) {
    return {
      code: 'download',
      message: 'The download was interrupted. Try again to resume it.',
    };
  }
  return {
    code: 'download',
    message: `The download failed: ${(e as Error)?.message ?? e}`,
  };
}

export function sha256File(file: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    fs.createReadStream(file)
      .on('data', d => h.update(d))
      .on('error', reject)
      .on('end', () => resolve(h.digest('hex')));
  });
}
