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
  KeySelector,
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

/** What the user picked. null at a level means "Auto". */
export interface RoutingChoice {
  country: string;
  location: string | null;
  exitId: string | null;
}

/** How to get the session's key. */
export type ResolvedSelection =
  | {kind: 'selector'; selector: KeySelector; location: string; label: string}
  | {kind: 'legacy-region'; region: string; location: string; label: string};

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

export class ChoiceError extends Error {}

/**
 * Turns a choice into the key request. A specific exit is pinned; Auto in a location or country
 * asks the server to pick. A choice that is no longer listed or available fails (closed); it is
 * never replaced by another exit.
 */
export function resolveChoice(
  catalog: RoutingCatalog,
  choice: RoutingChoice
): ResolvedSelection {
  const country = catalog.countries.find(c => c.country === choice.country);
  if (!country) throw new ChoiceError('That country is not available.');
  const location = choice.location
    ? country.locations.find(l => l.location === choice.location)
    : undefined;
  if (choice.location && !location) {
    throw new ChoiceError(
      'That location is no longer available. Choose another one.'
    );
  }
  if (catalog.source === 'regions') {
    // One implicit exit per region: the legacy region key.
    const l =
      location ??
      country.locations.find(x => x.available) ??
      country.locations[0];
    if (!l.available)
      throw new ChoiceError(`${l.label} is unavailable right now.`);
    return {
      kind: 'legacy-region',
      region: l.location,
      location: l.location,
      label: l.label,
    };
  }
  if (choice.exitId) {
    const exit = (location ? [location] : country.locations)
      .flatMap(l => l.exits.map(e => ({e, l})))
      .find(x => x.e.id === choice.exitId);
    if (!exit)
      throw new ChoiceError(
        'That exit is no longer available. Choose another exit or Auto.'
      );
    if (!exit.e.available) {
      throw new ChoiceError(
        'This exit is unavailable right now. Choose another exit or Auto.'
      );
    }
    return {
      kind: 'selector',
      selector: {exit_id: exit.e.id as string},
      location: exit.l.location,
      label: `${exit.l.label} · ${exit.e.label}`,
    };
  }
  if (location) {
    if (!location.available) {
      throw new ChoiceError(`${location.label} is unavailable right now.`);
    }
    return {
      kind: 'selector',
      selector: {location: location.location},
      location: location.location,
      label: `${location.label} · Auto`,
    };
  }
  if (!country.available)
    throw new ChoiceError(`${country.label} is unavailable right now.`);
  // A country with a single location: Auto in that location (same result, simpler key).
  if (country.locations.length === 1) {
    const l = country.locations[0];
    return {
      kind: 'selector',
      selector: {location: l.location},
      location: l.location,
      label: `${l.label} · Auto`,
    };
  }
  const first =
    country.locations.find(l => l.available) ?? country.locations[0];
  return {
    kind: 'selector',
    selector: {country: country.country},
    location: first.location,
    label: `${country.label} · Auto`,
  };
}
