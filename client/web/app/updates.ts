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
 * The UI side of in-app updates (desktop). The main process does the checking, verifying and
 * installing (client/electron/updates); this mirrors its state and decides what to show.
 */

export type UpdateChannel = 'stable' | 'beta';

export interface UpdateSettingsView {
  autoCheck: boolean;
  autoDownload: boolean;
  channel: UpdateChannel;
}

export type UpdatePhaseView =
  | 'idle'
  | 'checking'
  | 'available'
  | 'downloading'
  | 'verifying'
  | 'ready'
  | 'installing'
  | 'failed';

export interface UpdateStateView {
  supported: boolean;
  currentVersion: string;
  platform: string | null;
  settings: UpdateSettingsView;
  phase: UpdatePhaseView;
  lastCheckAt: number | null;
  lastResult: 'up_to_date' | 'available' | 'no_info' | 'error' | null;
  available: {
    version: string;
    critical: boolean;
    required: boolean;
    notesUrl: string | null;
    notes: string | null;
    size: number;
    snoozedUntil: number | null;
  } | null;
  progress: {received: number; total: number} | null;
  error: {code: string; message: string} | null;
  justUpdated: {from: string; to: string} | null;
  updateDidNotFinish: {to: string} | null;
}

export interface UpdatesContext {
  state: UpdateStateView | null;
  /** The system VPN is connected (installing disconnects it). */
  vpnConnected: boolean;
  /** Browser Routing routes running (installing stops them). */
  browserRoutes: number;
}

export interface UpdateService {
  get(): Promise<UpdatesContext>;
  onState(listener: (s: UpdateStateView) => void): () => void;
  check(): Promise<UpdatesContext>;
  download(): Promise<void>;
  /** Only after the user confirmed (see installWarning). */
  install(): Promise<UpdatesContext>;
  snooze(version: string): Promise<void>;
  setSettings(patch: Partial<UpdateSettingsView>): Promise<void>;
  openInstaller(): Promise<void>;
  retry(): Promise<void>;
  dismiss(): Promise<void>;
}

/** What installing interrupts, for the confirmation shown before it. */
export function installWarning(ctx: UpdatesContext): {
  interrupts: boolean;
  message: string;
} {
  const vpn = ctx.vpnConnected;
  const routes = ctx.browserRoutes > 0;
  if (vpn && routes) {
    return {
      interrupts: true,
      message:
        'Installing will disconnect the VPN and stop Browser Routing for about a minute. ' +
        'Your servers, keys, account and settings are kept.',
    };
  }
  if (vpn) {
    return {
      interrupts: true,
      message:
        'Installing will disconnect the VPN for about a minute. Your servers, keys, account and ' +
        'settings are kept.',
    };
  }
  if (routes) {
    return {
      interrupts: true,
      message:
        'Installing will stop Browser Routing for about a minute. Your browser routes and ' +
        'settings are kept.',
    };
  }
  return {
    interrupts: false,
    message:
      'ProxyGridVPN will close, install the update and start again. Windows will ask for ' +
      'permission.',
  };
}

export type BannerKind =
  | 'none'
  | 'updated'
  | 'unfinished'
  | 'available'
  | 'downloading'
  | 'ready'
  | 'installing'
  | 'error';

/** Which notice the home screen shows (the Updates page always shows the full state). */
export function bannerFor(s: UpdateStateView | null, now: number): BannerKind {
  if (!s) return 'none';
  if (s.updateDidNotFinish) return 'unfinished';
  if (s.justUpdated) return 'updated';
  const a = s.available;
  if (!a) return 'none';
  const snoozed =
    !a.required && a.snoozedUntil !== null && a.snoozedUntil > now;
  if (s.phase === 'installing') return 'installing';
  if (snoozed) return 'none';
  if (
    s.error &&
    [
      'bad_checksum',
      'download',
      'low_disk',
      'install_failed',
      'install_cancelled',
    ].includes(s.error.code)
  ) {
    return 'error';
  }
  if (s.phase === 'ready') return 'ready';
  if (s.phase === 'downloading' || s.phase === 'verifying')
    return 'downloading';
  return 'available';
}

export function formatSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '';
  return bytes >= 1e6
    ? `${(bytes / 1e6).toFixed(0)} MB`
    : `${Math.ceil(bytes / 1e3)} KB`;
}
