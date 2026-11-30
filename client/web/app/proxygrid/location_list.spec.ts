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

import {VpnStatus} from './api';
import {CatalogCountry} from './exits';
import {liveLocations, locationChoices} from './location_list';

const KR: CatalogCountry = {
  country: 'KR',
  label: 'South Korea',
  available: true,
  locations: [
    {
      location: 'ap-northeast-2',
      label: 'Seoul',
      available: true,
      exits: [
        {
          id: 'sel1',
          label: 'Seoul 1',
          ipv4: '52.78.251.54',
          available: true,
          load: 'low',
        },
      ],
    },
  ],
};
const JP: CatalogCountry = {
  country: 'JP',
  label: 'Japan',
  available: false,
  locations: [
    {
      location: 'ap-northeast-1',
      label: 'Tokyo',
      available: false,
      exits: [
        {
          id: 'tyo1',
          label: 'Tokyo 1',
          ipv4: '198.51.100.1',
          available: false,
          load: null,
        },
      ],
    },
  ],
};

function status(regions: VpnStatus['regions']): VpnStatus {
  return {
    enabled: true,
    suspended: false,
    plan: {
      id: 'free',
      name: 'Free',
      quota_bytes: 1,
      period_start: '',
      period_end: '',
    },
    used_bytes: 0,
    remaining_bytes: 1,
    over_quota: false,
    regions,
    reactivated: false,
    queued_plan: null,
  };
}

describe('locationChoices', () => {
  it('lists pool locations with their country and availability', () => {
    const c = locationChoices([KR, JP], null, null);
    expect(c).toEqual([
      {
        region: 'ap-northeast-2',
        label: 'Seoul',
        countryLabel: 'South Korea',
        country: 'KR',
        state: 'up',
      },
      {
        region: 'ap-northeast-1',
        label: 'Tokyo',
        countryLabel: 'Japan',
        country: 'JP',
        state: 'down',
      },
    ]);
    expect(liveLocations(c)).toEqual(['ap-northeast-2']);
  });

  it('falls back to the region lists without the pools API', () => {
    const s = status([
      {
        region: 'ap-northeast-2',
        label: 'Seoul',
        node_id: 'sel1',
        node_status: 'down',
        key: null,
      },
      {
        region: 'ap-northeast-2',
        label: 'Seoul',
        node_id: 'sel2',
        node_status: 'active',
        key: null,
      },
      {
        region: 'us-east-1',
        label: 'Virginia',
        node_id: 'iad1',
        node_status: 'down',
        key: null,
      },
    ]);
    const c = locationChoices(null, s, null);
    expect(c.map(x => [x.region, x.state])).toEqual([
      ['ap-northeast-2', 'up'],
      ['us-east-1', 'down'],
    ]);
    expect(c[0].countryLabel).toBeNull();
    // The flag still knows the country of a legacy region.
    expect(c.map(x => x.country)).toEqual(['KR', 'US']);
  });

  it('uses the fallback when the pools API lists nothing', () => {
    expect(locationChoices([], status([]), null).length).toBeGreaterThan(0);
  });
});
