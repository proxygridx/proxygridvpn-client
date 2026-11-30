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

import {ProxyGridApi, ProxyGridApiError} from './api';
import {nativeApiFetch, NativeExec} from './native_fetch';

describe('nativeApiFetch', () => {
  it('sends the method, URL, headers and body, and returns a Response', async () => {
    const calls: unknown[][] = [];
    const exec: NativeExec = async (...args) => {
      calls.push(args);
      return {
        status: 200,
        headers: {'content-type': 'application/json'},
        body: '{"ok":true}',
      };
    };
    const f = nativeApiFetch(exec);
    const r = await f('https://api.proxygrid.net/vpn/keys', {
      method: 'post',
      headers: {Authorization: 'Bearer t', 'Content-Type': 'application/json'},
      body: '{"region":"ap-northeast-2"}',
    });
    expect(r.status).toEqual(200);
    expect(await r.json()).toEqual({ok: true});
    expect(calls[0][0]).toEqual('POST');
    expect(calls[0][1]).toEqual('https://api.proxygrid.net/vpn/keys');
    expect((calls[0][2] as Record<string, string>)['authorization']).toEqual(
      'Bearer t'
    );
    expect(calls[0][3]).toEqual('{"region":"ap-northeast-2"}');
  });

  it('keeps the API client behaviour: bearer token, errors and codes', async () => {
    const exec: NativeExec = async (_m, _u, headers) => ({
      status: headers['authorization'] === 'Bearer good' ? 403 : 401,
      headers: {'content-type': 'application/json'},
      body: JSON.stringify({
        error: {code: 'account_restricted', message: 'Restricted.'},
      }),
    });
    const api = new ProxyGridApi(
      async () => 'good',
      'https://api.proxygrid.net',
      nativeApiFetch(exec)
    );
    const e = (await api.status().catch(err => err)) as ProxyGridApiError;
    expect(e.status).toEqual(403);
    expect(e.code).toEqual('account_restricted');
    expect(e.message).toEqual('Restricted.');
  });

  it('turns a native failure into the network error fetch would give', async () => {
    const api = new ProxyGridApi(
      async () => 't',
      'https://api.proxygrid.net',
      nativeApiFetch(async () => {
        throw new Error('network: offline');
      })
    );
    const e = (await api.status().catch(err => err)) as ProxyGridApiError;
    expect(e.status).toEqual(0);
  });

  it('honours an abort signal', async () => {
    const f = nativeApiFetch(() => new Promise(() => {}));
    const ac = new AbortController();
    const p = f('https://api.proxygrid.net/vpn/status', {signal: ac.signal});
    ac.abort();
    await expectAsync(p).toBeRejectedWith(
      jasmine.objectContaining({name: 'AbortError'})
    );
  });
});
