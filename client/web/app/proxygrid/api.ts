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
 * Typed client for the ProxyGridVPN API (backend/handlers/vpn.py and console.py in the
 * ProxyGrid repository). Shapes mirror the backend responses exactly.
 */

import {INSTALLATION_ID_HEADER} from './installation_id';

export const DEFAULT_API_BASE = 'https://api.proxygrid.net';

/** The regions ProxyGrid plans to serve, in display order. */
export const PROXYGRID_REGIONS: ReadonlyArray<{region: string; label: string}> =
  [
    {region: 'ap-northeast-1', label: 'Tokyo'},
    {region: 'ap-northeast-2', label: 'Seoul'},
    {region: 'us-east-1', label: 'Virginia'},
    {region: 'eu-central-1', label: 'Frankfurt'},
  ];

export interface VpnKeySummary {
  key_id: string;
  region: string;
  status: 'active' | 'suspended_quota' | 'suspended_admin' | 'revoked' | string;
  created_at?: string;
}

export interface VpnRegionStatus {
  region: string;
  label: string;
  node_id: string;
  node_status: 'active' | 'down' | string;
  key: VpnKeySummary | null;
}

export interface VpnStatus {
  enabled: boolean;
  suspended: boolean;
  plan: {
    id: string;
    name: string;
    quota_bytes: number;
    period_start: string;
    period_end: string;
  };
  used_bytes: number;
  remaining_bytes: number;
  over_quota: boolean;
  regions: VpnRegionStatus[];
  reactivated: boolean;
  queued_plan: {plan: string; period_start: string; period_end: string} | null;
  /** Free-plan activation. Absent on backends without it: treat as nothing to do. */
  free?: FreeStatus;
  /** Present only once route limits are enforced. */
  limits?: {routes?: number; exit_selection?: string};
}

export type FreeState =
  | 'active'
  | 'email_required'
  | 'phone_required'
  | 'claimed_elsewhere'
  | 'restricted'
  | 'not_needed';

export interface FreeStatus {
  state: FreeState | string;
  phone_masked?: string | null;
  activate_url?: string;
  /** Optional server text and link, used for states this build doesn't know. */
  message?: string;
  action_url?: string;
}

/** The exit a key is bound to (exit pools API v1). */
export interface KeyExit {
  exit_id: string;
  label?: string;
  ipv4?: string;
  location?: string;
  country?: string;
  status?: string;
  draining?: boolean;
}

export interface KeySelection {
  mode: 'pinned' | 'auto' | string;
  country?: string;
  location?: string;
  exit_id?: string;
}

/** A key selector for POST /vpn/keys (exit pools API v1). */
export type KeySelector =
  | {exit_id: string}
  | {location: string}
  | {country: string};

/** GET /vpn/locations (exit pools API v1). */
export interface LocationsResponse {
  countries: Array<{
    country: string;
    label?: string;
    status?: string;
    locations: Array<{
      location: string;
      label?: string;
      status?: string;
      exits: Array<{
        exit_id: string;
        label?: string;
        ipv4?: string;
        status?: string;
        load?: string | null;
      }>;
    }>;
  }>;
}

export interface VpnKeyAccess {
  key: VpnKeySummary & {selection?: KeySelection; exit?: KeyExit};
  /** True when an existing key was returned (reuse). */
  reused?: boolean;
  /** The most recent move of an auto key to another exit. */
  migrated_from?: {
    exit_id?: string;
    to_exit_id?: string;
    at?: string;
    reason?: 'exit_unavailable' | 'draining' | string;
  };
  /** Dynamic key, ssconf://api.proxygrid.net/vpn/c/<token>#name. Preferred: survives failover. */
  ssconf_url: string;
  /** Static key for the current node, when the node has an address. */
  ss_url?: string;
}

/** A region with an active VPN node (GET /vpn/plans). */
export interface ActiveRegion {
  region: string;
  label: string;
}

export interface VpnPlan {
  id: string;
  name: string;
  quota_gb: number;
  price_usd: number;
  days?: number;
}

export interface PublicPricing {
  currency: string;
  vpn: {
    plans: VpnPlan[];
    regions: Array<{
      region: string;
      label: string;
      status: 'available' | 'degraded' | 'coming_soon';
    }>;
  };
}

export class ProxyGridApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    /** The backend's machine-readable error code, e.g. "client_not_allowed". */
    readonly code?: string,
    /** A ProxyGrid page that resolves the error (verify, recover, appeal), when the server sent one. */
    readonly actionUrl?: string,
    /** Seconds to wait before trying again (rate limits), from the body or Retry-After. */
    readonly retryAfter?: number
  ) {
    super(message);
    this.name = 'ProxyGridApiError';
  }

  get isAuthError() {
    return this.status === 401 || this.status === 403;
  }
}

type FetchFn = typeof fetch;

/** The only requests that carry the installation ID (contract 3.1). */
const INSTALLATION_ID_PATHS = new Set(['/vpn/keys', '/vpn/free/activate']);

/** True for https pages on proxygrid.net (or a subdomain), the only action links the app opens. */
export function isProxyGridPage(url: string): boolean {
  try {
    const u = new URL(url);
    return (
      u.protocol === 'https:' &&
      (u.hostname === 'proxygrid.net' || u.hostname.endsWith('.proxygrid.net'))
    );
  } catch {
    return false;
  }
}

function retryAfterSeconds(
  fromBody: unknown,
  response: Response
): number | undefined {
  const header = response.headers?.get?.('Retry-After');
  const n =
    typeof fromBody === 'number'
      ? fromBody
      : header && /^\d+$/.test(header.trim())
        ? Number(header.trim())
        : NaN;
  return Number.isFinite(n) && n > 0 ? Math.ceil(n) : undefined;
}

export class ProxyGridApi {
  constructor(
    private readonly getIdToken: () => Promise<string | null>,
    private readonly base: string = DEFAULT_API_BASE,
    private readonly fetchFn: FetchFn = (...args) => fetch(...args),
    private readonly timeoutMs = 15000,
    /** The installation ID, sent only on the requests the contract names (see below). */
    private readonly installationId?: () => string | null
  ) {}

  private async request<T>(
    method: string,
    path: string,
    {body, auth = true}: {body?: unknown; auth?: boolean} = {}
  ): Promise<T> {
    const headers: Record<string, string> = {Accept: 'application/json'};
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (auth) {
      const token = await this.getIdToken();
      if (!token) throw new ProxyGridApiError(401, 'Not signed in.');
      headers.Authorization = `Bearer ${token}`;
    }
    if (method === 'POST' && INSTALLATION_ID_PATHS.has(path)) {
      const id = this.installationId?.();
      if (id) headers[INSTALLATION_ID_HEADER] = id;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    let response: Response;
    try {
      response = await this.fetchFn(`${this.base}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal,
      });
    } catch {
      throw new ProxyGridApiError(
        0,
        'Could not reach ProxyGrid. Check your connection.'
      );
    } finally {
      clearTimeout(timer);
    }
    const text = await response.text();
    let json: unknown = undefined;
    try {
      json = text ? JSON.parse(text) : undefined;
    } catch {
      // Non-JSON body; handled below.
    }
    if (!response.ok) {
      // Two error shapes: {error: "<message>", code} (pools API) and
      // {error: {code, message, action_url?, retry_after?}} (Free plan, client_not_allowed).
      const obj = (json ?? {}) as {
        error?: unknown;
        message?: unknown;
        code?: unknown;
      };
      const nested = (obj.error ?? {}) as {
        message?: unknown;
        code?: unknown;
        action_url?: unknown;
        retry_after?: unknown;
      };
      const msg =
        typeof obj.error === 'string'
          ? obj.error
          : typeof nested.message === 'string'
            ? nested.message
            : typeof obj.message === 'string'
              ? obj.message
              : `Request failed (${response.status}).`;
      const code =
        typeof obj.code === 'string'
          ? obj.code
          : typeof nested.code === 'string'
            ? nested.code
            : undefined;
      const actionUrl =
        typeof nested.action_url === 'string' &&
        isProxyGridPage(nested.action_url)
          ? nested.action_url
          : undefined;
      throw new ProxyGridApiError(
        response.status,
        msg,
        code,
        actionUrl,
        retryAfterSeconds(nested.retry_after, response)
      );
    }
    return json as T;
  }

  status(): Promise<VpnStatus> {
    return this.request('GET', '/vpn/status');
  }

  /** Legacy key for a region (auto in that location; rotates the previous legacy key). */
  createKey(region: string): Promise<VpnKeyAccess> {
    return this.request('POST', '/vpn/keys', {body: {region}});
  }

  /**
   * Returns the user's key for an exit-pool selector, reusing the existing one (no daily-limit
   * cost). rotate (an explicit user action only) revokes it and creates a new one.
   */
  createSelectorKey(
    selector: KeySelector,
    rotate = false
  ): Promise<VpnKeyAccess> {
    return this.request('POST', '/vpn/keys', {
      body: rotate ? {...selector, rotate: true} : {...selector},
    });
  }

  /** Countries, locations and exits; null when the backend does not have it yet (404). */
  async locations(): Promise<LocationsResponse | null> {
    try {
      return await this.request<LocationsResponse>('GET', '/vpn/locations');
    } catch (e) {
      if (e instanceof ProxyGridApiError && e.status === 404) return null;
      throw e;
    }
  }

  keyAccess(keyId: string): Promise<VpnKeyAccess> {
    return this.request('GET', `/vpn/keys/${encodeURIComponent(keyId)}/access`);
  }

  revokeKey(keyId: string): Promise<{key_id: string; status: string}> {
    return this.request('DELETE', `/vpn/keys/${encodeURIComponent(keyId)}`);
  }

  /** Plans, and the regions that have an active VPN node right now. */
  plans(): Promise<{plans: VpnPlan[]; regions?: ActiveRegion[]}> {
    return this.request('GET', '/vpn/plans');
  }

  /**
   * Asks for a one-time handoff code bound to ProxyGrid Browser's PKCE challenge
   * (POST /auth/handoff). Only call this after the user allowed the handoff.
   */
  createHandoff(
    challenge: string
  ): Promise<{code: string; sub: string; expires_in: number}> {
    return this.request('POST', '/auth/handoff', {
      body: {
        target: 'browser',
        code_challenge: challenge,
        code_challenge_method: 'S256',
      },
    });
  }

  publicPricing(): Promise<PublicPricing> {
    return this.request('GET', '/public/pricing', {auth: false});
  }
}

/**
 * Regions to show: the planned regions in display order, plus any region the backend reports
 * that this build does not know yet, labelled as the backend labels it.
 */
export function regionList(
  status: VpnStatus | null | undefined,
  activeRegions?: ReadonlyArray<ActiveRegion> | null
): Array<{region: string; label: string}> {
  // Regions with an active node, as the backend reports them.
  if (activeRegions && activeRegions.length > 0) {
    return activeRegions.map(r => ({
      region: r.region,
      label: r.label || r.region,
    }));
  }
  // Otherwise the regions that have a node (active or down) in the account status.
  if (status?.regions?.length) {
    const out: Array<{region: string; label: string}> = [];
    for (const r of status.regions) {
      if (!out.some(o => o.region === r.region)) {
        out.push({region: r.region, label: r.label || r.region});
      }
    }
    return out;
  }
  // Nothing loaded yet: the planned list, so the picker is not empty before sign-in.
  return PROXYGRID_REGIONS.map(r => ({region: r.region, label: r.label}));
}

export function regionLabel(
  region: string,
  status: VpnStatus | null | undefined,
  activeRegions?: ReadonlyArray<ActiveRegion> | null
): string {
  return (
    regionList(status, activeRegions).find(r => r.region === region)?.label ??
    region
  );
}

/** True for keys served by the ProxyGrid dynamic-key endpoint. */
export function isProxyGridKey(accessKey: string): boolean {
  try {
    const url = new URL(accessKey.trim().replace(/^ssconf:\/\//i, 'https://'));
    return (
      /^ssconf:/i.test(accessKey.trim()) &&
      url.hostname === 'api.proxygrid.net' &&
      url.pathname.startsWith('/vpn/c/')
    );
  } catch {
    return false;
  }
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '—';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  let v = bytes;
  while (v >= 1000 && i < units.length - 1) {
    v /= 1000;
    i++;
  }
  return `${v >= 100 || i === 0 ? Math.round(v) : v.toFixed(1)} ${units[i]}`;
}
