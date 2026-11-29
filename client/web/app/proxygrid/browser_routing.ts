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
 * Browser Routing: launch a browser whose traffic goes through a ProxyGrid VPN server, picked by
 * country and exit IP. This is proxy-level routing of that browser (a local SOCKS5 gateway per
 * session), not a per-app VPN: other apps are not affected, and UDP is not carried.
 */

import {ActiveRegion, VpnStatus} from './api';
import {exitIdForChoice, routingRegions, RoutingRegion} from './exits';
import {browserLaunchUrl} from './open_browser';
import {
  BrowserRoutingBackend,
  RoutingBrowser,
  RoutingSession,
} from '../platform';

export const PROXYGRID_BROWSER_ID = 'proxygrid-browser';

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
  routingAccessKey(region: string, exitId: string | null): Promise<string>;
}

export type LaunchResult =
  | {kind: 'session'; session: RoutingSession}
  | {kind: 'handed-off'}
  | {kind: 'browser-not-installed'};

export class BrowserRoutingController {
  constructor(
    private readonly backend: BrowserRoutingBackend,
    private readonly account: RoutingAccount,
    private readonly openBrowserLink: (url: string) => Promise<boolean>
  ) {}

  regions(): RoutingRegion[] {
    const s = this.account.current;
    return routingRegions(s.status, s.activeRegions);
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
   * Launches a browser in a region. exitChoice is an exit id, or null for "Auto" (or a region
   * with one exit).
   */
  async launch(
    browserId: string,
    region: string,
    exitChoice: string | null
  ): Promise<LaunchResult> {
    const info = this.regions().find(r => r.region === region);
    if (!info) throw new Error('That location is not available.');
    if (browserId === PROXYGRID_BROWSER_ID) {
      // ProxyGrid Browser opens a profile on its own VPN route; it never uses these gateways.
      const opened = await this.openBrowserLink(browserLaunchUrl(region));
      return opened ? {kind: 'handed-off'} : {kind: 'browser-not-installed'};
    }
    const exitId = exitIdForChoice(info, exitChoice);
    const accessKey = await this.account.routingAccessKey(region, exitId);
    const session = await this.backend.launch({
      browserId,
      region,
      regionLabel: info.label,
      exitId,
      accessKey,
    });
    return {kind: 'session', session};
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
