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

import {isStoreBuild, storeSafeUrl} from './store_rules';

describe('store rules', () => {
  const g = globalThis as {cordova?: {platformId?: string}};
  const saved = g.cordova;
  afterEach(() => {
    g.cordova = saved;
  });

  it('keeps every link outside store builds', () => {
    for (const cordova of [undefined, {platformId: 'browser'}]) {
      g.cordova = cordova;
      expect(isStoreBuild()).toBeFalse();
      expect(storeSafeUrl('https://proxygrid.net/pricing', 'x')).toEqual(
        'https://proxygrid.net/pricing'
      );
    }
  });

  it('replaces purchase links on iOS, the Mac Catalyst app and Android', () => {
    for (const platformId of ['ios', 'osx', 'android']) {
      g.cordova = {platformId};
      expect(isStoreBuild()).toBeTrue();
      expect(storeSafeUrl('https://proxygrid.net/pricing', 'vpn')).toEqual(
        'vpn'
      );
      expect(storeSafeUrl('https://proxygrid.net/vi/pricing', 'vpn')).toEqual(
        'vpn'
      );
      expect(storeSafeUrl('https://proxygrid.net/checkout/pro', 'vpn')).toEqual(
        'vpn'
      );
      expect(storeSafeUrl('https://proxygrid.net/login', 'vpn')).toEqual(
        'https://proxygrid.net/login'
      );
      expect(
        storeSafeUrl('https://proxygrid.net/dashboard/account#delete', 'vpn')
      ).toEqual('https://proxygrid.net/dashboard/account#delete');
      expect(storeSafeUrl('not a url', 'vpn')).toEqual('vpn');
    }
  });
});
