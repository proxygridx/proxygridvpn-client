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

import {
  isProxyGridPage,
  ProxyGridApi,
  ProxyGridApiError,
  VpnStatus,
} from './api';
import {activateUrl, awaitingVerification, freeNotice} from './free_activation';
import {
  INSTALLATION_ID_HEADER,
  INSTALLATION_ID_STORAGE_NAME,
  InstallationId,
  isUuidV4,
  randomUuidV4,
} from './installation_id';

// A mock of the not-yet-deployed backend: records requests, answers from a table.
function mockBackend(
  routes: Record<
    string,
    {status: number; body?: unknown; headers?: Record<string, string>}
  >
) {
  const calls: Array<{
    method: string;
    path: string;
    headers: Record<string, string>;
  }> = [];
  const fn = (async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname;
    const method = init.method ?? 'GET';
    calls.push({method, path, headers: init.headers as Record<string, string>});
    const r = routes[`${method} ${path}`] ?? {
      status: 404,
      body: {error: 'not found'},
    };
    return new Response(r.body === undefined ? '' : JSON.stringify(r.body), {
      status: r.status,
      headers: r.headers,
    });
  }) as unknown as typeof fetch;
  return {fn, calls};
}

const ID = '3b241101-e2bb-4255-8caf-4136c566a962';

function statusWith(free?: VpnStatus['free']): VpnStatus {
  return {
    enabled: true,
    suspended: false,
    plan: {
      id: 'free',
      name: 'Free',
      quota_bytes: 3e9,
      period_start: '',
      period_end: '',
    },
    used_bytes: 0,
    remaining_bytes: 3e9,
    over_quota: false,
    regions: [],
    reactivated: false,
    queued_plan: null,
    ...(free ? {free} : {}),
  };
}

describe('InstallationId', () => {
  it('creates a random UUID v4 once and keeps it in the given storage', () => {
    const storage = new InMemoryStorage();
    const a = new InstallationId(storage).get();
    expect(isUuidV4(a)).toBeTrue();
    expect(storage.getItem(INSTALLATION_ID_STORAGE_NAME)).toEqual(a);
    expect(new InstallationId(storage).get()).toEqual(a);
  });

  it('replaces a malformed stored value', () => {
    const storage = new InMemoryStorage();
    storage.setItem(INSTALLATION_ID_STORAGE_NAME, 'not-a-uuid');
    expect(new InstallationId(storage, () => ID).get()).toEqual(ID);
  });

  it('reset makes a new ID and forgets the old one', () => {
    const storage = new InMemoryStorage();
    const id = new InstallationId(storage);
    const a = id.get();
    const b = id.reset();
    expect(b).not.toEqual(a);
    expect(isUuidV4(b)).toBeTrue();
    expect(storage.getItem(INSTALLATION_ID_STORAGE_NAME)).toEqual(b);
  });

  it('sets the version and variant bits from random bytes', () => {
    expect(randomUuidV4(a => a.fill(0xff))).toEqual(
      'ffffffff-ffff-4fff-bfff-ffffffffffff'
    );
    expect(randomUuidV4(a => a.fill(0))).toEqual(
      '00000000-0000-4000-8000-000000000000'
    );
  });
});

describe('installation ID header', () => {
  it('is sent only on POST /vpn/keys and POST /vpn/free/activate', async () => {
    const {fn, calls} = mockBackend({
      'GET /vpn/status': {status: 200, body: statusWith()},
      'POST /vpn/keys': {
        status: 201,
        body: {key: {}, ssconf_url: 'ssconf://x'},
      },
      'GET /vpn/keys/k/access': {status: 200, body: {}},
      'POST /auth/handoff': {status: 200, body: {}},
    });
    const api = new ProxyGridApi(
      async () => 't',
      'https://api.test',
      fn,
      15000,
      () => ID
    );
    await api.status();
    await api.createKey('ap-northeast-1');
    await api.keyAccess('k');
    await api.createHandoff('c');
    const sent = calls.map(c => [
      c.method,
      c.path,
      c.headers[INSTALLATION_ID_HEADER],
    ]);
    expect(sent).toEqual([
      ['GET', '/vpn/status', undefined],
      ['POST', '/vpn/keys', ID],
      ['GET', '/vpn/keys/k/access', undefined],
      ['POST', '/auth/handoff', undefined],
    ]);
  });
});

describe('Free-plan errors', () => {
  const cases: Array<[number, string]> = [
    [403, 'email_verification_required'],
    [403, 'phone_verification_required'],
    [409, 'free_entitlement_claimed'],
    [403, 'account_restricted'],
    [403, 'route_limit_reached'],
    [403, 'some_future_code'],
  ];
  for (const [status, code] of cases) {
    it(`keeps the server's message, code and action link for ${code}`, async () => {
      const {fn} = mockBackend({
        'POST /vpn/keys': {
          status,
          body: {
            error: {
              code,
              message: `server says ${code}`,
              action_url: 'https://proxygrid.net/dashboard/vpn/activate',
            },
          },
        },
      });
      const api = new ProxyGridApi(async () => 't', 'https://api.test', fn);
      const e = await api.createKey('ap-northeast-1').then(
        (): ProxyGridApiError | null => null,
        (err: ProxyGridApiError): ProxyGridApiError | null => err
      );
      expect(e).toEqual(jasmine.any(ProxyGridApiError));
      expect(e!.status).toEqual(status);
      expect(e!.code).toEqual(code);
      expect(e!.message).toEqual(`server says ${code}`);
      expect(e!.actionUrl).toEqual(
        'https://proxygrid.net/dashboard/vpn/activate'
      );
    });
  }

  it('reads retry_after from the body, else from Retry-After', async () => {
    const {fn} = mockBackend({
      'POST /vpn/keys': {
        status: 429,
        body: {
          error: {
            code: 'rate_limited',
            message: 'Too many attempts.',
            retry_after: 90,
          },
        },
      },
    });
    const api = new ProxyGridApi(async () => 't', 'https://api.test', fn);
    const e = await api.createKey('x').catch((err: ProxyGridApiError) => err);
    expect((e as ProxyGridApiError).retryAfter).toEqual(90);

    const header = mockBackend({
      'POST /vpn/keys': {
        status: 429,
        body: {error: {code: 'rate_limited', message: 'Too many attempts.'}},
        headers: {'Retry-After': '30'},
      },
    });
    const api2 = new ProxyGridApi(
      async () => 't',
      'https://api.test',
      header.fn
    );
    const e2 = await api2.createKey('x').catch((err: ProxyGridApiError) => err);
    expect((e2 as ProxyGridApiError).retryAfter).toEqual(30);
  });

  it('drops action links that are not ProxyGrid https pages', async () => {
    const {fn} = mockBackend({
      'POST /vpn/keys': {
        status: 403,
        body: {
          error: {
            code: 'account_restricted',
            message: 'm',
            action_url: 'http://evil.test/x',
          },
        },
      },
    });
    const api = new ProxyGridApi(async () => 't', 'https://api.test', fn);
    const e = (await api.createKey('x').catch(err => err)) as ProxyGridApiError;
    expect(e.actionUrl).toBeUndefined();
    expect(isProxyGridPage('https://proxygrid.net/vi/dashboard')).toBeTrue();
    expect(isProxyGridPage('https://www.proxygrid.net/a')).toBeTrue();
    expect(isProxyGridPage('https://proxygrid.net.evil.test/')).toBeFalse();
    expect(isProxyGridPage('http://proxygrid.net/')).toBeFalse();
  });
});

describe('free.state', () => {
  it('shows the verify notice for email_required (and phone_required, when it returns)', () => {
    for (const state of ['email_required', 'phone_required']) {
      const n = freeNotice(statusWith({state}));
      expect(n?.message).toEqual('Verify your account to use the Free plan.');
      expect(awaitingVerification(statusWith({state}))).toBeTrue();
    }
  });

  it('shows nothing for paid or active plans, or a backend without `free`', () => {
    expect(freeNotice(statusWith())).toBeNull();
    expect(freeNotice(statusWith({state: 'not_needed'}))).toBeNull();
    expect(freeNotice(statusWith({state: 'active'}))).toBeNull();
    expect(freeNotice(null)).toBeNull();
    expect(awaitingVerification(statusWith())).toBeFalse();
  });

  it('shows an unknown state generically, with the server message and link', () => {
    const plain = freeNotice(statusWith({state: 'something_new'}));
    expect(plain?.message).toEqual('Your Free plan needs attention.');
    expect(plain?.url).toBeNull();
    const withText = freeNotice(
      statusWith({
        state: 'something_new',
        message: 'Confirm your email address.',
        action_url: 'https://proxygrid.net/dashboard/vpn/activate?step=email',
      })
    );
    expect(withText?.messageKey).toBeNull();
    expect(withText?.message).toEqual('Confirm your email address.');
    expect(withText?.url).toEqual(
      'https://proxygrid.net/dashboard/vpn/activate?step=email'
    );
    const foreign = freeNotice(
      statusWith({state: 'something_new', action_url: 'https://evil.test/'})
    );
    expect(foreign?.url).toBeNull();
    expect(
      awaitingVerification(statusWith({state: 'something_new'}))
    ).toBeFalse();
  });

  it('has notices for claimed_elsewhere and restricted, without phone wording', () => {
    expect(
      freeNotice(statusWith({state: 'claimed_elsewhere'}))?.message
    ).not.toMatch(/phone/i);
    expect(freeNotice(statusWith({state: 'claimed_elsewhere'}))?.state).toEqual(
      'claimed_elsewhere'
    );
    expect(freeNotice(statusWith({state: 'restricted'}))?.state).toEqual(
      'restricted'
    );
  });

  it('links to the activation page, in Vietnamese under /vi/', () => {
    expect(activateUrl('en')).toEqual(
      'https://proxygrid.net/dashboard/vpn/activate?src=app'
    );
    expect(activateUrl('vi')).toEqual(
      'https://proxygrid.net/vi/dashboard/vpn/activate?src=app'
    );
    expect(activateUrl('vi-VN')).toEqual(
      'https://proxygrid.net/vi/dashboard/vpn/activate?src=app'
    );
    expect(activateUrl(undefined)).toEqual(
      'https://proxygrid.net/dashboard/vpn/activate?src=app'
    );
  });
});
