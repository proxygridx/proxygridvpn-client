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

import {ActiveRegion, VpnStatus} from './api';
import {
  BrowserRoutingController,
  PROXYGRID_BROWSER_ID,
  RoutingAccount,
} from './browser_routing';
import {BrowserRoutingBackend, RoutingSession} from '../platform';

function session(overrides: Partial<RoutingSession> = {}): RoutingSession {
  return {
    id: 's1',
    browserId: 'chrome',
    browserName: 'Google Chrome',
    region: 'ap-northeast-1',
    regionLabel: 'Tokyo',
    exitId: null,
    status: 'connected',
    exitIp: '57.182.95.104',
    bytesUp: 0,
    bytesDown: 0,
    startedAt: 0,
    ...overrides,
  };
}

function setup(activeRegions: ActiveRegion[]) {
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
  const keys: Array<[string, string | null]> = [];
  const account: RoutingAccount = {
    current: {status: null as VpnStatus | null, activeRegions},
    async routingAccessKey(region, exitId) {
      keys.push([region, exitId]);
      return 'ssconf://api.proxygrid.net/vpn/c/token';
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
  return {backend, controller, keys, opened};
}

describe('BrowserRoutingController', () => {
  it('lists ProxyGrid Browser first, then the detected browsers', async () => {
    const {controller} = setup([]);
    expect((await controller.browsers()).map(b => b.id)).toEqual([
      PROXYGRID_BROWSER_ID,
      'chrome',
      'firefox',
    ]);
  });

  it('launches with the region key and lets the server pick the exit by default', async () => {
    const {controller, backend, keys} = setup([
      {region: 'ap-northeast-1', label: 'Tokyo'},
    ]);
    const r = await controller.launch('chrome', 'ap-northeast-1', null);
    expect(r.kind).toEqual('session');
    expect(keys).toEqual([['ap-northeast-1', null]]);
    expect(backend.launch).toHaveBeenCalledOnceWith({
      browserId: 'chrome',
      region: 'ap-northeast-1',
      regionLabel: 'Tokyo',
      exitId: null,
      accessKey: 'ssconf://api.proxygrid.net/vpn/c/token',
    });
  });

  it('requests the chosen exit when the region has several', async () => {
    const {controller, keys} = setup([
      {
        region: 'ap-northeast-1',
        label: 'Tokyo',
        exits: [
          {id: 'a', public_ip: '203.0.113.1'},
          {id: 'b', public_ip: '203.0.113.2'},
        ],
      },
    ]);
    await controller.launch('firefox', 'ap-northeast-1', 'b');
    expect(keys).toEqual([['ap-northeast-1', 'b']]);
  });

  it('hands ProxyGrid Browser a launch link instead of a gateway', async () => {
    const {controller, backend, keys, opened} = setup([
      {region: 'us-east-1', label: 'Virginia'},
    ]);
    const r = await controller.launch(PROXYGRID_BROWSER_ID, 'us-east-1', null);
    expect(r.kind).toEqual('handed-off');
    expect(opened).toEqual(['proxygrid-browser://launch?region=us-east-1']);
    expect(keys).toEqual([]);
    expect(backend.launch).not.toHaveBeenCalled();
  });

  it('refuses a location that is not available', async () => {
    const {controller} = setup([{region: 'us-east-1', label: 'Virginia'}]);
    await expectAsync(
      controller.launch('chrome', 'eu-central-1', null)
    ).toBeRejectedWithError(/not available/);
  });
});
