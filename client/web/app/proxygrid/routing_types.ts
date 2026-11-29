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

/** Browser Routing types shared by the renderer and the desktop backend (no dependencies). */

export interface RoutingBrowser {
  id: string;
  name: string;
  kind: 'chromium' | 'firefox';
  /** True for a browser the user added by choosing its executable. */
  custom?: boolean;
}

/** connected means the exit IP was verified through this route's gateway. */
export type RoutingSessionStatus =
  | 'starting'
  | 'connected'
  | 'failed'
  | 'stopped';

export interface RoutingSession {
  id: string;
  browserId: string;
  browserName: string;
  region: string;
  regionLabel: string;
  exitId: string | null;
  exitLabel: string | null;
  /** The exit IPv4 the server reported for the key; the measured exitIp must match it. */
  expectedExitIp: string | null;
  mode: 'pinned' | 'auto' | 'legacy';
  status: RoutingSessionStatus;
  verified: boolean;
  error: string | null;
  exitIp: string | null;
  bytesUp: number;
  bytesDown: number;
  startedAt: number;
}

export interface BrowserRoutingBackend {
  browsers(): Promise<RoutingBrowser[]>;
  launch(req: {
    browserId: string;
    region: string;
    regionLabel: string;
    exitId: string | null;
    exitLabel: string | null;
    expectedExitIp: string | null;
    mode: 'pinned' | 'auto' | 'legacy';
    accessKey: string;
  }): Promise<RoutingSession>;
  list(): Promise<RoutingSession[]>;
  checkExit(id: string): Promise<RoutingSession>;
  stop(id: string): Promise<void>;
  /** Lets the user choose a browser executable; null if cancelled. */
  addBrowser?(): Promise<RoutingBrowser | null>;
}
