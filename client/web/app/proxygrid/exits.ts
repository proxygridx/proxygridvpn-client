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
 * The Browser Routing catalog: countries → locations → exits, with "Auto" at each level (exit
 * pools API v1, GET /vpn/locations). This is the only code that reads the exit list, so the
 * picker always follows the server's list and never its count: today each location has one exit.
 *
 * Until /vpn/locations is deployed (it returns 404), the catalog is built from the active
 * regions of GET /vpn/plans: one location and one exit per region, using the legacy region key.
 * Exits are never invented.
 */

import {
  ActiveRegion,
  LocationsResponse,
  regionList,
  VpnStatus,
} from './api';

export interface CatalogExit {
  /** The backend exit id (node id), or null for the implicit exit of the fallback catalog. */
  id: string | null;
  label: string;
  /** Public IPv4 as the backend lists it, or null when not listed. */
  ipv4: string | null;
  available: boolean;
  load: string | null;
}

export interface CatalogLocation {
  /** The backend location (AWS region id, the same value as the legacy `region`). */
  location: string;
  label: string;
  available: boolean;
  exits: CatalogExit[];
}

export interface CatalogCountry {
  country: string;
  label: string;
  available: boolean;
  locations: CatalogLocation[];
}

export interface RoutingCatalog {
  /** 'pools' when read from /vpn/locations; 'regions' for the /vpn/plans fallback. */
  source: 'pools' | 'regions';
  countries: CatalogCountry[];
}

const ID = /^[A-Za-z0-9_-]{1,64}$/;
const LOCATION = /^[a-z0-9-]{2,32}$/;
const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

export function isIPv4(s: unknown): s is string {
  if (typeof s !== 'string') return false;
  const m = IPV4.exec(s);
  return !!m && m.slice(1).every(o => Number(o) <= 255);
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v ? v : undefined;
}

/** Parses GET /vpn/locations, dropping malformed or duplicate entries. */
export function catalogFromLocations(resp: LocationsResponse): RoutingCatalog {
  const countries: CatalogCountry[] = [];
  const seenExits = new Set<string>();
  for (const c of Array.isArray(resp?.countries) ? resp.countries : []) {
    const code = str(c?.country);
    if (!code || !/^[A-Z]{2}$/.test(code)) continue;
    if (countries.some(x => x.country === code)) continue;
    const locations: CatalogLocation[] = [];
    for (const l of Array.isArray(c.locations) ? c.locations : []) {
      const loc = str(l?.location);
      if (
        !loc ||
        !LOCATION.test(loc) ||
        locations.some(x => x.location === loc)
      ) {
        continue;
      }
      const exits: CatalogExit[] = [];
      for (const e of Array.isArray(l.exits) ? l.exits : []) {
        const id = str(e?.exit_id);
        if (!id || !ID.test(id) || seenExits.has(id)) continue;
        seenExits.add(id);
        const ipv4 = isIPv4(e.ipv4) ? e.ipv4 : null;
        exits.push({
          id,
          label: str(e.label) ?? ipv4 ?? id,
          ipv4,
          available: e.status === 'available',
          load: str(e.load ?? undefined) ?? null,
        });
      }
      if (!exits.length) continue;
      locations.push({
        location: loc,
        label: str(l.label) ?? loc,
        available: exits.some(e => e.available),
        exits,
      });
    }
    if (!locations.length) continue;
    countries.push({
      country: code,
      label: str(c.label) ?? code,
      available: locations.some(l => l.available),
      locations,
    });
  }
  return {source: 'pools', countries};
}

/** Country of a legacy region, for the fallback catalog. */
const REGION_COUNTRY: Record<string, [string, string]> = {
  'ap-northeast-1': ['JP', 'Japan'],
  'ap-northeast-2': ['KR', 'South Korea'],
  'ap-northeast-3': ['JP', 'Japan'],
  'ap-southeast-1': ['SG', 'Singapore'],
  'eu-central-1': ['DE', 'Germany'],
};

function regionCountry(region: string, label: string): [string, string] {
  if (REGION_COUNTRY[region]) return REGION_COUNTRY[region];
  if (region.startsWith('us-')) return ['US', 'United States'];
  return [region.toUpperCase().slice(0, 2), label];
}

/** The fallback catalog: one location and one implicit exit per active region. */
export function catalogFromRegions(
  status: VpnStatus | null | undefined,
  activeRegions: ReadonlyArray<ActiveRegion> | null | undefined
): RoutingCatalog {
  const countries: CatalogCountry[] = [];
  for (const {region, label} of regionList(status, activeRegions)) {
    const node = status?.regions?.find(r => r.region === region);
    const available = activeRegions?.length
      ? true
      : node
        ? node.node_status === 'active'
        : false;
    const [code, countryLabel] = regionCountry(region, label);
    let country = countries.find(c => c.country === code);
    if (!country) {
      country = {
        country: code,
        label: countryLabel,
        available: false,
        locations: [],
      };
      countries.push(country);
    }
    country.locations.push({
      location: region,
      label,
      available,
      exits: [{id: null, label, ipv4: null, available, load: null}],
    });
    country.available ||= available;
  }
  return {source: 'regions', countries};
}

/** One exit of the selected country, with its location. */
export interface CountryExit extends CatalogExit {
  /** Stable key for assignment: the exit id, or "region:<location>" in the fallback catalog. */
  key: string;
  country: string;
  location: string;
  locationLabel: string;
}

export function exitKeyOf(exitId: string | null, location: string): string {
  return exitId ?? `region:${location}`;
}

/** Every listed exit of a country, in server order. */
export function countryExits(
  catalog: RoutingCatalog,
  country: string
): CountryExit[] {
  const c = catalog.countries.find(x => x.country === country);
  if (!c) return [];
  return c.locations.flatMap(l =>
    l.exits.map(e => ({
      ...e,
      key: exitKeyOf(e.id, l.location),
      country: c.country,
      location: l.location,
      locationLabel: l.label,
    }))
  );
}

/**
 * Auto distribution inside one country: the healthy exit with the fewest current local
 * assignments, in server order on ties. So browsers get distinct exits while enough exist, then
 * share fairly (01, 02, 03, 01, 02...). Returns null when the country has no healthy exit.
 */
export function pickExit(
  exits: ReadonlyArray<CountryExit>,
  assigned: ReadonlyMap<string, number>,
  exclude: ReadonlySet<string> = new Set()
): CountryExit | null {
  let best: CountryExit | null = null;
  let bestCount = Infinity;
  for (const e of exits) {
    if (!e.available || exclude.has(e.key)) continue;
    const n = assigned.get(e.key) ?? 0;
    if (n < bestCount) {
      best = e;
      bestCount = n;
    }
  }
  return best;
}
