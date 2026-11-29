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

/** Browser Routing methods for the renderer (outline-ipc-invoke-method). */

import * as path from 'node:path';

import {app} from 'electron';

import {GatewayClient} from './gateway_client';
import {BrowserRoutingSessions} from './sessions';
import {pathToEmbeddedGatewayBinary} from '../app_paths';

let sessions: BrowserRoutingSessions | null = null;
let gateway: GatewayClient | null = null;

function manager(): BrowserRoutingSessions {
  if (!sessions) {
    gateway = new GatewayClient(pathToEmbeddedGatewayBinary());
    sessions = new BrowserRoutingSessions({
      gateway,
      profilesDir: path.join(
        app.getPath('userData'),
        'browser-routing',
        'profiles'
      ),
    });
  }
  return sessions;
}

const ID = /^[A-Za-z0-9_-]{1,64}$/;
const REGION = /^[a-z0-9-]{2,32}$/;
const IPV4 = /^(\d{1,3}\.){3}\d{1,3}$/;

function str(v: unknown, max: number): string | null {
  return typeof v === 'string' && v.length > 0 && v.length <= max ? v : null;
}

/**
 * Handles a Browser Routing method, or returns undefined if the method is not one of them.
 */
export async function handleBrowserRoutingMethod(
  method: string,
  params: string
): Promise<string | undefined> {
  switch (method) {
    case 'BrowserRoutingBrowsers':
      return JSON.stringify({
        browsers: manager()
          .browsers()
          .map(b => ({id: b.id, name: b.name, kind: b.kind})),
      });

    case 'BrowserRoutingLaunch': {
      const p = JSON.parse(params) as Record<string, unknown>;
      const browserId = str(p.browserId, 32);
      const region = str(p.region, 32);
      const regionLabel = str(p.regionLabel, 96) ?? region;
      const accessKey = str(p.accessKey, 8192);
      const hasExit = p.exitId !== null && p.exitId !== undefined;
      const exitId = hasExit ? str(p.exitId, 64) : null;
      if (
        !browserId ||
        !ID.test(browserId) ||
        !region ||
        !REGION.test(region) ||
        !accessKey ||
        (hasExit && (!exitId || !ID.test(exitId)))
      ) {
        throw new Error('Invalid Browser Routing request.');
      }
      const expectedExitIp =
        typeof p.expectedExitIp === 'string' && IPV4.test(p.expectedExitIp)
          ? p.expectedExitIp
          : null;
      const mode = p.mode === 'pinned' || p.mode === 'auto' ? p.mode : 'legacy';
      const session = await manager().launch({
        browserId,
        region,
        regionLabel: regionLabel ?? region,
        exitId,
        exitLabel: str(p.exitLabel, 64),
        expectedExitIp,
        mode,
        accessKey,
      });
      return JSON.stringify({session});
    }

    case 'BrowserRoutingList':
      return JSON.stringify({
        sessions: sessions ? await sessions.refreshStats() : [],
      });

    case 'BrowserRoutingCheckExit': {
      const {id} = JSON.parse(params) as {id: unknown};
      if (typeof id !== 'string' || !ID.test(id))
        throw new Error('Invalid session.');
      return JSON.stringify({session: await manager().checkExit(id)});
    }

    case 'BrowserRoutingStop': {
      const {id} = JSON.parse(params) as {id: unknown};
      if (typeof id !== 'string' || !ID.test(id))
        throw new Error('Invalid session.');
      await manager().stop(id);
      return '';
    }
  }
  return undefined;
}

/** Stops every session and the gateway helper (app quit). */
export async function shutdownBrowserRouting(): Promise<void> {
  if (sessions) await sessions.stopAll();
  gateway?.shutdown();
}
