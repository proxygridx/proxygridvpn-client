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

import {ActiveRegion} from './api';
import {exitIdForChoice, routingRegions} from './exits';

describe('routingRegions', () => {
  it('gives each region one implicit exit while the backend lists none', () => {
    const regions = routingRegions(null, [
      {region: 'ap-northeast-1', label: 'Tokyo'},
      {region: 'us-east-1', label: 'Virginia'},
    ]);
    expect(regions.map(r => r.region)).toEqual(['ap-northeast-1', 'us-east-1']);
    for (const r of regions) {
      expect(r.exits).toEqual([]);
      expect(r.selectable).toBeFalse();
    }
  });

  it('shows a single listed exit without a choice', () => {
    const [r] = routingRegions(null, [
      {
        region: 'ap-northeast-1',
        label: 'Tokyo',
        exits: [{id: 'tyo1-a', public_ip: '57.182.95.104', status: 'active'}],
      },
    ]);
    expect(r.exits.length).toEqual(1);
    expect(r.exits[0].ip).toEqual('57.182.95.104');
    expect(r.selectable).toBeFalse();
  });

  it('offers a choice only between healthy, well-formed exits', () => {
    const active: ActiveRegion[] = [
      {
        region: 'ap-northeast-1',
        label: 'Tokyo',
        exits: [
          {id: 'a', public_ip: '203.0.113.1', status: 'active'},
          {id: 'b', ip: '203.0.113.2', healthy: true},
          {id: 'c', public_ip: '203.0.113.3', status: 'down'},
          {id: 'a', public_ip: '203.0.113.9'},
          {id: 'bad id!', public_ip: '203.0.113.4'},
          {id: 'd', public_ip: 'not-an-ip'},
        ],
      },
    ];
    const [r] = routingRegions(null, active);
    expect(r.exits.map(e => e.id)).toEqual(['a', 'b', 'c', 'd']);
    expect(r.exits.find(e => e.id === 'd')?.ip).toBeNull();
    expect(r.exits.find(e => e.id === 'c')?.healthy).toBeFalse();
    expect(r.selectable).toBeTrue();
  });
});

describe('exitIdForChoice', () => {
  const [multi] = routingRegions(null, [
    {
      region: 'ap-northeast-1',
      label: 'Tokyo',
      exits: [
        {id: 'a', public_ip: '203.0.113.1'},
        {id: 'b', public_ip: '203.0.113.2'},
        {id: 'c', public_ip: '203.0.113.3', status: 'down'},
      ],
    },
  ]);
  const [single] = routingRegions(null, [
    {region: 'us-east-1', label: 'Virginia'},
  ]);

  it('lets the server assign an exit for Auto or a single-exit region', () => {
    expect(exitIdForChoice(multi, null)).toBeNull();
    expect(exitIdForChoice(single, 'a')).toBeNull();
  });

  it('returns a chosen healthy exit and refuses one that is gone or down', () => {
    expect(exitIdForChoice(multi, 'b')).toEqual('b');
    expect(() => exitIdForChoice(multi, 'c')).toThrowError(
      /no longer available/
    );
    expect(() => exitIdForChoice(multi, 'zzz')).toThrowError(
      /no longer available/
    );
  });
});
