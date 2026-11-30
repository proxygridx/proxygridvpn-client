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

import {
  isProxyGridKey,
  ActiveRegion,
  LocationsResponse,
  PROXYGRID_REGIONS,
  VpnKeyAccess,
  ProxyGridApi,
  regionLabel,
  ProxyGridApiError,
  VpnStatus,
} from './api';
import {userMessage} from './errors';
import {CatalogCountry, catalogFromLocations, isIPv4} from './exits';
import {awaitingVerification} from './free_activation';
import {liveLocations, locationChoices} from './location_list';
import {ProxyGridSession, SessionState} from './session';
import {ServerAlreadyAdded} from '../../model/errors';

/** What the UI renders for the ProxyGrid tab. */
export interface ProxyGridAccountState {
  session: SessionState;
  status: VpnStatus | null;
  /** Regions with an active node (GET /vpn/plans), or null before they are loaded. */
  activeRegions: ActiveRegion[] | null;
  /** Countries and locations from the exit pools API (GET /vpn/locations), or null without it. */
  locations: CatalogCountry[] | null;
  loading: boolean;
  error: string | null;
  selectedRegion: string;
  /** Server id of the ProxyGrid key for the selected region, once provisioned. */
  serverId: string | null;
  /** True while the status is older than one refresh interval (offline, API down). */
  stale: boolean;
  /** A ProxyGrid page that resolves `error` (verify, recover, appeal), from the server. */
  errorActionUrl: string | null;
  /** Until when the server asked not to try again (retry_after), as a timestamp in ms. */
  retryAt: number | null;
}

/** Errors that depend on the Free-plan state: the status is re-read after them. */
const FREE_PLAN_CODES = new Set([
  'email_verification_required',
  'free_entitlement_claimed',
  'account_restricted',
]);

/** The subset of the server repository the account needs. */
/**
 * What a Browser Routing route needs a key for: a pinned exit (exit pools API), or the legacy
 * region key while the pools API is not deployed. Routes never use server-side auto keys, which
 * the server may move to another exit.
 */
export type RouteKeyRequest =
  | {kind: 'pinned'; exitId: string; location: string}
  | {kind: 'legacy-region'; location: string};

/** A Browser Routing session key and the exit the server bound it to. */
export interface RoutingKey {
  accessKey: string;
  mode: 'pinned' | 'auto' | 'legacy';
  /** The exit from the key response; null for legacy region keys. */
  exit: {
    exitId: string;
    label: string;
    ipv4: string | null;
    country: string | null;
    location: string | null;
    draining: boolean;
  } | null;
  /** The exit id an auto key moved away from (shown once per move), or null. */
  migratedFrom: string | null;
}

function routingExit(access: VpnKeyAccess): RoutingKey['exit'] {
  const exit = access.key.exit;
  if (!exit || typeof exit.exit_id !== 'string') return null;
  return {
    exitId: exit.exit_id,
    label: exit.label ?? exit.exit_id,
    ipv4: isIPv4(exit.ipv4) ? exit.ipv4 : null,
    country: typeof exit.country === 'string' ? exit.country : null,
    location: typeof exit.location === 'string' ? exit.location : null,
    draining: exit.draining === true,
  };
}

export interface AccountServerStore {
  add(accessKey: string): Promise<void>;
  forget(serverId: string): Promise<void>;
  getAll(): Array<{id: string; name: string}>;
  getAccessKey(serverId: string): string | undefined;
}

export interface AccountPreferences {
  get(name: string): string | null;
  set(name: string, value: string): void;
}

const SELECTED_REGION_PREF = 'proxygrid_region';
export const STATUS_REFRESH_MS = 60 * 1000;

/**
 * Glue between the ProxyGrid session/API and the app's server list. A ProxyGrid region is just
 * an Outline dynamic key (ssconf://api.proxygrid.net/vpn/c/<token>) in the server repository,
 * so connecting, reconnecting and status reporting use the same tunnel code as any other key.
 * The dynamic key also gives server-side failover: if the region's node goes down, the next
 * connect is served by the user's key in another healthy region.
 */
export class ProxyGridAccount {
  private state: ProxyGridAccountState;
  private listeners = new Set<(s: ProxyGridAccountState) => void>();
  private lastStatusAt = 0;
  private refreshTimer: ReturnType<typeof setInterval> | null = null;
  private inflight: Promise<void> | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly session: ProxyGridSession,
    private readonly api: ProxyGridApi,
    private readonly servers: AccountServerStore,
    private readonly prefs: AccountPreferences,
    private readonly now: () => number = Date.now
  ) {
    const region =
      prefs.get(SELECTED_REGION_PREF) ?? PROXYGRID_REGIONS[0].region;
    this.state = {
      session: session.state,
      status: null,
      activeRegions: null,
      locations: null,
      loading: false,
      error: null,
      selectedRegion: region,
      serverId: null,
      stale: false,
      errorActionUrl: null,
      retryAt: null,
    };
    session.onChange(s => {
      this.update({session: s});
      if (s.kind === 'signedIn') void this.refresh();
    });
  }

  get current(): ProxyGridAccountState {
    return this.state;
  }

  onChange(listener: (s: ProxyGridAccountState) => void): () => void {
    this.listeners.add(listener);
    listener(this.state);
    return () => this.listeners.delete(listener);
  }

  private update(patch: Partial<ProxyGridAccountState>) {
    this.state = {...this.state, ...patch};
    for (const l of this.listeners) l(this.state);
  }

  /** Starts periodic status refresh (call when the app is in the foreground). */
  start() {
    if (this.refreshTimer) return;
    void this.refresh();
    this.refreshTimer = setInterval(() => {
      void this.refresh();
    }, STATUS_REFRESH_MS);
  }

  stop() {
    if (this.refreshTimer) clearInterval(this.refreshTimer);
    this.refreshTimer = null;
  }

  private async withAuthRetry<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (e) {
      if (e instanceof ProxyGridApiError && e.status === 401) {
        // The id token may have been revoked or expired early; refresh once and retry.
        this.session.invalidateIdToken();
        return await fn();
      }
      throw e;
    }
  }

  /** Refreshes plan, usage and region health. Concurrent calls share one request. */
  refresh(): Promise<void> {
    if (this.session.state.kind !== 'signedIn') {
      this.update({status: null, serverId: null, error: null, stale: false});
      return Promise.resolve();
    }
    if (!this.inflight) {
      this.inflight = (async () => {
        this.update({loading: true});
        try {
          const [status, activeRegions, locations] = await Promise.all([
            this.withAuthRetry(() => this.api.status()),
            // The active-region list is optional: keep the last one if it fails.
            this.api
              .plans()
              .then(p => p.regions ?? null)
              .catch(() => this.state.activeRegions),
            // Locations from the exit pools API (null on a backend without it).
            this.api
              .locations()
              .then(r => (r ? catalogFromLocations(r).countries : null))
              .catch(() => this.state.locations),
          ]);
          this.lastStatusAt = this.now();
          // Only some regions are live. If the saved choice is not one of them, move to the
          // first live region so one tap connects.
          const live = liveLocations(
            locationChoices(locations, status, activeRegions)
          );
          if (live.length > 0 && !live.includes(this.state.selectedRegion)) {
            this.prefs.set(SELECTED_REGION_PREF, live[0]);
            this.state = {...this.state, selectedRegion: live[0]};
          }
          this.update({
            status,
            activeRegions,
            locations,
            error: null,
            errorActionUrl: null,
            stale: false,
            serverId: this.findServerForRegion(this.state.selectedRegion),
          });
        } catch (e) {
          const stale =
            this.now() - this.lastStatusAt > STATUS_REFRESH_MS * 2 ||
            !this.state.status;
          this.update({
            error: errorMessage(e),
            errorActionUrl:
              e instanceof ProxyGridApiError ? (e.actionUrl ?? null) : null,
            stale,
          });
        } finally {
          this.update({loading: false});
          this.inflight = null;
        }
      })();
    }
    return this.inflight;
  }

  /** Shows an error (for example a failed sign-in) in the ProxyGrid tab. */
  reportError(message: string | null) {
    this.update({error: message, errorActionUrl: null});
  }

  /**
   * Shows a failed action: the server's message, its action link when it sent one, and its
   * retry_after, until which connecting is refused locally. Nothing is retried automatically.
   */
  reportFailure(e: unknown) {
    const api = e instanceof ProxyGridApiError ? e : null;
    const patch: Partial<ProxyGridAccountState> = {
      error: errorMessage(e),
      errorActionUrl: api?.actionUrl ?? null,
    };
    if (api?.retryAfter) {
      const retryAt = this.now() + api.retryAfter * 1000;
      patch.retryAt = retryAt;
      if (this.retryTimer) clearTimeout(this.retryTimer);
      this.retryTimer = setTimeout(() => {
        this.retryTimer = null;
        if (this.state.retryAt === retryAt) this.update({retryAt: null});
      }, api.retryAfter * 1000);
    }
    this.update(patch);
    // Show the current Free-plan state next to the error (a status read, not a retry).
    if (api?.code && FREE_PLAN_CODES.has(api.code)) void this.refresh();
  }

  /** Minutes left before the server allows another attempt, or 0. */
  retryWaitMinutes(): number {
    const left = (this.state.retryAt ?? 0) - this.now();
    return left > 0 ? Math.ceil(left / 60000) : 0;
  }

  /**
   * Re-reads the status when the user may have just verified on the website (the app window
   * regained focus or the app resumed). Does nothing unless verification is pending.
   */
  recheckVerification(): Promise<void> {
    return awaitingVerification(this.state.status)
      ? this.refresh()
      : Promise.resolve();
  }

  selectRegion(region: string) {
    this.prefs.set(SELECTED_REGION_PREF, region);
    this.update({
      selectedRegion: region,
      serverId: this.findServerForRegion(region),
    });
  }

  private proxyGridServers(): Array<{id: string; name: string; key: string}> {
    const out = [];
    for (const s of this.servers.getAll()) {
      const key = this.servers.getAccessKey(s.id);
      if (key && isProxyGridKey(key)) out.push({id: s.id, name: s.name, key});
    }
    return out;
  }

  private regionKeyName(region: string): string {
    return `ProxyGrid ${regionLabel(region, this.state.status)}`;
  }

  private findServerForRegion(region: string): string | null {
    const name = this.regionKeyName(region);
    // The backend names the dynamic key "ProxyGrid <Region>" in the URL fragment.
    const match = this.proxyGridServers().find(
      s =>
        s.name === name ||
        decodeURIComponent(s.key.split('#')[1] ?? '') === name
    );
    return match?.id ?? null;
  }

  /**
   * Makes sure the selected region has a key in the server list and returns its server id.
   * Reuses the user's existing key for the region; creates one only if there is none.
   */
  async ensureRegionServer(): Promise<string> {
    const region = this.state.selectedRegion;
    const regionStatus = this.state.status?.regions.find(
      r => r.region === region
    );
    // The server asked to wait (retry_after): don't send another request before then.
    const wait = this.retryWaitMinutes();
    if (wait > 0) {
      throw new Error(
        `Too many attempts. Try again in ${wait} minute${wait === 1 ? '' : 's'}.`
      );
    }
    // A suspended key fails at the dynamic-key fetch; say why up front instead of retrying.
    if (isQuotaBlocked(this.state.status, region)) {
      throw new Error(QUOTA_MESSAGE);
    }
    if (regionStatus?.key?.status === 'suspended_admin') {
      throw new Error(
        'VPN access for this account is paused. Contact ProxyGrid support.'
      );
    }
    const existing = this.findServerForRegion(region);
    if (existing) return existing;
    if (this.session.state.kind !== 'signedIn') {
      throw new Error('Sign in to ProxyGrid first.');
    }
    // Reuse the existing key (key creation is rate limited per day); create one only when
    // the region has none, or the listed key has gone (revoked between refreshes).
    const keyId =
      regionStatus?.key && regionStatus.key.status !== 'revoked'
        ? regionStatus.key.key_id
        : null;
    const access = await this.withAuthRetry(async () => {
      if (keyId) {
        try {
          return await this.api.keyAccess(keyId);
        } catch (e) {
          if (!(e instanceof ProxyGridApiError && e.status === 404)) throw e;
        }
      }
      return this.api.createKey(region);
    });
    try {
      await this.servers.add(access.ssconf_url);
    } catch (e) {
      // Already in the list (same token): fall through to the lookup.
      if (!(e instanceof ServerAlreadyAdded)) throw e;
    }
    const id = this.findServerForRegion(region);
    if (!id) throw new Error('Could not add the ProxyGrid key.');
    this.update({serverId: id});
    void this.refresh();
    return id;
  }

  private seenMigrations = new Map<string, string>();

  /** The exit an auto key moved away from, the first time this move is seen; else null. */
  private newMigration(
    selection: RouteKeyRequest,
    m: VpnKeyAccess['migrated_from']
  ): string | null {
    if (!m?.exit_id || !m.at) return null;
    const key = JSON.stringify(selection);
    if (this.seenMigrations.get(key) === m.at) return null;
    this.seenMigrations.set(key, m.at);
    return m.exit_id;
  }

  /** GET /vpn/locations, or null while the backend does not have it (404). */
  routingLocations(): Promise<LocationsResponse | null> {
    return this.withAuthRetry(() => this.api.locations());
  }

  /**
   * The key for a Browser Routing session. Selector keys (exit pools) are reused server side
   * (reuse: true) unless the user explicitly asks for a new one (rotate). The legacy region key
   * is the region's existing key, the same one the system VPN uses. Nothing here creates a key
   * per launch: key creation is rate limited per day.
   */
  async routingKey(
    selection: RouteKeyRequest,
    rotate = false
  ): Promise<RoutingKey> {
    const region = selection.location;
    if (isQuotaBlocked(this.state.status, region)) {
      throw new Error(QUOTA_MESSAGE);
    }
    const regionStatus = this.state.status?.regions.find(
      r => r.region === region
    );
    if (regionStatus?.key?.status === 'suspended_admin') {
      throw new Error(
        'VPN access for this account is paused. Contact ProxyGrid support.'
      );
    }
    if (this.session.state.kind !== 'signedIn') {
      throw new Error('Sign in to ProxyGrid first.');
    }
    if (selection.kind === 'pinned') {
      const access = await this.withAuthRetry(() =>
        this.api.createSelectorKey({exit_id: selection.exitId}, rotate)
      );
      return {
        accessKey: access.ssconf_url,
        mode: access.key.selection?.mode === 'pinned' ? 'pinned' : 'auto',
        exit: routingExit(access),
        migratedFrom: this.newMigration(selection, access.migrated_from),
      };
    }
    const serverId = this.findServerForRegion(region);
    const server = serverId
      ? this.proxyGridServers().find(s => s.id === serverId)
      : undefined;
    if (server) {
      return {
        accessKey: server.key,
        mode: 'legacy',
        exit: null,
        migratedFrom: null,
      };
    }
    const keyId =
      regionStatus?.key && regionStatus.key.status !== 'revoked'
        ? regionStatus.key.key_id
        : null;
    const access = await this.withAuthRetry(async () => {
      if (keyId) {
        try {
          return await this.api.keyAccess(keyId);
        } catch (e) {
          if (!(e instanceof ProxyGridApiError && e.status === 404)) throw e;
        }
      }
      return this.api.createKey(region);
    });
    return {
      accessKey: access.ssconf_url,
      mode: 'legacy',
      exit: routingExit(access),
      migratedFrom: null,
    };
  }

  /** Signs out and removes every ProxyGrid key from the device. */
  async signOut(disconnect: (serverId: string) => Promise<void>) {
    for (const s of this.proxyGridServers()) {
      try {
        await disconnect(s.id);
      } catch (e) {
        console.warn('disconnect before sign-out failed', e);
      }
      await this.servers.forget(s.id);
    }
    await this.session.signOut();
    this.update({status: null, serverId: null, error: null});
  }

  /** Ids of servers that belong to ProxyGrid, so the own-server list can hide them. */
  proxyGridServerIds(): Set<string> {
    return new Set(this.proxyGridServers().map(s => s.id));
  }
}

export const QUOTA_MESSAGE =
  'Your data allowance for this period is used up. Upgrade your plan or wait for the next period.';

/** True when the plan is over quota or the region's key is suspended for quota. */
export function isQuotaBlocked(
  status: VpnStatus | null | undefined,
  region: string
): boolean {
  if (!status) return false;
  if (status.over_quota) return true;
  const key = status.regions.find(r => r.region === region)?.key;
  return key?.status === 'suspended_quota';
}

function errorMessage(e: unknown): string {
  return userMessage(e);
}
