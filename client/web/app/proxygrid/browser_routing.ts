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
 * Browser Routing: launch a browser whose traffic goes through a ProxyGrid VPN exit, picked by
 * country, location and exit (each can be Auto). This is proxy-level routing of that browser (a
 * local SOCKS5 gateway per session), not a per-app VPN: other apps are not affected, and UDP is
 * not carried.
 *
 * Sessions are sticky: a session keeps the exit it started on for its whole life. Changing the
 * picker only affects new launches, or a session the user explicitly switches.
 */

import type {RoutingKey} from './account';
import {
  ActiveRegion,
  LocationsResponse,
  ProxyGridApiError,
  VpnStatus,
} from './api';
import {
  catalogFromLocations,
  catalogFromRegions,
  ResolvedSelection,
  resolveChoice,
  RoutingCatalog,
  RoutingChoice,
} from './exits';
import {browserLaunchUrl} from './open_browser';
import {
  BrowserRoutingBackend,
  RoutingBrowser,
  RoutingSession,
} from '../platform';

export const PROXYGRID_BROWSER_ID = 'proxygrid-browser';

/** Key errors whose server message is shown as is (the session fails closed). */
const EXACT_MESSAGE_CODES = new Set([
  'exit_unavailable',
  'exit_full_for_free',
  'no_exit_available',
  'unknown_location',
  'unknown_country',
  'unknown_exit',
  'bad_selector',
]);

export interface RoutingBrowserChoice {
  id: string;
  name: string;
  kind: RoutingBrowser['kind'] | 'proxygrid';
}

/** What the controller needs from the account (see ProxyGridAccount). */
export interface RoutingAccount {
  readonly current: {
    status: VpnStatus | null;
    activeRegions: ActiveRegion[] | null;
  };
  routingLocations(): Promise<LocationsResponse | null>;
  routingKey(
    selection: ResolvedSelection,
    rotate?: boolean
  ): Promise<RoutingKey>;
}

export type LaunchResult =
  | {kind: 'session'; session: RoutingSession; notice: string | null}
  | {kind: 'handed-off'}
  | {kind: 'browser-not-installed'};

export class BrowserRoutingController {
  private cached: RoutingCatalog | null = null;

  constructor(
    private readonly backend: BrowserRoutingBackend,
    private readonly account: RoutingAccount,
    private readonly openBrowserLink: (url: string) => Promise<boolean>
  ) {}

  /** The last catalog loaded, or the region fallback before the first load. */
  get catalogNow(): RoutingCatalog {
    return this.cached ?? this.fallback();
  }

  private fallback(): RoutingCatalog {
    const s = this.account.current;
    return catalogFromRegions(s.status, s.activeRegions);
  }

  /**
   * Loads countries → locations → exits from GET /vpn/locations. While the backend does not
   * have it (404), uses one exit per active region from GET /vpn/plans.
   */
  async catalog(): Promise<RoutingCatalog> {
    try {
      const resp = await this.account.routingLocations();
      const catalog = resp ? catalogFromLocations(resp) : this.fallback();
      this.cached = catalog;
      return catalog;
    } catch (e) {
      if (this.cached) return this.cached;
      throw e;
    }
  }

  /** Detected browsers, with ProxyGrid Browser first (it routes natively, without a gateway). */
  async browsers(): Promise<RoutingBrowserChoice[]> {
    const detected = await this.backend.browsers();
    return [
      {id: PROXYGRID_BROWSER_ID, name: 'ProxyGrid Browser', kind: 'proxygrid'},
      ...detected,
    ];
  }

  /**
   * Launches a browser on the chosen exit. rotate asks the server for a new key for this
   * selector (an explicit user action only).
   */
  async launch(
    browserId: string,
    choice: RoutingChoice,
    rotate = false
  ): Promise<LaunchResult> {
    const catalog = await this.catalog();
    const selection = resolveChoice(catalog, choice);
    if (browserId === PROXYGRID_BROWSER_ID) {
      // ProxyGrid Browser opens a profile on its own VPN route; it never uses these gateways.
      const opened = await this.openBrowserLink(
        browserLaunchUrl({
          region: selection.location,
          location: choice.location,
          exit: choice.exitId,
        })
      );
      return opened ? {kind: 'handed-off'} : {kind: 'browser-not-installed'};
    }
    let key: RoutingKey;
    try {
      key = await this.account.routingKey(selection, rotate);
    } catch (e) {
      if (
        e instanceof ProxyGridApiError &&
        e.code &&
        EXACT_MESSAGE_CODES.has(e.code)
      ) {
        throw new Error(e.message);
      }
      throw e;
    }
    const session = await this.backend.launch({
      browserId,
      region: selection.location,
      regionLabel: selection.label,
      exitId: key.exit?.exitId ?? choice.exitId,
      exitLabel: key.exit?.label ?? null,
      expectedExitIp: key.exit?.ipv4 ?? null,
      mode: key.mode,
      accessKey: key.accessKey,
    });
    const notice = key.migratedFrom
      ? `Exit changed because ${this.exitLabel(catalog, key.migratedFrom)} became unavailable.`
      : key.exit?.draining
        ? `${key.exit.label} is being retired. Choose another exit for new sessions.`
        : null;
    return {kind: 'session', session, notice};
  }

  private exitLabel(catalog: RoutingCatalog, exitId: string): string {
    for (const c of catalog.countries) {
      for (const l of c.locations) {
        const e = l.exits.find(x => x.id === exitId);
        if (e) return e.label;
      }
    }
    return exitId;
  }

  /** Moves a running session to another exit: stops it, then launches the same browser anew. */
  async switchSession(
    id: string,
    choice: RoutingChoice
  ): Promise<LaunchResult> {
    const current = (await this.backend.list()).find(s => s.id === id);
    if (!current) throw new Error('That session has ended.');
    await this.backend.stop(id);
    return this.launch(current.browserId, choice);
  }

  list(): Promise<RoutingSession[]> {
    return this.backend.list();
  }

  checkExit(id: string): Promise<RoutingSession> {
    return this.backend.checkExit(id);
  }

  stop(id: string): Promise<void> {
    return this.backend.stop(id);
  }
}
