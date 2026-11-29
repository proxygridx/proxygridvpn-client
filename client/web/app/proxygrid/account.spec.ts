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

import {InMemoryStorage} from '@outline/infrastructure/memory_storage';

import {AccountServerStore, ProxyGridAccount} from './account';
import {ProxyGridApi, ProxyGridApiError, VpnStatus} from './api';
import {CognitoClient, CognitoError, CognitoTokens} from './cognito';
import {ERROR_MESSAGES} from './errors';
import {PROXYGRID_SESSION_STORAGE_NAME, ProxyGridSession} from './session';
import {ServerAlreadyAdded} from '../../model/errors';

const TOKENS: CognitoTokens = {
  idToken: 'id-1',
  accessToken: 'a',
  refreshToken: 'r-1',
  expiresAt: 10_000_000,
};

class FakeCognito {
  refreshCalls = 0;
  refreshResult: CognitoTokens | Error = {...TOKENS, idToken: 'id-2'};
  revoked: string[] = [];
  async signIn() {
    return {kind: 'signedIn' as const, tokens: TOKENS};
  }
  async refresh() {
    this.refreshCalls++;
    await Promise.resolve();
    if (this.refreshResult instanceof Error) throw this.refreshResult;
    return this.refreshResult;
  }
  async revoke(t: string) {
    this.revoked.push(t);
  }
}

function status(overrides: Partial<VpnStatus> = {}): VpnStatus {
  return {
    enabled: true,
    suspended: false,
    plan: {
      id: 'free',
      name: 'Free',
      quota_bytes: 3e9,
      period_start: '2026-11-01',
      period_end: '2026-12-01',
    },
    used_bytes: 1e9,
    remaining_bytes: 2e9,
    over_quota: false,
    regions: [
      {
        region: 'ap-northeast-1',
        label: 'Tokyo',
        node_id: 'node-1',
        node_status: 'active',
        key: null,
      },
    ],
    reactivated: false,
    queued_plan: null,
    ...overrides,
  };
}

class FakeServers implements AccountServerStore {
  servers: Array<{id: string; name: string; key: string}> = [];
  forgotten: string[] = [];
  async add(key: string) {
    if (this.servers.some(s => s.key === key)) {
      throw new ServerAlreadyAdded({id: 'x', name: 'x'} as never);
    }
    const name = decodeURIComponent(key.split('#')[1] ?? 'Server');
    this.servers.push({id: `s${this.servers.length + 1}`, name, key});
  }
  async forget(id: string) {
    this.forgotten.push(id);
    this.servers = this.servers.filter(s => s.id !== id);
  }
  getAll() {
    return this.servers;
  }
  getAccessKey(id: string) {
    return this.servers.find(s => s.id === id)?.key;
  }
}

function setup(now: number | (() => number) = 0) {
  const clock = typeof now === 'function' ? now : () => now;
  const cognito = new FakeCognito();
  const storage = new InMemoryStorage();
  const session = new ProxyGridSession(
    cognito as unknown as CognitoClient,
    storage,
    clock
  );
  const api = jasmine.createSpyObj<ProxyGridApi>('api', [
    'status',
    'createKey',
    'keyAccess',
    'plans',
  ]);
  api.status.and.resolveTo(status());
  api.plans.and.resolveTo({plans: []});
  api.createKey.and.resolveTo({
    key: {key_id: 'k1', region: 'ap-northeast-1', status: 'active'},
    ssconf_url:
      'ssconf://api.proxygrid.net/vpn/c/' +
      'a'.repeat(43) +
      '#ProxyGrid%20Tokyo',
  });
  const servers = new FakeServers();
  const prefs = new InMemoryStorage();
  const account = new ProxyGridAccount(
    session,
    api,
    servers,
    {get: n => prefs.getItem(n), set: (n, v) => prefs.setItem(n, v)},
    clock
  );
  return {cognito, storage, session, api, servers, prefs, account};
}

describe('ProxyGridSession', () => {
  it('persists the session and restores it', async () => {
    const {session, storage, cognito} = setup();
    await session.signIn(' A@B.com ', 'pw');
    expect(session.state).toEqual({kind: 'signedIn', email: 'a@b.com'});
    expect(storage.getItem(PROXYGRID_SESSION_STORAGE_NAME)).toContain('r-1');
    const restored = new ProxyGridSession(
      cognito as unknown as CognitoClient,
      storage
    );
    expect(restored.state.kind).toEqual('signedIn');
  });

  it('refreshes once for concurrent callers when the token is near expiry', async () => {
    const {session, cognito} = setup(TOKENS.expiresAt - 1000);
    await session.signIn('a@b.c', 'pw');
    const [t1, t2] = await Promise.all([
      session.getIdToken(),
      session.getIdToken(),
    ]);
    expect(t1).toEqual('id-2');
    expect(t2).toEqual('id-2');
    expect(cognito.refreshCalls).toEqual(1);
  });

  it('signs out when Cognito rejects the refresh token', async () => {
    const {session, cognito, storage} = setup(TOKENS.expiresAt);
    await session.signIn('a@b.c', 'pw');
    cognito.refreshResult = new CognitoError(
      'NotAuthorizedException',
      'revoked'
    );
    expect(await session.getIdToken()).toBeNull();
    expect(session.state.kind).toEqual('signedOut');
    expect(storage.getItem(PROXYGRID_SESSION_STORAGE_NAME)).toBeNull();
  });

  it('keeps the session on a network failure during refresh', async () => {
    const {session, cognito} = setup(TOKENS.expiresAt);
    await session.signIn('a@b.c', 'pw');
    cognito.refreshResult = new CognitoError('NetworkError', 'offline');
    await expectAsync(session.getIdToken()).toBeRejected();
    expect(session.state.kind).toEqual('signedIn');
  });

  it('revokes the refresh token on sign-out', async () => {
    const {session, cognito} = setup();
    await session.signIn('a@b.c', 'pw');
    await session.signOut();
    expect(cognito.revoked).toEqual(['r-1']);
    expect(session.state.kind).toEqual('signedOut');
  });
});

describe('ProxyGridAccount', () => {
  describe('routingKey', () => {
    const SEL1 = {
      kind: 'pinned' as const,
      exitId: 'sel1',
      location: 'ap-northeast-1',
    };
    const LEGACY = {
      kind: 'legacy-region' as const,
      location: 'ap-northeast-1',
    };

    it('reuses the region key the system VPN already has (legacy)', async () => {
      const {session, account, api, servers} = setup();
      await session.signIn('a@b.c', 'pw');
      await account.refresh();
      await account.ensureRegionServer();
      api.createKey.calls.reset();
      const key = await account.routingKey(LEGACY);
      expect(key.accessKey).toEqual(servers.servers[0].key);
      expect(key.mode).toEqual('legacy');
      expect(api.createKey).not.toHaveBeenCalled();
    });

    it('asks for a reused selector key and returns its exit', async () => {
      const {session, account, api} = setup();
      api.createSelectorKey = jasmine
        .createSpy('createSelectorKey')
        .and.resolveTo({
          key: {
            key_id: 'k2',
            region: 'ap-northeast-1',
            status: 'active',
            selection: {mode: 'pinned', exit_id: 'sel1'},
            exit: {exit_id: 'sel1', label: 'Tokyo 1', ipv4: '57.182.95.104'},
          },
          ssconf_url: 'ssconf://api.proxygrid.net/vpn/c/pinned',
          reused: true,
        });
      await session.signIn('a@b.c', 'pw');
      await account.refresh();
      const key = await account.routingKey(SEL1);
      expect(api.createSelectorKey).toHaveBeenCalledOnceWith(
        {exit_id: 'sel1'},
        false
      );
      expect(key).toEqual({
        accessKey: 'ssconf://api.proxygrid.net/vpn/c/pinned',
        mode: 'pinned',
        exit: {
          exitId: 'sel1',
          label: 'Tokyo 1',
          ipv4: '57.182.95.104',
          country: null,
          location: null,
          draining: false,
        },
        migratedFrom: null,
      });
    });

    it('reports an auto-key move once', async () => {
      const {session, account, api} = setup();
      api.createSelectorKey = jasmine
        .createSpy('createSelectorKey')
        .and.resolveTo({
          key: {
            key_id: 'k3',
            region: 'ap-northeast-1',
            status: 'active',
            selection: {mode: 'auto'},
          },
          ssconf_url: 'ssconf://x',
          migrated_from: {
            exit_id: 'tyo2',
            to_exit_id: 'tyo3',
            at: '2026-11-29T10:00:00Z',
            reason: 'exit_unavailable',
          },
        });
      await session.signIn('a@b.c', 'pw');
      await account.refresh();
      expect((await account.routingKey(SEL1)).migratedFrom).toEqual('tyo2');
      expect((await account.routingKey(SEL1)).migratedFrom).toBeNull();
    });

    it('refuses when the data allowance is used up', async () => {
      const {session, account, api} = setup();
      api.status.and.resolveTo(status({over_quota: true, remaining_bytes: 0}));
      await session.signIn('a@b.c', 'pw');
      await account.refresh();
      await expectAsync(account.routingKey(LEGACY)).toBeRejected();
      expect(api.createKey).not.toHaveBeenCalled();
    });
  });

  it('creates a key for the selected region once and reuses it', async () => {
    const {session, account, api, servers} = setup();
    await session.signIn('a@b.c', 'pw');
    await account.refresh();
    const id = await account.ensureRegionServer();
    expect(servers.servers.length).toEqual(1);
    expect(api.createKey).toHaveBeenCalledOnceWith('ap-northeast-1');
    expect(await account.ensureRegionServer()).toEqual(id);
    expect(api.createKey).toHaveBeenCalledTimes(1);
    expect(account.proxyGridServerIds().has(id)).toBeTrue();
  });

  it('reuses the existing backend key instead of creating a new one', async () => {
    const {session, account, api} = setup();
    api.status.and.resolveTo(
      status({
        regions: [
          {
            region: 'ap-northeast-1',
            label: 'Tokyo',
            node_id: 'node-1',
            node_status: 'active',
            key: {key_id: 'old', region: 'ap-northeast-1', status: 'active'},
          },
        ],
      })
    );
    api.keyAccess.and.resolveTo({
      key: {key_id: 'old', region: 'ap-northeast-1', status: 'active'},
      ssconf_url:
        'ssconf://api.proxygrid.net/vpn/c/' +
        'b'.repeat(43) +
        '#ProxyGrid%20Tokyo',
    });
    await session.signIn('a@b.c', 'pw');
    await account.refresh();
    await account.ensureRegionServer();
    expect(api.keyAccess).toHaveBeenCalledOnceWith('old');
    expect(api.createKey).not.toHaveBeenCalled();
  });

  it('creates a new key when the listed key has gone (404)', async () => {
    const {session, account, api, servers} = setup();
    api.status.and.resolveTo(
      status({
        regions: [
          {
            region: 'ap-northeast-1',
            label: 'Tokyo',
            node_id: 'node-1',
            node_status: 'active',
            key: {key_id: 'gone', region: 'ap-northeast-1', status: 'active'},
          },
        ],
      })
    );
    api.keyAccess.and.callFake(async () => {
      throw new ProxyGridApiError(404, 'key not found');
    });
    await session.signIn('a@b.c', 'pw');
    await account.refresh();
    await account.ensureRegionServer();
    expect(api.keyAccess).toHaveBeenCalledOnceWith('gone');
    expect(api.createKey).toHaveBeenCalledOnceWith('ap-northeast-1');
    expect(servers.servers.length).toEqual(1);
  });

  it('moves to the first live region when the saved one is not offered', async () => {
    const {session, account, prefs} = setup();
    account.selectRegion('eu-central-1');
    await session.signIn('a@b.c', 'pw');
    await account.refresh();
    expect(account.current.selectedRegion).toEqual('ap-northeast-1');
    expect(prefs.getItem('proxygrid_region')).toEqual('ap-northeast-1');
  });

  it('refuses to provision when over quota', async () => {
    const {session, account, api} = setup();
    api.status.and.resolveTo(status({over_quota: true, remaining_bytes: 0}));
    await session.signIn('a@b.c', 'pw');
    await account.refresh();
    await expectAsync(account.ensureRegionServer()).toBeRejectedWithError(
      /allowance/
    );
  });

  it('refuses to connect an existing key suspended for quota', async () => {
    const {session, account, api, servers} = setup();
    await session.signIn('a@b.c', 'pw');
    await account.refresh();
    await account.ensureRegionServer();
    await account.refresh(); // let the refresh started by provisioning finish
    api.status.and.resolveTo(
      status({
        regions: [
          {
            region: 'ap-northeast-1',
            label: 'Tokyo',
            node_id: 'node-1',
            node_status: 'active',
            key: {
              key_id: 'k1',
              region: 'ap-northeast-1',
              status: 'suspended_quota',
            },
          },
        ],
      })
    );
    await account.refresh();
    await expectAsync(account.ensureRegionServer()).toBeRejectedWithError(
      /allowance/
    );
    expect(servers.servers.length).toEqual(1);
    expect(api.createKey).toHaveBeenCalledTimes(1);
  });

  it('retries once with a fresh token after a 401', async () => {
    const {session, account, api} = setup();
    await session.signIn('a@b.c', 'pw');
    let calls = 0;
    api.status.and.callFake(async () => {
      // Create the rejection lazily so it is never an unhandled promise.
      if (calls++ === 0) throw new ProxyGridApiError(401, 'Unauthorized');
      return status();
    });
    await account.refresh();
    expect(account.current.status).not.toBeNull();
    expect(account.current.error).toBeNull();
  });

  it('keeps the last status and flags errors when the API is unreachable', async () => {
    const {session, account, api} = setup();
    await session.signIn('a@b.c', 'pw');
    await account.refresh();
    api.status.and.rejectWith(new ProxyGridApiError(0, 'offline'));
    await account.refresh();
    expect(account.current.status).not.toBeNull();
    expect(account.current.error).toEqual(ERROR_MESSAGES.unreachable);
  });

  it('lists only active regions and moves off a region that has no node', async () => {
    const {session, account, api} = setup();
    account.selectRegion('eu-central-1');
    api.plans.and.resolveTo({
      plans: [],
      regions: [
        {region: 'ap-northeast-2', label: 'Seoul'},
        {region: 'ap-northeast-1', label: 'Tokyo'},
      ],
    });
    await session.signIn('a@b.c', 'pw');
    await account.refresh();
    expect(account.current.activeRegions?.map(r => r.region)).toEqual([
      'ap-northeast-2',
      'ap-northeast-1',
    ]);
    expect(account.current.selectedRegion).toEqual('ap-northeast-2');
  });

  it('keeps working when the active-region list fails to load', async () => {
    const {session, account, api} = setup();
    api.plans.and.rejectWith(new ProxyGridApiError(503, 'down'));
    await session.signIn('a@b.c', 'pw');
    await account.refresh();
    expect(account.current.status).not.toBeNull();
    expect(account.current.error).toBeNull();
    expect(account.current.activeRegions).toBeNull();
  });

  it('remembers the selected region', () => {
    const {account, prefs} = setup();
    account.selectRegion('eu-central-1');
    expect(account.current.selectedRegion).toEqual('eu-central-1');
    expect(prefs.getItem('proxygrid_region')).toEqual('eu-central-1');
  });

  it('never sends My Own Server keys to the ProxyGrid API', async () => {
    const {session, account, servers, api} = setup();
    const ownKey = 'ss://b3duLXNlY3JldA@198.51.100.7:8388#Home';
    await servers.add(ownKey);
    await session.signIn('a@b.c', 'pw');
    await account.refresh();
    await account.ensureRegionServer();
    account.selectRegion('eu-central-1');
    await account.signOut(async () => {});
    const allArgs = JSON.stringify([
      api.status.calls.allArgs(),
      api.createKey.calls.allArgs(),
      api.keyAccess.calls.allArgs(),
    ]);
    expect(allArgs).not.toContain('198.51.100.7');
    expect(allArgs).not.toContain('b3duLXNlY3JldA');
    expect(servers.servers.map(s => s.key)).toContain(ownKey);
    expect(account.proxyGridServerIds().size).toEqual(0);
  });

  it('sign-out disconnects and removes every ProxyGrid key but keeps own servers', async () => {
    const {session, account, servers} = setup();
    await session.signIn('a@b.c', 'pw');
    await account.refresh();
    await servers.add('ss://own-server');
    const pgId = await account.ensureRegionServer();
    const disconnected: string[] = [];
    await account.signOut(async id => {
      disconnected.push(id);
    });
    expect(disconnected).toEqual([pgId]);
    expect(servers.servers.map(s => s.key)).toEqual(['ss://own-server']);
    expect(session.state.kind).toEqual('signedOut');
  });
});

describe('ProxyGridAccount Free-plan errors', () => {
  it('shows the server message and action link, and refuses to retry before retry_after', async () => {
    let t = 1_000_000;
    const {session, account, api} = setup(() => t);
    await session.signIn('a@b.c', 'pw');
    await account.refresh();
    api.createKey.and.rejectWith(
      new ProxyGridApiError(
        429,
        'Too many attempts. Try again in 2 minutes.',
        'rate_limited',
        undefined,
        120
      )
    );
    try {
      await account.ensureRegionServer();
      fail('expected a failure');
    } catch (e) {
      account.reportFailure(e);
    }
    expect(account.current.error).toEqual(
      'Too many attempts. Try again in 2 minutes.'
    );
    expect(account.current.retryAt).toEqual(t + 120_000);
    // No request is sent while the server asked to wait.
    t += 30_000;
    await expectAsync(account.ensureRegionServer()).toBeRejectedWithError(
      /Try again in 2 minutes/
    );
    expect(api.createKey).toHaveBeenCalledTimes(1);
    t += 91_000;
    expect(account.retryWaitMinutes()).toEqual(0);
  });

  it('keeps the action link and re-reads the status after a verification error', async () => {
    const {session, account, api} = setup();
    await session.signIn('a@b.c', 'pw');
    await account.refresh();
    const before = api.status.calls.count();
    account.reportFailure(
      new ProxyGridApiError(
        403,
        'Verify your phone number to activate the free 3 GB.',
        'phone_verification_required',
        'https://proxygrid.net/dashboard/vpn/activate'
      )
    );
    expect(account.current.errorActionUrl).toEqual(
      'https://proxygrid.net/dashboard/vpn/activate'
    );
    await account.refresh();
    expect(api.status.calls.count()).toBeGreaterThan(before);
    // The failed key request itself is never retried.
    expect(api.createKey).not.toHaveBeenCalled();
  });

  it('re-reads the status on focus only while verification is pending', async () => {
    const {session, account, api} = setup();
    await session.signIn('a@b.c', 'pw');
    await account.refresh();
    let n = api.status.calls.count();
    await account.recheckVerification();
    expect(api.status.calls.count()).toEqual(n); // no free field: nothing to do

    api.status.and.resolveTo(
      status({free: {state: 'phone_required', phone_masked: null}})
    );
    await account.refresh();
    n = api.status.calls.count();
    await account.recheckVerification();
    expect(api.status.calls.count()).toEqual(n + 1);
  });
});
