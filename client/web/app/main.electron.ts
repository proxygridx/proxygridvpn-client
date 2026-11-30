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

/// <reference types="../../electron/preload.d.ts" />

import 'web-animations-js/web-animations-next-lite.min.js';
import '@webcomponents/webcomponentsjs/webcomponents-bundle.js';

import * as Sentry from '@sentry/electron/renderer';

import {AbstractClipboard} from './clipboard';
import {getLocalizationFunction, main} from './main';
import {installDefaultMethodChannel, MethodChannel} from './method_channel';
import {VpnApi} from './outline_server_repository/vpn';
import {ElectronVpnApi} from './outline_server_repository/vpn.electron';
import {
  BrowserRoutingBackend,
  DesktopIntegration,
  RoutingBrowser,
  RoutingSession,
} from './platform';
import {SecretBackend} from './secure_storage';
import {AbstractUpdater} from './updater';
import {
  UpdateService,
  UpdatesContext,
  UpdateSettingsView,
  UpdateStateView,
} from './updates';
import {UrlInterceptor} from './url_interceptor';
import {VpnInstaller} from './vpn_installer';
import {ErrorCode, OutlinePluginError} from '../model/errors';
import {deserializeError} from '../model/platform_error';
import {
  getSentryBrowserIntegrations,
  OutlineErrorReporter,
  Tags,
} from '../shared/error_reporter';

const isWindows = window.electron.os.platform === 'win32';
const isLinux = window.electron.os.platform === 'linux';
const isOsSupported = isWindows || isLinux;

const interceptor = new UrlInterceptor();
window.electron.methodChannel.on(
  'add-server',
  (_: Electron.IpcRendererEvent, url: string) => {
    interceptor.executeListeners(url);
  }
);

window.electron.methodChannel.on(
  'localization-request',
  (_: Electron.IpcRendererEvent, localizationKeys: string[]) => {
    const localize = getLocalizationFunction();
    if (!localize) {
      console.error('Localization function not available.');
      window.electron.methodChannel.send('localization-response', null);
      return;
    }
    const localizationResult: {[key: string]: string} = {};
    for (const key of localizationKeys) {
      localizationResult[key] = localize(key);
    }
    window.electron.methodChannel.send(
      'localization-response',
      localizationResult
    );
  }
);

// Pushes a clipboard event whenever the app window receives focus.
class ElectronClipboard extends AbstractClipboard {
  constructor() {
    super();
    window.electron.methodChannel.on(
      'push-clipboard',
      this.emitEvent.bind(this)
    );
  }

  getContents() {
    // navigator.clipboard might raise 'Document is not focused' DOMException
    // when you turn on F12 view.
    return Promise.resolve(window.electron.clipboard.readText());
  }
}

class ElectronUpdateService implements UpdateService {
  // One IPC listener for the app's lifetime (contextBridge proxies functions, so a listener can't
  // be removed by identity); subscribers come and go from this set.
  private readonly listeners = new Set<(s: UpdateStateView) => void>();

  constructor() {
    window.electron.methodChannel.on(
      'updates-state',
      (_: unknown, json: unknown) => {
        let state: UpdateStateView;
        try {
          state = JSON.parse(String(json));
        } catch (e) {
          console.error('bad update state', e);
          return;
        }
        for (const l of this.listeners) l(state);
      }
    );
  }

  private async call(method: string, params: object = {}): Promise<string> {
    return await window.electron.methodChannel.invoke(
      'invoke-method',
      method,
      JSON.stringify(params)
    );
  }

  async get(): Promise<UpdatesContext> {
    return JSON.parse(await this.call('UpdatesGet'));
  }

  onState(listener: (s: UpdateStateView) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async check(): Promise<UpdatesContext> {
    return JSON.parse(await this.call('UpdatesCheck'));
  }

  async download(): Promise<void> {
    await this.call('UpdatesDownload');
  }

  async install(): Promise<UpdatesContext> {
    return JSON.parse(await this.call('UpdatesInstall'));
  }

  async snooze(version: string): Promise<void> {
    await this.call('UpdatesSnooze', {version});
  }

  async setSettings(patch: Partial<UpdateSettingsView>): Promise<void> {
    await this.call('UpdatesSetSettings', patch);
  }

  async openInstaller(): Promise<void> {
    await this.call('UpdatesOpenInstaller');
  }

  async retry(): Promise<void> {
    await this.call('UpdatesRetry');
  }

  async dismiss(): Promise<void> {
    await this.call('UpdatesDismiss');
  }
}

class ElectronUpdater extends AbstractUpdater {
  readonly updates = new ElectronUpdateService();
}

class ElectronVpnInstaller implements VpnInstaller {
  async installVpn(): Promise<void> {
    const err = await window.electron.methodChannel.invoke(
      'install-outline-services'
    );

    // catch custom errors (even simple as numbers) does not work for ipcRenderer:
    // https://github.com/electron/electron/issues/24427
    if (err !== ErrorCode.NO_ERROR) {
      throw new OutlinePluginError(err);
    }
  }
}

class ElectronErrorReporter implements OutlineErrorReporter {
  constructor() {
    // parameters are initialized in main process
    Sentry.init({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      integrations: (integrations: any) =>
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        getSentryBrowserIntegrations(integrations) as any,
    });
  }

  async sendFeedback(
    message: string,
    feedbackCategory: string,
    userEmail?: string,
    tags?: Tags
  ): Promise<string> {
    return Sentry.captureFeedback({
      message: message,
      email: userEmail,
      tags: {...tags, category: feedbackCategory},
    });
  }
}

class ElectronMethodChannel implements MethodChannel {
  async invokeMethod(methodName: string, params: string): Promise<string> {
    try {
      return await window.electron.methodChannel.invoke(
        'invoke-method',
        methodName,
        params
      );
    } catch (e) {
      throw deserializeError(e);
    }
  }
}

installDefaultMethodChannel(new ElectronMethodChannel());

// Secrets are encrypted in the main process with Electron's safeStorage (DPAPI, Keychain or
// libsecret). See electron/secret_store.ts.
const electronSecretBackend: SecretBackend = {
  async get(name: string) {
    const out = await window.electron.methodChannel.invoke(
      'invoke-method',
      'SecretGet',
      JSON.stringify({name})
    );
    return (JSON.parse(out) as {value: string | null}).value;
  },
  async set(name: string, value: string) {
    await window.electron.methodChannel.invoke(
      'invoke-method',
      'SecretSet',
      JSON.stringify({name, value})
    );
  },
  async remove(name: string) {
    await window.electron.methodChannel.invoke(
      'invoke-method',
      'SecretRemove',
      JSON.stringify({name})
    );
  },
};

async function invokeJson<T>(method: string, params: unknown): Promise<T> {
  const out = await window.electron.methodChannel.invoke(
    'invoke-method',
    method,
    JSON.stringify(params)
  );
  return (out ? JSON.parse(out) : {}) as T;
}

const electronBrowserRouting: BrowserRoutingBackend = {
  async browsers() {
    return (
      await invokeJson<{browsers: RoutingBrowser[]}>(
        'BrowserRoutingBrowsers',
        {}
      )
    ).browsers;
  },
  async launch(req) {
    return (
      await invokeJson<{session: RoutingSession}>('BrowserRoutingLaunch', req)
    ).session;
  },
  async list() {
    return (
      await invokeJson<{sessions: RoutingSession[]}>('BrowserRoutingList', {})
    ).sessions;
  },
  async checkExit(id) {
    return (
      await invokeJson<{session: RoutingSession}>('BrowserRoutingCheckExit', {
        id,
      })
    ).session;
  },
  async stop(id) {
    await invokeJson('BrowserRoutingStop', {id});
  },
  async addBrowser() {
    return (
      await invokeJson<{browser: RoutingBrowser | null}>(
        'BrowserRoutingAddBrowser',
        {}
      )
    ).browser;
  },
};

const electronDesktopIntegration: DesktopIntegration = {
  browserRouting: electronBrowserRouting,
  async confirmHandoff(email: string) {
    const out = await window.electron.methodChannel.invoke(
      'invoke-method',
      'ConfirmHandoff',
      JSON.stringify({email})
    );
    return (JSON.parse(out) as {allowed: boolean}).allowed === true;
  },
  async openBrowserLink(url: string) {
    const out = await window.electron.methodChannel.invoke(
      'invoke-method',
      'OpenProxyGridBrowserLink',
      JSON.stringify({url})
    );
    return (JSON.parse(out) as {opened: boolean}).opened === true;
  },
  async diagnoseConnection(url: string) {
    const out = await window.electron.methodChannel.invoke(
      'invoke-method',
      'DiagnoseConnection',
      JSON.stringify({url})
    );
    return (JSON.parse(out) as {reason: string | null}).reason ?? null;
  },
};

main({
  getVpnApi(): VpnApi | undefined {
    if (isOsSupported) {
      return new ElectronVpnApi();
    }
  },
  getUrlInterceptor: () => interceptor,
  getClipboard: () => new ElectronClipboard(),
  getErrorReporter: _ => new ElectronErrorReporter(),
  getUpdater: () => new ElectronUpdater(),
  getVpnServiceInstaller: () => new ElectronVpnInstaller(),
  quitApplication: () => window.electron.methodChannel.send('quit-app'),
  getSecretBackend: () => electronSecretBackend,
  getDesktopIntegration: () => electronDesktopIntegration,
}).catch(console.error);
