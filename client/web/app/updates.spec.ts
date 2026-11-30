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

import {bannerFor, installWarning, UpdateStateView} from './updates';

const NOW = 1_800_000_000_000;

function state(over: Partial<UpdateStateView> = {}): UpdateStateView {
  return {
    supported: true,
    currentVersion: '1.0.0-beta.4',
    platform: 'windows-x86',
    settings: {autoCheck: true, autoDownload: true, channel: 'beta'},
    phase: 'idle',
    lastCheckAt: null,
    lastResult: null,
    available: null,
    progress: null,
    error: null,
    justUpdated: null,
    updateDidNotFinish: null,
    ...over,
  };
}

const AVAILABLE: NonNullable<UpdateStateView['available']> = {
  version: '1.0.0-beta.5',
  critical: false,
  required: false,
  notesUrl: null,
  notes: null,
  size: 1000,
  snoozedUntil: null,
};

describe('bannerFor', () => {
  it('shows nothing when up to date', () => {
    expect(bannerFor(state(), NOW)).toEqual('none');
    expect(bannerFor(null, NOW)).toEqual('none');
  });

  it('follows the update through its states', () => {
    expect(
      bannerFor(state({phase: 'available', available: AVAILABLE}), NOW)
    ).toEqual('available');
    expect(
      bannerFor(state({phase: 'downloading', available: AVAILABLE}), NOW)
    ).toEqual('downloading');
    expect(
      bannerFor(state({phase: 'ready', available: AVAILABLE}), NOW)
    ).toEqual('ready');
    expect(
      bannerFor(state({phase: 'installing', available: AVAILABLE}), NOW)
    ).toEqual('installing');
  });

  it('hides a snoozed update for its snooze time, but never a required one', () => {
    const snoozed = {...AVAILABLE, snoozedUntil: NOW + 1000};
    expect(bannerFor(state({phase: 'ready', available: snoozed}), NOW)).toEqual(
      'none'
    );
    expect(
      bannerFor(state({phase: 'ready', available: snoozed}), NOW + 2000)
    ).toEqual('ready');
    expect(
      bannerFor(
        state({phase: 'ready', available: {...snoozed, required: true}}),
        NOW
      )
    ).toEqual('ready');
  });

  it('shows download and install errors, not check errors', () => {
    expect(
      bannerFor(
        state({
          phase: 'failed',
          available: AVAILABLE,
          error: {code: 'bad_checksum', message: 'x'},
        }),
        NOW
      )
    ).toEqual('error');
    expect(
      bannerFor(
        state({phase: 'failed', error: {code: 'offline', message: 'x'}}),
        NOW
      )
    ).toEqual('none');
  });

  it('reports a finished or unfinished update first', () => {
    expect(bannerFor(state({justUpdated: {from: 'a', to: 'b'}}), NOW)).toEqual(
      'updated'
    );
    expect(bannerFor(state({updateDidNotFinish: {to: 'b'}}), NOW)).toEqual(
      'unfinished'
    );
  });
});

describe('installWarning', () => {
  it('warns before disconnecting the VPN or stopping Browser Routing', () => {
    expect(
      installWarning({state: null, vpnConnected: true, browserRoutes: 0})
        .message
    ).toContain('disconnect the VPN');
    expect(
      installWarning({state: null, vpnConnected: false, browserRoutes: 2})
        .message
    ).toContain('stop Browser Routing');
    const both = installWarning({
      state: null,
      vpnConnected: true,
      browserRoutes: 1,
    });
    expect(both.interrupts).toBeTrue();
    expect(both.message).toContain(
      'disconnect the VPN and stop Browser Routing'
    );
    expect(
      installWarning({state: null, vpnConnected: false, browserRoutes: 0})
        .interrupts
    ).toBeFalse();
  });
});
