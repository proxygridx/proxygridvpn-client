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
 * Managed Browser Routing sessions: one gateway, one new browser instance and one new profile per
 * session. Stopping a session (or the browser exiting) closes its gateway, so the browser loses
 * its route and fails closed; other sessions are never touched.
 */

import {ChildProcess, spawn} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {EventEmitter} from 'node:events';
import * as fs from 'node:fs';
import * as path from 'node:path';

import {
  BrowserInfo,
  detectBrowsers,
  launchArgs,
  prepareProfile,
} from './browsers';
import {GatewayClient, GatewayStatus} from './gateway_client';

/**
 * starting: gateway up, exit not verified yet. connected: exit IP verified through this gateway.
 * failed: the route was stopped (exit unreachable or verification failed); see `error`.
 */
export type SessionStatus = 'starting' | 'connected' | 'failed' | 'stopped';

/** What the UI shows for one session. No access keys. */
export interface SessionInfo {
  id: string;
  browserId: string;
  browserName: string;
  region: string;
  regionLabel: string;
  /** The exit the key is bound to (or the one picked), or null when unknown (Auto, legacy). */
  exitId: string | null;
  exitLabel: string | null;
  /** The exit IPv4 the server reported for the key; the measured exitIp must match it. */
  expectedExitIp: string | null;
  mode: 'pinned' | 'auto' | 'legacy';
  status: SessionStatus;
  /** True only after the measured exit IP matched the assigned exit through this gateway. */
  verified: boolean;
  /** Why the route failed, when status is failed. */
  error: string | null;
  /** The measured public exit IP, once known. */
  exitIp: string | null;
  bytesUp: number;
  bytesDown: number;
  startedAt: number;
}

export interface LaunchRequest {
  browserId: string;
  region: string;
  regionLabel: string;
  exitId: string | null;
  exitLabel?: string | null;
  expectedExitIp?: string | null;
  mode?: 'pinned' | 'auto' | 'legacy';
  /** The assigned exit's IPv4: the only server address the gateway may dial. */
  expectServer?: string | null;
  /** The session's access key (ss://, ssconf:// or provider config). Kept in memory only. */
  accessKey: string;
  startUrl?: string;
  /** Extra browser arguments for this launch (tests only; the IPC never sets it). */
  extraArgs?: string[];
}

export interface SessionManagerOptions {
  /** Directory for the managed profiles (one new subdirectory per session). */
  profilesDir: string;
  gateway: GatewayClient;
  /** How long to keep a gateway after its browser exits (some browsers relaunch themselves). */
  exitGraceMs?: number;
  /** Exit IP echo URL (plain-text IP). Defaults to the gateway's default (api.ipify.org). */
  exitIpUrl?: string;
  /** Extra browser arguments, for tests only. */
  extraArgs?: (browser: BrowserInfo) => string[];
  /** Browser list; defaults to detection on this machine. */
  browsers?: () => BrowserInfo[];
}

interface Session {
  info: SessionInfo;
  proc: ChildProcess | null;
  profileDir: string;
  exitTimer: ReturnType<typeof setTimeout> | null;
}

/** Events: 'change' (SessionInfo[]). */
export class BrowserRoutingSessions extends EventEmitter {
  private sessions = new Map<string, Session>();

  constructor(private readonly opts: SessionManagerOptions) {
    super();
    opts.gateway.on('status', (id: string, status: GatewayStatus) => {
      const s = this.sessions.get(id);
      if (!s || s.info.status === 'failed') return;
      if (status === 'upstream_down' && s.info.status === 'connected') {
        // The exit stopped answering: stop this route only (the browser stays blocked).
        void this.failRoute(
          id,
          `The exit ${s.info.exitLabel ?? s.info.expectedExitIp ?? ''} stopped responding. This browser's traffic is blocked; restart the route or choose another exit.`
        );
      }
    });
    opts.gateway.on('exit', () => {
      // The helper died: every route is gone. Their browsers fail closed.
      for (const s of this.sessions.values()) {
        s.info.status = 'failed';
        s.info.verified = false;
        s.info.error =
          'Browser Routing stopped unexpectedly. Restart the routes.';
      }
      this.changed();
    });
  }

  browsers(): BrowserInfo[] {
    return (this.opts.browsers ?? detectBrowsers)();
  }

  list(): SessionInfo[] {
    return [...this.sessions.values()].map(s => ({...s.info}));
  }

  private changed() {
    this.emit('change', this.list());
  }

  /** Stops a route's gateway and keeps it listed as failed, with the reason. */
  private async failRoute(id: string, error: string) {
    const s = this.sessions.get(id);
    if (!s) return;
    s.info.status = 'failed';
    s.info.verified = false;
    s.info.error = error;
    this.changed();
    try {
      await this.opts.gateway.stop(id);
    } catch {
      // Already stopped.
    }
  }

  /** Starts a gateway, measures and verifies the exit IP, then launches the browser on it. */
  async launch(req: LaunchRequest): Promise<SessionInfo> {
    const browser = this.browsers().find(b => b.id === req.browserId);
    if (!browser)
      throw new Error('That browser was not found on this computer.');
    const id = `s${Date.now().toString(36)}${randomBytes(4).toString('hex')}`;
    const profileDir = path.join(this.opts.profilesDir, id);
    const gw = this.opts.gateway;

    const port = await gw.start(
      id,
      req.accessKey,
      req.expectServer ?? undefined
    );
    const info: SessionInfo = {
      id,
      browserId: browser.id,
      browserName: browser.name,
      region: req.region,
      regionLabel: req.regionLabel,
      exitId: req.exitId,
      exitLabel: req.exitLabel ?? null,
      expectedExitIp: req.expectedExitIp ?? null,
      mode: req.mode ?? 'legacy',
      status: 'starting',
      verified: false,
      error: null,
      exitIp: null,
      bytesUp: 0,
      bytesDown: 0,
      startedAt: Date.now(),
    };
    const session: Session = {info, proc: null, profileDir, exitTimer: null};
    this.sessions.set(id, session);
    this.changed();

    // Measure first, so the browser only starts on a route that is known to work and leaves
    // from the exit the server bound the key to.
    try {
      info.exitIp = await gw.exitIp(id, this.opts.exitIpUrl);
    } catch (e) {
      await this.stop(id);
      throw new Error(
        `The VPN exit could not be reached, so the browser was not started. (${errorText(e)})`
      );
    }
    if (info.expectedExitIp && info.exitIp !== info.expectedExitIp) {
      const got = info.exitIp;
      await this.stop(id);
      throw new Error(
        `Exit verification failed: the assigned exit is ${info.expectedExitIp}, but traffic left from ${got}. The browser was not started.`
      );
    }
    info.status = 'connected';
    info.verified = true;
    this.changed();

    try {
      const opts = {
        port,
        profileDir,
        startUrl: req.startUrl,
        extraArgs: [
          ...(this.opts.extraArgs?.(browser) ?? []),
          ...(req.extraArgs ?? []),
        ],
      };
      prepareProfile(browser, opts);
      const proc = spawn(browser.path, launchArgs(browser, opts), {
        stdio: 'ignore',
        detached: false,
        windowsHide: false,
      });
      session.proc = proc;
      await new Promise<void>((resolve, reject) => {
        proc.once('spawn', () => resolve());
        proc.once('error', reject);
      });
      if (!proc.pid) throw new Error('The browser did not start.');
      await gw.allow(id, proc.pid);
      proc.on('exit', () => this.onBrowserExit(id));
    } catch (e) {
      await this.stop(id);
      throw e;
    }
    return {...info};
  }

  private onBrowserExit(id: string) {
    const s = this.sessions.get(id);
    if (!s) return;
    s.proc = null;
    s.exitTimer = setTimeout(() => {
      void this.stop(id);
    }, this.opts.exitGraceMs ?? 5000);
  }

  /** Re-measures a session's exit IP. */
  async checkExit(id: string): Promise<SessionInfo> {
    const s = this.sessions.get(id);
    if (!s) throw new Error('No such session.');
    if (s.info.status === 'failed') return {...s.info};
    try {
      s.info.exitIp = await this.opts.gateway.exitIp(id, this.opts.exitIpUrl);
    } catch (e) {
      await this.failRoute(
        id,
        `The exit could not be reached: ${errorText(e)}`
      );
      return {...s.info};
    }
    if (s.info.expectedExitIp && s.info.exitIp !== s.info.expectedExitIp) {
      await this.failRoute(
        id,
        `Exit verification failed: the assigned exit is ${s.info.expectedExitIp}, but traffic left from ${s.info.exitIp}.`
      );
      return {...s.info};
    }
    s.info.status = 'connected';
    s.info.verified = true;
    this.changed();
    return {...s.info};
  }

  /** Refreshes byte counters from the gateway. */
  async refreshStats(): Promise<SessionInfo[]> {
    if (!this.opts.gateway.running) return this.list();
    const stats = await this.opts.gateway.stats();
    for (const st of stats) {
      const s = this.sessions.get(st.session);
      if (!s) continue;
      s.info.bytesUp = st.bytesUp;
      s.info.bytesDown = st.bytesDown;
    }
    return this.list();
  }

  /**
   * Stops a session: closes its gateway (the browser fails closed if it is still open), ends the
   * browser it launched, and deletes the session's profile.
   */
  async stop(id: string): Promise<void> {
    const s = this.sessions.get(id);
    if (!s) return;
    this.sessions.delete(id);
    if (s.exitTimer) clearTimeout(s.exitTimer);
    try {
      await this.opts.gateway.stop(id);
    } catch {
      // Already gone (helper exited or never started the session).
    }
    if (s.proc && s.proc.exitCode === null) {
      s.proc.kill();
      await new Promise(r => setTimeout(r, 1500));
    }
    fs.rm(
      s.profileDir,
      {recursive: true, force: true, maxRetries: 5},
      () => {}
    );
    this.changed();
  }

  async stopAll(): Promise<void> {
    await Promise.all([...this.sessions.keys()].map(id => this.stop(id)));
  }
}

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
