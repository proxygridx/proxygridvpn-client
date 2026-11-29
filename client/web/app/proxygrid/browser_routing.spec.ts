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

import type {RouteKeyRequest, RoutingKey} from './account';
import {LocationsResponse, ProxyGridApiError, VpnStatus} from './api';
import {
  BrowserRoutingController,
  PROXYGRID_BROWSER_ID,
  RoutingAccount,
} from './browser_routing';
import {BrowserRoutingBackend, RoutingSession} from './routing_types';

const IP: Record<string, string> = {
  sel1: '198.51.100.1',
  sel2: '198.51.100.2',
  sel3: '198.51.100.3',
  sel4: '198.51.100.4',
  tyo1: '203.0.113.1',
};

/** A mock GET /vpn/locations: Korea (sel1-sel4, one optionally down) and Japan (tyo1). */
function locations(
  down: string[] = [],
  krExits = ['sel1', 'sel2', 'sel3', 'sel4']
): LocationsResponse {
  const exit = (id: string) => ({
    exit_id: id,
    label: id.toUpperCase(),
    ipv4: IP[id],
    status: down.includes(id) ? 'unavailable' : 'available',
  });
  return {
    countries: [
      {
        country: 'KR',
        label: 'South Korea',
        locations: [
          {
            location: 'ap-northeast-2',
            label: 'Seoul',
            exits: krExits.map(exit),
          },
        ],
      },
      {
        country: 'JP',
        label: 'Japan',
        locations: [
          {location: 'ap-northeast-1', label: 'Tokyo', exits: [exit('tyo1')]},
        ],
      },
    ],
  };
}

function setup(
  opts: {
    locations?: LocationsResponse | null;
    keyFor?: (r: RouteKeyRequest) => Partial<RoutingKey>;
  } = {}
) {
  let sessions: RoutingSession[] = [];
  let n = 0;
  const backend: jasmine.SpyObj<BrowserRoutingBackend> = jasmine.createSpyObj(
    'backend',
    ['browsers', 'launch', 'list', 'checkExit', 'stop']
  );
  backend.browsers.and.resolveTo([
    {id: 'chrome', name: 'Google Chrome', kind: 'chromium'},
    {id: 'coccoc', name: 'Cốc Cốc', kind: 'chromium'},
    {id: 'firefox', name: 'Firefox', kind: 'firefox'},
    {id: 'edge', name: 'Microsoft Edge', kind: 'chromium'},
  ]);
  backend.launch.and.callFake(async req => {
    const s: RoutingSession = {
      id: `s${++n}`,
      browserId: req.browserId,
      browserName: req.browserId,
      region: req.region,
      regionLabel: req.regionLabel,
      exitId: req.exitId,
      exitLabel: req.exitLabel,
      expectedExitIp: req.expectedExitIp,
      mode: req.mode,
      status: 'connected',
      verified: true,
      error: null,
      exitIp: req.expectedExitIp,
      bytesUp: 0,
      bytesDown: 0,
      startedAt: 0,
    };
    sessions.push(s);
    return s;
  });
  backend.list.and.callFake(async () => sessions.map(s => ({...s})));
  backend.stop.and.callFake(async id => {
    sessions = sessions.filter(s => s.id !== id);
  });
  const requests: RouteKeyRequest[] = [];
  const account: RoutingAccount = {
    current: {
      status: null as VpnStatus | null,
      activeRegions: [{region: 'ap-northeast-2', label: 'Seoul'}],
    },
    async routingLocations() {
      return opts.locations === undefined ? locations() : opts.locations;
    },
    async routingKey(r) {
      requests.push(r);
      const id = r.kind === 'pinned' ? r.exitId : 'sel1';
      return {
        accessKey: `ssconf://api.proxygrid.net/vpn/c/${id}`,
        mode: r.kind === 'pinned' ? 'pinned' : 'legacy',
        exit: {
          exitId: id,
          label: id.toUpperCase(),
          ipv4: IP[id],
          country: id.startsWith('tyo') ? 'JP' : 'KR',
          location: r.location,
          draining: false,
        },
        migratedFrom: null,
        ...opts.keyFor?.(r),
      };
    },
  };
  const opened: string[] = [];
  const controller = new BrowserRoutingController(
    backend,
    account,
    async url => {
      opened.push(url);
      return true;
    }
  );
  return {
    backend,
    controller,
    requests,
    opened,
    sessions: () => sessions,
    fail: (id: string) => {
      const s = sessions.find(x => x.id === id)!;
      s.status = 'failed';
      s.verified = false;
    },
  };
}

describe('BrowserRoutingController (country lock)', () => {
  it('A: four browsers in Korea get four distinct Korean exits with pinned keys', async () => {
    const {controller, requests, backend} = setup();
    await controller.setCountry('KR');
    const r = await controller.autoAssign([
      'chrome',
      'coccoc',
      'firefox',
      'edge',
    ]);
    expect(r.errors).toEqual([]);
    expect(
      requests.map(x => (x.kind === 'pinned' ? x.exitId : x.kind))
    ).toEqual(['sel1', 'sel2', 'sel3', 'sel4']);
    const launched = backend.launch.calls
      .allArgs()
      .map(([q]) => [q.browserId, q.expectedExitIp, q.mode]);
    expect(launched).toEqual([
      ['chrome', '198.51.100.1', 'pinned'],
      ['coccoc', '198.51.100.2', 'pinned'],
      ['firefox', '198.51.100.3', 'pinned'],
      ['edge', '198.51.100.4', 'pinned'],
    ]);
  });

  it('B: with two Korean exits, four browsers share them fairly and stay in Korea', async () => {
    const {controller, requests} = setup({
      locations: locations([], ['sel1', 'sel2']),
    });
    await controller.setCountry('KR');
    await controller.autoAssign(['chrome', 'coccoc', 'firefox', 'edge']);
    expect(requests.map(x => (x.kind === 'pinned' ? x.exitId : ''))).toEqual([
      'sel1',
      'sel2',
      'sel1',
      'sel2',
    ]);
  });

  it('C: changing the country stops every route and reassigns them in the new country', async () => {
    const {controller, sessions, backend} = setup();
    await controller.setCountry('JP');
    await controller.autoAssign(['chrome', 'firefox']);
    expect(sessions().every(s => s.exitId === 'tyo1')).toBeTrue();
    const r = await controller.setCountry('KR');
    expect(r.stopped).toEqual(2);
    expect(backend.stop).toHaveBeenCalledTimes(2);
    expect(sessions().map(s => s.exitId)).toEqual(['sel1', 'sel2']);
    expect(sessions().some(s => s.region === 'ap-northeast-1')).toBeFalse();
  });

  it('D: with failover off, a failed route stays blocked; with it on, it moves within the country only', async () => {
    const {controller, sessions, fail} = setup({
      locations: locations(['sel3', 'sel4']),
    });
    await controller.setCountry('KR');
    await controller.autoAssign(['chrome', 'firefox']);
    const chrome = sessions().find(s => s.browserId === 'chrome')!;
    fail(chrome.id);
    expect(await controller.handleFailures(sessions())).toEqual([]);
    expect(sessions().find(s => s.id === chrome.id)?.status).toEqual('failed');

    controller.failover = true;
    const notices = await controller.handleFailures(sessions());
    expect(notices.length).toEqual(1);
    const moved = sessions().find(s => s.browserId === 'chrome')!;
    expect(moved.exitId).toEqual('sel2');
    expect(moved.region).toEqual('ap-northeast-2');
  });

  it('blocks when the country has no healthy exit, never using another country', async () => {
    const {controller, backend} = setup({
      locations: locations(['sel1', 'sel2', 'sel3', 'sel4']),
    });
    await controller.setCountry('KR');
    await expectAsync(controller.launch('chrome', null)).toBeRejectedWithError(
      /No healthy exit.*never uses another country/
    );
    expect(backend.launch).not.toHaveBeenCalled();
  });

  it('refuses a manual exit from another country', async () => {
    const {controller} = setup();
    await controller.setCountry('KR');
    await expectAsync(
      controller.launch('chrome', 'tyo1')
    ).toBeRejectedWithError(/not in South Korea/);
  });

  it('fails exit verification when the key is bound elsewhere, in another country, or to another IP', async () => {
    for (const bad of [
      {
        exit: {
          exitId: 'sel9',
          label: 'SEL9',
          ipv4: IP.sel1,
          country: 'KR',
          location: 'ap-northeast-2',
          draining: false,
        },
      },
      {
        exit: {
          exitId: 'sel1',
          label: 'SEL1',
          ipv4: IP.sel1,
          country: 'JP',
          location: 'ap-northeast-1',
          draining: false,
        },
      },
      {
        exit: {
          exitId: 'sel1',
          label: 'SEL1',
          ipv4: '192.0.2.99',
          country: 'KR',
          location: 'ap-northeast-2',
          draining: false,
        },
      },
      {mode: 'auto' as const},
    ]) {
      const {controller, backend} = setup({keyFor: () => bad});
      await controller.setCountry('KR');
      await expectAsync(
        controller.launch('chrome', 'sel1')
      ).toBeRejectedWithError(/Exit verification failed/);
      expect(backend.launch).not.toHaveBeenCalled();
    }
  });

  it('shows the exact server message when a pinned exit is unavailable', async () => {
    const {controller} = setup({
      keyFor: () => {
        throw new ProxyGridApiError(
          409,
          'This exit is unavailable right now. Choose another exit or Auto.',
          'exit_unavailable'
        );
      },
    });
    await controller.setCountry('KR');
    await expectAsync(
      controller.launch('chrome', 'sel1')
    ).toBeRejectedWithError(
      'This exit is unavailable right now. Choose another exit or Auto.'
    );
  });

  it('uses the legacy region key while /vpn/locations is missing', async () => {
    const {controller, requests} = setup({locations: null});
    await controller.setCountry('KR');
    await controller.launch('chrome', null);
    expect(requests).toEqual([
      {kind: 'legacy-region', location: 'ap-northeast-2'},
    ]);
  });

  it('hands ProxyGrid Browser its exit and counts it in the balance', async () => {
    const {controller, opened, requests} = setup();
    await controller.setCountry('KR');
    const r = await controller.launch(PROXYGRID_BROWSER_ID, null);
    expect(r.kind).toEqual('handed-off');
    expect(opened).toEqual([
      'proxygrid-browser://launch?v=1&region=ap-northeast-2&exit=sel1',
    ]);
    await controller.launch('chrome', null);
    expect(requests.map(x => (x.kind === 'pinned' ? x.exitId : ''))).toEqual([
      'sel2',
    ]);
  });
});
