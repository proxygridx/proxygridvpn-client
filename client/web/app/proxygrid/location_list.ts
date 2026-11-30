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
 * The ProxyGrid tab's location list. With the exit pools API (GET /vpn/locations) it shows each
 * location with its country and live availability; without it, the previous region lists. The
 * system VPN connects with the location's region key either way (server-side failover kept).
 */

import {ActiveRegion, regionList, VpnStatus} from './api';
import {CatalogCountry, regionCountry} from './exits';

export type LocationState = 'up' | 'down' | 'soon';

export interface LocationChoice {
  /** The location id, used as the region of the region key. */
  region: string;
  label: string;
  countryLabel: string | null;
  /** ISO 3166-1 alpha-2 country code, for the flag. */
  country: string | null;
  state: LocationState;
}

export function locationChoices(
  locations: CatalogCountry[] | null | undefined,
  status: VpnStatus | null | undefined,
  activeRegions: ActiveRegion[] | null | undefined
): LocationChoice[] {
  if (locations && locations.length > 0) {
    const out: LocationChoice[] = [];
    for (const c of locations) {
      for (const l of c.locations) {
        if (out.some(o => o.region === l.location)) continue;
        out.push({
          region: l.location,
          label: l.label || l.location,
          countryLabel: c.label || c.country,
          country: c.country || null,
          state: l.available ? 'up' : l.exits.length ? 'down' : 'soon',
        });
      }
    }
    if (out.length) return out;
  }
  const byRegion = new Map((status?.regions ?? []).map(r => [r.region, r]));
  // /vpn/plans lists only regions with an active node; otherwise use the status rows.
  const active = new Set((activeRegions ?? []).map(r => r.region));
  return regionList(status, activeRegions).map(
    ({region, label}): LocationChoice => {
      const rows = (status?.regions ?? []).filter(r => r.region === region);
      const up =
        active.has(region) || rows.some(r => r.node_status === 'active');
      return {
        region,
        label,
        countryLabel: null,
        country: regionCountry(region, label)[0],
        state: up ? 'up' : byRegion.has(region) ? 'down' : 'soon',
      };
    }
  );
}

/** Locations the user can connect to now, in display order. */
export function liveLocations(choices: LocationChoice[]): string[] {
  return choices.filter(c => c.state === 'up').map(c => c.region);
}
