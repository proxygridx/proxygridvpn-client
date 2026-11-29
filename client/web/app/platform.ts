// Copyright 2018 The Outline Authors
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

import {Clipboard} from './clipboard';
import {EnvironmentVariables} from './environment';
import {VpnApi} from './outline_server_repository/vpn';
import {SecretBackend} from './secure_storage';
import {Updater} from './updater';
import {UrlInterceptor} from './url_interceptor';
import {VpnInstaller} from './vpn_installer';
import {OutlineErrorReporter} from '../shared/error_reporter';

// Provides platform-specific dependencies.
// TODO(fortuna): pick platform-specific implementations at build time instead.
export interface OutlinePlatform {
  getVpnApi(): VpnApi | undefined;

  getUrlInterceptor(): UrlInterceptor | undefined;

  getClipboard(): Clipboard;

  getErrorReporter(environment: EnvironmentVariables): OutlineErrorReporter;

  getUpdater(): Updater;

  getVpnServiceInstaller(): VpnInstaller;

  quitApplication(): void;

  // OS keychain/keystore for access keys and the account session. Undefined when the platform
  // has none (browser dev build); local storage is used then.
  getSecretBackend?(): SecretBackend | undefined;

  // Desktop-only integration with ProxyGrid Browser (sign-in handoff). Undefined on mobile.
  getDesktopIntegration?(): DesktopIntegration | undefined;
}

export interface DesktopIntegration {
  /** Native "Sign in to ProxyGrid Browser as <email>?" dialog; true only on Allow. */
  confirmHandoff(email: string): Promise<boolean>;
  /** Opens a proxygrid-browser:// link; false if ProxyGrid Browser is not installed. */
  openBrowserLink(url: string): Promise<boolean>;
  /** Why a request to ProxyGrid sign-in or the API failed, or null if it now works. */
  diagnoseConnection(url: string): Promise<string | null>;
  /** Browser Routing (managed browsers on their own gateways). Undefined where unsupported. */
  browserRouting?: BrowserRoutingBackend;
}

export interface RoutingBrowser {
  id: string;
  name: string;
  kind: 'chromium' | 'firefox';
}

export type RoutingSessionStatus =
  | 'starting'
  | 'connected'
  | 'upstream_down'
  | 'exit_mismatch'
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
}
