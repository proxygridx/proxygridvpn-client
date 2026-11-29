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

import {LocationsResponse} from './api';
import {
  catalogFromLocations,
  catalogFromRegions,
  countryExits,
  pickExit,
} from './exits';

/** Pools API v1 data: Seoul with three exits (one down), and the US with three locations. */
const POOLS: LocationsResponse = {
  countries: [
    {
      country: 'KR',
      label: 'South Korea',
      status: 'available',
      locations: [
        {
          location: 'ap-northeast-2',
          label: 'Seoul',
          status: 'available',
          exits: [
            {
              exit_id: 'sel1',
              label: 'Seoul 1',
              ipv4: '52.78.251.54',
              status: 'available',
              load: 'low',
            },
            {
              exit_id: 'sel2',
              label: 'Seoul 2',
              ipv4: '203.0.113.7',
              status: 'unavailable',
              load: null,
            },
            {
              exit_id: 'sel3',
              label: 'Seoul 3',
              ipv4: '198.51.100.4',
              status: 'available',
              load: 'high',
            },
          ],
        },
      ],
    },
    {
      country: 'US',
      label: 'United States',
      status: 'available',
      locations: [
        {
          location: 'us-east-1',
          label: 'Virginia',
          status: 'available',
          exits: [
            {
              exit_id: 'iad1',
              label: 'Virginia 1',
              ipv4: '34.192.53.83',
              status: 'available',
            },
          ],
        },
        {
          location: 'us-east-2',
          label: 'Ohio',
          status: 'unavailable',
          exits: [
            {
              exit_id: 'cmh1',
              label: 'Ohio 1',
              ipv4: '198.51.100.9',
              status: 'unavailable',
            },
          ],
        },
        {
          location: 'us-west-2',
          label: 'Oregon',
          status: 'available',
          exits: [
            {
              exit_id: 'pdx1',
              label: 'Oregon 1',
              ipv4: '198.51.100.10',
              status: 'available',
            },
          ],
        },
      ],
    },
  ],
};

describe('catalogFromLocations', () => {
  it('keeps countries, locations and exits in server order', () => {
    const c = catalogFromLocations(POOLS);
    expect(c.source).toEqual('pools');
    expect(c.countries.map(x => x.country)).toEqual(['KR', 'US']);
    const seoul = c.countries[0].locations[0];
    expect(seoul.exits.map(e => e.id)).toEqual(['sel1', 'sel2', 'sel3']);
    expect(seoul.exits[1].available).toBeFalse();
    expect(c.countries[1].locations.map(l => l.location)).toEqual([
      'us-east-1',
      'us-east-2',
      'us-west-2',
    ]);
    expect(c.countries[1].locations[1].available).toBeFalse();
  });

  it('drops malformed and duplicate entries, and empty locations', () => {
    const c = catalogFromLocations({
      countries: [
        {
          country: 'KR',
          locations: [
            {
              location: 'ap-northeast-2',
              exits: [
                {exit_id: 'sel1', ipv4: '52.78.251.54', status: 'available'},
                {exit_id: 'sel1', ipv4: '1.2.3.4', status: 'available'},
                {exit_id: 'bad id', status: 'available'},
                {exit_id: 'sel9', ipv4: '999.1.1.1', status: 'available'},
              ],
            },
            {location: 'BAD', exits: [{exit_id: 'x1', status: 'available'}]},
            {location: 'ap-northeast-3', exits: []},
          ],
        },
        {country: 'korea', locations: []},
      ],
    } as LocationsResponse);
    expect(c.countries.length).toEqual(1);
    expect(c.countries[0].locations.length).toEqual(1);
    expect(c.countries[0].locations[0].exits.map(e => [e.id, e.ipv4])).toEqual([
      ['sel1', '52.78.251.54'],
      ['sel9', null],
    ]);
  });
});

describe('catalogFromRegions (fallback before /vpn/locations exists)', () => {
  it('gives each active region one location with one implicit exit', () => {
    const c = catalogFromRegions(null, [
      {region: 'ap-northeast-1', label: 'Tokyo'},
      {region: 'ap-northeast-2', label: 'Seoul'},
      {region: 'us-east-1', label: 'Virginia'},
    ]);
    expect(c.source).toEqual('regions');
    expect(c.countries.map(x => x.country)).toEqual(['JP', 'KR', 'US']);
    for (const country of c.countries) {
      expect(country.locations.length).toEqual(1);
      expect(country.locations[0].exits.length).toEqual(1);
      expect(country.locations[0].exits[0].id).toBeNull();
    }
  });
});

describe('country lock helpers', () => {
  const pools = catalogFromLocations(POOLS);

  it("lists only the selected country's exits, across its locations", () => {
    expect(countryExits(pools, 'KR').map(e => e.key)).toEqual([
      'sel1',
      'sel2',
      'sel3',
    ]);
    expect(countryExits(pools, 'US').map(e => [e.key, e.location])).toEqual([
      ['iad1', 'us-east-1'],
      ['cmh1', 'us-east-2'],
      ['pdx1', 'us-west-2'],
    ]);
    expect(countryExits(pools, 'JP')).toEqual([]);
  });

  it('assigns distinct healthy exits first, then shares fairly, never an unhealthy one', () => {
    const exits = countryExits(pools, 'KR'); // sel2 is unavailable
    const counts = new Map<string, number>();
    const picked: string[] = [];
    for (let i = 0; i < 5; i++) {
      const e = pickExit(exits, counts)!;
      picked.push(e.key);
      counts.set(e.key, (counts.get(e.key) ?? 0) + 1);
    }
    expect(picked).toEqual(['sel1', 'sel3', 'sel1', 'sel3', 'sel1']);
  });

  it('returns null when no healthy exit is left (no other country, no direct)', () => {
    const exits = countryExits(pools, 'KR');
    expect(pickExit(exits, new Map(), new Set(['sel1', 'sel3']))).toBeNull();
  });

  it('keys the implicit exits of the fallback catalog by region', () => {
    const fallback = catalogFromRegions(null, [
      {region: 'ap-northeast-2', label: 'Seoul'},
    ]);
    expect(countryExits(fallback, 'KR').map(e => e.key)).toEqual([
      'region:ap-northeast-2',
    ]);
  });
});
