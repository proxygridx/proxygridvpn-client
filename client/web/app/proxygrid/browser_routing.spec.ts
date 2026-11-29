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

import type {RoutingKey} from './account';
import {LocationsResponse, ProxyGridApiError, VpnStatus} from './api';
import {
  BrowserRoutingController,
  PROXYGRID_BROWSER_ID,
  RoutingAccount,
} from './browser_routing';
import {ResolvedSelection} from './exits';
import {BrowserRoutingBackend, RoutingSession} from '../platform';

const SEOUL: LocationsResponse = {
  countries: [
    {
      country: 'KR',
      label: 'South Korea',
      locations: [
        {
          location: 'ap-northeast-2',
          label: 'Seoul',
          exits: [
            {
              exit_id: 'sel1',
              label: 'Seoul 1',
              ipv4: '198.51.100.1',
              status: 'available',
            },
            {
              exit_id: 'sel2',
              label: 'Seoul 2',
              ipv4: '198.51.100.2',
              status: 'available',
            },
            {
              exit_id: 'sel3',
              label: 'Seoul 3',
              ipv4: '198.51.100.3',
              status: 'available',
            },
          ],
        },
      ],
    },
  ],
};

function session(overrides: Partial<RoutingSession> = {}): RoutingSession {
  return {
    id: 's1',
    browserId: 'chrome',
    browserName: 'Google Chrome',
    region: 'ap-northeast-2',
    regionLabel: 'Seoul',
    exitId: null,
    exitLabel: null,
    expectedExitIp: null,
    mode: 'auto',
    status: 'connected',
    exitIp: '198.51.100.1',
    bytesUp: 0,
    bytesDown: 0,
    startedAt: 0,
    ...overrides,
  };
}

function setup(locations: LocationsResponse | null, key?: Partial<RoutingKey>) {
  const backend = jasmine.createSpyObj<BrowserRoutingBackend>('backend', [
    'browsers',
    'launch',
    'list',
    'checkExit',
    'stop',
  ]);
  backend.browsers.and.resolveTo([
    {id: 'chrome', name: 'Google Chrome', kind: 'chromium'},
    {id: 'firefox', name: 'Firefox', kind: 'firefox'},
  ]);
  backend.launch.and.callFake(async req => session({exitId: req.exitId}));
  backend.stop.and.resolveTo();
  const selections: Array<[ResolvedSelection, boolean | undefined]> = [];
  let keyError: Error | null = null;
  const account: RoutingAccount = {
    current: {
      status: null as VpnStatus | null,
      activeRegions: [{region: 'ap-northeast-2', label: 'Seoul'}],
    },
    async routingLocations() {
      return locations;
    },
    async routingKey(selection, rotate) {
      selections.push([selection, rotate]);
      if (keyError) throw keyError;
      const pinned =
        selection.kind === 'selector' && 'exit_id' in selection.selector;
      const id = pinned
        ? (selection.selector as {exit_id: string}).exit_id
        : 'sel1';
      return {
        accessKey: 'ssconf://api.proxygrid.net/vpn/c/token',
        mode: pinned ? 'pinned' : 'auto',
        exit: {
          exitId: id,
          label: id,
          ipv4: `198.51.100.${id.slice(-1)}`,
          draining: false,
        },
        migratedFrom: null,
        ...key,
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
    selections,
    opened,
    failKey: (e: Error) => (keyError = e),
  };
}

describe('BrowserRoutingController', () => {
  it('lists ProxyGrid Browser first, then the detected browsers', async () => {
    const {controller} = setup(null);
    expect((await controller.browsers()).map(b => b.id)).toEqual([
      PROXYGRID_BROWSER_ID,
      'chrome',
      'firefox',
    ]);
  });

  it('runs three browsers on three exits of one country, each with its server-reported IP', async () => {
    const {controller, backend, selections} = setup(SEOUL);
    await controller.launch('chrome', {
      country: 'KR',
      location: 'ap-northeast-2',
      exitId: 'sel1',
    });
    await controller.launch('firefox', {
      country: 'KR',
      location: 'ap-northeast-2',
      exitId: 'sel2',
    });
    await controller.launch('edge', {
      country: 'KR',
      location: 'ap-northeast-2',
      exitId: 'sel3',
    });
    expect(
      selections.map(([s]) => (s.kind === 'selector' ? s.selector : null))
    ).toEqual([{exit_id: 'sel1'}, {exit_id: 'sel2'}, {exit_id: 'sel3'}]);
    expect(selections.every(([, rotate]) => !rotate)).toBeTrue();
    const reqs = backend.launch.calls.allArgs().map(([r]) => r);
    expect(
      reqs.map(r => [r.browserId, r.exitId, r.expectedExitIp, r.mode])
    ).toEqual([
      ['chrome', 'sel1', '198.51.100.1', 'pinned'],
      ['firefox', 'sel2', '198.51.100.2', 'pinned'],
      ['edge', 'sel3', '198.51.100.3', 'pinned'],
    ]);
  });

  it('falls back to the legacy region key while /vpn/locations is missing', async () => {
    const {controller, selections} = setup(null);
    await controller.launch('chrome', {
      country: 'KR',
      location: null,
      exitId: null,
    });
    expect(selections[0][0]).toEqual(
      jasmine.objectContaining({
        kind: 'legacy-region',
        region: 'ap-northeast-2',
      })
    );
  });

  it('shows the exact server message and launches nothing when a pinned exit is unavailable', async () => {
    const {controller, backend, failKey} = setup(SEOUL);
    failKey(
      new ProxyGridApiError(
        409,
        'This exit is unavailable right now. Choose another exit or Auto.',
        'exit_unavailable'
      )
    );
    await expectAsync(
      controller.launch('chrome', {
        country: 'KR',
        location: 'ap-northeast-2',
        exitId: 'sel2',
      })
    ).toBeRejectedWithError(
      'This exit is unavailable right now. Choose another exit or Auto.'
    );
    expect(backend.launch).not.toHaveBeenCalled();
  });

  it('tells the user when an auto key moved to another exit', async () => {
    const {controller} = setup(SEOUL, {migratedFrom: 'sel2'});
    const r = await controller.launch('chrome', {
      country: 'KR',
      location: null,
      exitId: null,
    });
    expect(r.kind === 'session' && r.notice).toEqual(
      'Exit changed because Seoul 2 became unavailable.'
    );
  });

  it('switches a session only on request: stop, then relaunch the same browser', async () => {
    const {controller, backend} = setup(SEOUL);
    backend.list.and.resolveTo([session({id: 's9', browserId: 'firefox'})]);
    await controller.switchSession('s9', {
      country: 'KR',
      location: 'ap-northeast-2',
      exitId: 'sel3',
    });
    expect(backend.stop).toHaveBeenCalledOnceWith('s9');
    expect(backend.launch.calls.mostRecent().args[0]).toEqual(
      jasmine.objectContaining({browserId: 'firefox', exitId: 'sel3'})
    );
  });

  it('hands ProxyGrid Browser a launch link with region, location and exit, and no key', async () => {
    const {controller, backend, selections, opened} = setup(SEOUL);
    const r = await controller.launch(PROXYGRID_BROWSER_ID, {
      country: 'KR',
      location: 'ap-northeast-2',
      exitId: 'sel3',
    });
    expect(r.kind).toEqual('handed-off');
    expect(opened).toEqual([
      'proxygrid-browser://launch?v=1&region=ap-northeast-2&location=ap-northeast-2&exit=sel3',
    ]);
    expect(selections).toEqual([]);
    expect(backend.launch).not.toHaveBeenCalled();
  });
});
