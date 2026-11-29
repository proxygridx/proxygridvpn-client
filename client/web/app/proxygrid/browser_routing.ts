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
 * Browser Routing with a strict country lock: the user selects ONE country, and every managed
 * browser gets an exit in that country only. Different browsers get different exits while enough
 * healthy exits exist, then share fairly. Never another country, never direct.
 *
 * Each route is a local SOCKS5 gateway with its own pinned key (POST /vpn/keys {exit_id}), so the
 * server never moves it. A route counts as connected only after its exit IP was measured through
 * its own gateway and matched the assigned exit. This is proxy-level routing of each browser, not
 * a per-app VPN.
 */

import type {RouteKeyRequest, RoutingKey} from './account';
import {
  ActiveRegion,
  LocationsResponse,
  ProxyGridApiError,
  VpnStatus,
} from './api';
import {
  catalogFromLocations,
  catalogFromRegions,
  countryExits,
  CountryExit,
  exitKeyOf,
  pickExit,
  RoutingCatalog,
} from './exits';
import {browserLaunchUrl} from './open_browser';
import type {
  BrowserRoutingBackend,
  RoutingBrowser,
  RoutingSession,
} from './routing_types';

export const PROXYGRID_BROWSER_ID = 'proxygrid-browser';

/** Key errors whose server message is shown as is (the route fails closed). */
const EXACT_MESSAGE_CODES = new Set([
  'exit_unavailable',
  'exit_full_for_free',
  'no_exit_available',
  'unknown_exit',
  'bad_selector',
]);

export class ExitVerificationError extends Error {
  constructor(detail: string) {
    super(`Exit verification failed: ${detail}`);
  }
}

export interface RoutingBrowserChoice {
  id: string;
  name: string;
  kind: RoutingBrowser['kind'] | 'proxygrid';
  custom?: boolean;
}

/** What the controller needs from the account (see ProxyGridAccount). */
export interface RoutingAccount {
  readonly current: {
    status: VpnStatus | null;
    activeRegions: ActiveRegion[] | null;
  };
  routingLocations(): Promise<LocationsResponse | null>;
  routingKey(request: RouteKeyRequest, rotate?: boolean): Promise<RoutingKey>;
}

/** A route handed to ProxyGrid Browser (it verifies its own native route). */
export interface Handoff {
  exitKey: string;
  exitLabel: string;
  at: number;
}

export type LaunchResult =
  | {kind: 'session'; session: RoutingSession; notice: string | null}
  | {kind: 'handed-off'; handoff: Handoff}
  | {kind: 'browser-not-installed'};

export class BrowserRoutingController {
  private cached: RoutingCatalog | null = null;
  private selectedCountry: string | null = null;
  private handoffs: Handoff[] = [];
  private handledFailures = new Set<string>();
  /** Same-country failover for failed routes. Off unless the user turns it on. */
  failover = false;

  constructor(
    private readonly backend: BrowserRoutingBackend,
    private readonly account: RoutingAccount,
    private readonly openBrowserLink: (url: string) => Promise<boolean>
  ) {}

  get country(): string | null {
    return this.selectedCountry;
  }

  get handedOff(): readonly Handoff[] {
    return this.handoffs;
  }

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

  /** The selected country's exits (healthy and not), in server order. */
  exits(catalog: RoutingCatalog = this.catalogNow): CountryExit[] {
    return this.selectedCountry
      ? countryExits(catalog, this.selectedCountry)
      : [];
  }

  /** Detected browsers, with ProxyGrid Browser first (it routes natively, without a gateway). */
  async browsers(): Promise<RoutingBrowserChoice[]> {
    const detected = await this.backend.browsers();
    return [
      {id: PROXYGRID_BROWSER_ID, name: 'ProxyGrid Browser', kind: 'proxygrid'},
      ...detected,
    ];
  }

  /** Lets the user add a browser by choosing its executable. */
  async addBrowser(): Promise<RoutingBrowser | null> {
    return this.backend.addBrowser ? this.backend.addBrowser() : null;
  }

  /**
   * Selects the Browser Routing country. Changing it stops every managed route (their browsers
   * lose connectivity and fail closed), then reassigns the same browsers in the new country.
   * Nothing keeps an old-country route.
   */
  async setCountry(
    country: string
  ): Promise<{stopped: number; results: LaunchResult[]; errors: string[]}> {
    if (country === this.selectedCountry) {
      return {stopped: 0, results: [], errors: []};
    }
    const running = await this.backend.list();
    const browsers = running.map(s => s.browserId);
    for (const s of running) await this.backend.stop(s.id);
    this.handoffs = [];
    this.handledFailures.clear();
    this.selectedCountry = country;
    if (!browsers.length) return {stopped: 0, results: [], errors: []};
    const {results, errors} = await this.autoAssign(browsers);
    return {stopped: running.length, results, errors};
  }

  /** Turns Browser Routing off: stops every route. */
  async stopAll(): Promise<void> {
    for (const s of await this.backend.list()) await this.backend.stop(s.id);
    this.handoffs = [];
  }

  /** Current local assignments per exit (active routes and handoffs). */
  private async assignments(): Promise<Map<string, number>> {
    const counts = new Map<string, number>();
    const add = (k: string) => counts.set(k, (counts.get(k) ?? 0) + 1);
    for (const s of await this.backend.list()) {
      if (s.status === 'failed' || s.status === 'stopped') continue;
      add(exitKeyOf(s.exitId, s.region));
    }
    for (const h of this.handoffs) add(h.exitKey);
    return counts;
  }

  /** Launches each browser on its own exit, balanced across the country's healthy exits. */
  async autoAssign(
    browserIds: string[]
  ): Promise<{results: LaunchResult[]; errors: string[]}> {
    const results: LaunchResult[] = [];
    const errors: string[] = [];
    for (const id of browserIds) {
      try {
        results.push(await this.launch(id, null));
      } catch (e) {
        errors.push(`${id}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    return {results, errors};
  }

  /**
   * Launches one browser in the selected country. exitKey picks a specific healthy exit of that
   * country; null assigns the least-used one.
   */
  async launch(
    browserId: string,
    exitKey: string | null,
    exclude: ReadonlySet<string> = new Set()
  ): Promise<LaunchResult> {
    const country = this.selectedCountry;
    if (!country) throw new Error('Select a country first.');
    const catalog = await this.catalog();
    const exits = countryExits(catalog, country);
    const countryLabel =
      catalog.countries.find(c => c.country === country)?.label ?? country;
    let exit: CountryExit | null;
    if (exitKey) {
      exit = exits.find(e => e.key === exitKey) ?? null;
      if (!exit) {
        throw new Error(
          `That exit is not in ${countryLabel}. Choose one of its exits.`
        );
      }
      if (!exit.available) {
        throw new Error(
          'This exit is unavailable right now. Choose another exit or Auto Assign.'
        );
      }
    } else {
      exit = pickExit(exits, await this.assignments(), exclude);
      if (!exit) {
        throw new Error(
          `No healthy exit is available in ${countryLabel}. Browser Routing is blocked; it never uses another country.`
        );
      }
    }

    if (browserId === PROXYGRID_BROWSER_ID) {
      // ProxyGrid Browser pins this exit on its own native route; it never uses these gateways.
      const opened = await this.openBrowserLink(
        browserLaunchUrl({region: exit.location, exit: exit.id})
      );
      if (!opened) return {kind: 'browser-not-installed'};
      const handoff = {
        exitKey: exit.key,
        exitLabel: exit.label,
        at: Date.now(),
      };
      this.handoffs.push(handoff);
      return {kind: 'handed-off', handoff};
    }

    let key: RoutingKey;
    try {
      key = await this.account.routingKey(
        exit.id
          ? {kind: 'pinned', exitId: exit.id, location: exit.location}
          : {kind: 'legacy-region', location: exit.location}
      );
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
    // Rule 8: the key must be bound to the chosen exit, in the selected country, with the
    // registry's IPv4. The gateway then checks the measured IP against it.
    if (exit.id) {
      if (key.mode !== 'pinned' || key.exit?.exitId !== exit.id) {
        throw new ExitVerificationError(
          `the server bound this key to ${key.exit?.exitId ?? 'no exit'}, not ${exit.id}.`
        );
      }
    }
    if (key.exit?.country && key.exit.country !== country) {
      throw new ExitVerificationError(
        `${key.exit.label} is in ${key.exit.country}, not ${countryLabel}.`
      );
    }
    if (exit.ipv4 && key.exit?.ipv4 && exit.ipv4 !== key.exit.ipv4) {
      throw new ExitVerificationError(
        `the key's exit address ${key.exit.ipv4} differs from the listed ${exit.ipv4}.`
      );
    }
    const expectedExitIp = exit.ipv4 ?? key.exit?.ipv4 ?? null;
    if (exit.id && !expectedExitIp) {
      throw new ExitVerificationError(`no IPv4 is listed for ${exit.label}.`);
    }
    const session = await this.backend.launch({
      browserId,
      region: exit.location,
      regionLabel: `${countryLabel} · ${exit.locationLabel}`,
      exitId: exit.id,
      exitLabel: exit.label,
      expectedExitIp,
      mode: key.mode,
      accessKey: key.accessKey,
    });
    const notice = key.exit?.draining
      ? `${exit.label} is being retired. New routes will use other exits.`
      : null;
    return {kind: 'session', session, notice};
  }

  /** Re-measures every active route's exit IP through its own gateway. */
  async verifyAll(): Promise<RoutingSession[]> {
    const out: RoutingSession[] = [];
    for (const s of await this.backend.list()) {
      if (s.status === 'failed' || s.status === 'stopped') continue;
      out.push(await this.backend.checkExit(s.id));
    }
    return out;
  }

  /** Restarts a route on the same exit (same browser, new managed session). */
  async restart(id: string): Promise<LaunchResult> {
    const s = (await this.backend.list()).find(x => x.id === id);
    if (!s) throw new Error('That route has ended.');
    await this.backend.stop(id);
    this.handledFailures.delete(id);
    return this.launch(s.browserId, exitKeyOf(s.exitId, s.region));
  }

  /** Moves a route to another exit of the selected country (explicit user action). */
  async moveTo(id: string, exitKey: string | null): Promise<LaunchResult> {
    const s = (await this.backend.list()).find(x => x.id === id);
    if (!s) throw new Error('That route has ended.');
    await this.backend.stop(id);
    return this.launch(s.browserId, exitKey);
  }

  stop(id: string): Promise<void> {
    return this.backend.stop(id);
  }

  list(): Promise<RoutingSession[]> {
    return this.backend.list();
  }

  checkExit(id: string): Promise<RoutingSession> {
    return this.backend.checkExit(id);
  }

  /**
   * With failover on, moves each newly failed route to another healthy exit of the same country
   * and returns a notice for each move. With failover off (the default), failed routes stay
   * stopped and blocked.
   */
  async handleFailures(sessions: RoutingSession[]): Promise<string[]> {
    const notices: string[] = [];
    if (!this.failover) return notices;
    for (const s of sessions) {
      if (s.status !== 'failed' || this.handledFailures.has(s.id)) continue;
      this.handledFailures.add(s.id);
      const failedKey = exitKeyOf(s.exitId, s.region);
      await this.backend.stop(s.id);
      try {
        const r = await this.launch(s.browserId, null, new Set([failedKey]));
        if (r.kind === 'session') {
          notices.push(
            `${s.browserName} switched from ${s.exitLabel ?? failedKey} to ${r.session.exitLabel ?? 'another exit'} in the same country because ${s.exitLabel ?? 'its exit'} failed.`
          );
        }
      } catch (e) {
        notices.push(
          `${s.browserName} stays blocked: ${e instanceof Error ? e.message : String(e)}`
        );
      }
    }
    return notices;
  }
}
