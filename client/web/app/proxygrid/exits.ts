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
 * Exit IPs per region, for Browser Routing. This is the only place that reads the exit list, so
 * the backend contract (GET /vpn/plans exits, POST /vpn/keys {region, exit_id}) can change here
 * without touching the UI.
 *
 * Exits are never invented: while the backend lists none, a region has exactly one exit (its
 * server), shown without a picker, and its IP is the one measured after launch.
 */

import {ActiveRegion, ApiExit, regionList, VpnStatus} from './api';

export interface RegionExit {
  id: string;
  /** Public IPv4 as the backend lists it, or null when not listed. */
  ip: string | null;
  label: string;
  healthy: boolean;
}

export interface RoutingRegion {
  region: string;
  label: string;
  /** The listed exits; empty when the backend lists none (one implicit exit). */
  exits: RegionExit[];
  /** True when there is a real choice: more than one healthy exit. */
  selectable: boolean;
}

const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

function isIPv4(s: string): boolean {
  const m = IPV4.exec(s);
  return !!m && m.slice(1).every(o => Number(o) <= 255);
}

function toExit(e: ApiExit): RegionExit | null {
  if (!e || typeof e.id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(e.id)) {
    return null;
  }
  const raw = e.public_ip ?? e.ip;
  const ip = typeof raw === 'string' && isIPv4(raw) ? raw : null;
  const healthy =
    typeof e.healthy === 'boolean'
      ? e.healthy
      : e.status === undefined ||
        ['active', 'healthy', 'up', 'ok'].includes(e.status);
  return {id: e.id, ip, label: e.label || ip || e.id, healthy};
}

/** The regions Browser Routing can use, with their exits. */
export function routingRegions(
  status: VpnStatus | null | undefined,
  activeRegions: ReadonlyArray<ActiveRegion> | null | undefined
): RoutingRegion[] {
  const exitsByRegion = new Map<string, RegionExit[]>();
  for (const r of activeRegions ?? []) {
    const exits = (r.exits ?? [])
      .map(toExit)
      .filter((e): e is RegionExit => e !== null);
    // Duplicate ids would make a choice ambiguous: keep the first.
    const seen = new Set<string>();
    exitsByRegion.set(
      r.region,
      exits.filter(e => (seen.has(e.id) ? false : (seen.add(e.id), true)))
    );
  }
  return regionList(status, activeRegions).map(({region, label}) => {
    const exits = exitsByRegion.get(region) ?? [];
    return {
      region,
      label,
      exits,
      selectable: exits.filter(e => e.healthy).length > 1,
    };
  });
}

/**
 * The exit id to request for a choice: null for "Auto" or when the region has one exit (the
 * server assigns it); otherwise the chosen exit, if it is still listed and healthy.
 */
export function exitIdForChoice(
  region: RoutingRegion | undefined,
  choice: string | null
): string | null {
  if (!region || !choice || !region.selectable) return null;
  const exit = region.exits.find(e => e.id === choice && e.healthy);
  if (!exit)
    throw new Error('That exit is no longer available. Pick another one.');
  return exit.id;
}
