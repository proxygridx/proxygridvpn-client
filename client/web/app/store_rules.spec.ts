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

import {isAppleStoreBuild, storeSafeUrl} from './store_rules';

describe('store rules', () => {
  const g = globalThis as {cordova?: {platformId?: string}};
  const saved = g.cordova;
  afterEach(() => {
    g.cordova = saved;
  });

  it('keeps every link outside Apple store builds', () => {
    g.cordova = {platformId: 'android'};
    expect(isAppleStoreBuild()).toBeFalse();
    expect(storeSafeUrl('https://proxygrid.net/pricing', 'x')).toEqual(
      'https://proxygrid.net/pricing'
    );
  });

  it('replaces purchase links on iOS and the Mac Catalyst app', () => {
    for (const platformId of ['ios', 'osx']) {
      g.cordova = {platformId};
      expect(isAppleStoreBuild()).toBeTrue();
      expect(storeSafeUrl('https://proxygrid.net/pricing', 'vpn')).toEqual(
        'vpn'
      );
      expect(storeSafeUrl('https://proxygrid.net/vi/pricing', 'vpn')).toEqual(
        'vpn'
      );
      expect(storeSafeUrl('https://proxygrid.net/login', 'vpn')).toEqual(
        'https://proxygrid.net/login'
      );
      expect(storeSafeUrl('not a url', 'vpn')).toEqual('vpn');
    }
  });
});
