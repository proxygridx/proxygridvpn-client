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

/**
 * A fetch() for the ProxyGrid API that goes through a native HTTP bridge (the Cordova Apple
 * plugin's apiRequest). On iOS the app's page origin (app://localhost) cannot pass the API's CORS
 * rules, so ProxyGridApi uses this there; everything else keeps the browser's fetch. The request
 * and response are the same as with fetch, so tokens and error parsing are unchanged.
 */

export interface NativeResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
}

export type NativeExec = (
  method: string,
  url: string,
  headers: Record<string, string>,
  body: string | null
) => Promise<NativeResponse>;

export function nativeApiFetch(exec: NativeExec): typeof fetch {
  return (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    const method = (init.method ?? 'GET').toUpperCase();
    const headers: Record<string, string> = {};
    new Headers(init.headers).forEach((value: string, name: string) => {
      headers[name] = value;
    });
    const body =
      init.body === undefined || init.body === null ? null : String(init.body);
    const signal = init.signal;
    const aborted = () =>
      new DOMException('The request was aborted.', 'AbortError');
    if (signal?.aborted) throw aborted();
    const request = exec(method, url, headers, body);
    const res = signal
      ? await Promise.race([
          request,
          new Promise<never>((_, reject) =>
            signal.addEventListener('abort', () => reject(aborted()), {
              once: true,
            })
          ),
        ])
      : await request;
    const status = Number(res?.status);
    if (!Number.isInteger(status) || status < 200 || status > 599) {
      throw new TypeError(`Network request failed (status ${res?.status})`);
    }
    return new Response(
      status === 204 || status === 304 ? null : (res.body ?? ''),
      {
        status,
        headers: res.headers ?? {},
      }
    );
  }) as typeof fetch;
}
