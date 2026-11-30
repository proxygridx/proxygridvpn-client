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

/// <reference types='cordova'/>
/// <reference types='../types/webintents.d.ts'/>

import '@babel/polyfill';
import 'web-animations-js/web-animations-next-lite.min.js';
import '@webcomponents/webcomponentsjs/webcomponents-bundle.js';
import {setRootPath} from '@polymer/polymer/lib/utils/settings.js';
setRootPath(
  location.pathname.substring(0, location.pathname.lastIndexOf('/') + 1)
);

import {AbstractClipboard} from './clipboard';
import {EnvironmentVariables} from './environment';
import {main} from './main';
import {installDefaultMethodChannel, MethodChannel} from './method_channel';
import {VpnApi} from './outline_server_repository/vpn';
import {CordovaVpnApi} from './outline_server_repository/vpn.cordova';
import {OutlinePlatform} from './platform';
import {OUTLINE_PLUGIN_NAME, pluginExec} from './plugin.cordova';
import {ProxyGridApi} from './proxygrid/api';
import {nativeApiFetch, NativeResponse} from './proxygrid/native_fetch';
import {SecretBackend} from './secure_storage';
import {AbstractUpdater} from './updater';
import * as interceptors from './url_interceptor';
import {NoOpVpnInstaller, VpnInstaller} from './vpn_installer';
import {SentryErrorReporter, Tags} from '../shared/error_reporter';

const hasDeviceSupport = cordova.platformId !== 'browser';

// Pushes a clipboard event whenever the app is brought to the foreground.
class CordovaClipboard extends AbstractClipboard {
  getContents() {
    return new Promise<string>((resolve, reject) => {
      cordova.plugins.clipboard.paste(resolve, reject);
    });
  }
}

// Adds reports from the (native) Cordova plugin.
class CordovaErrorReporter extends SentryErrorReporter {
  constructor(appVersion: string, dsn: string, tags: Tags) {
    super(appVersion, dsn, tags);
    // Initializes the error reporting framework with the supplied credentials.
    // TODO(fortuna): This is an Promise that is not waited for and can cause a race condition.
    // We should fix it with an async factory function for the Reporter.
    // Without a DSN (ProxyGridVPN builds have none) native crash reporting is never started.
    if (dsn) {
      pluginExec<void>('initializeErrorReporting', dsn).catch(console.error);
    }
  }

  async sendFeedback(
    message: string,
    feedbackCategory: string,
    userEmail?: string
  ): Promise<string> {
    const eventId = await super.sendFeedback(
      message,
      feedbackCategory,
      userEmail
    );
    // Sends previously captured logs and events to the error reporting framework.
    // Associates the report to the provided unique identifier.
    await pluginExec<void>('reportEvents', eventId);
    return eventId;
  }
}

class CordovaMethodChannel implements MethodChannel {
  async invokeMethod(methodName: string, params: string): Promise<string> {
    try {
      return await pluginExec('invokeMethod', methodName, params);
    } catch (e) {
      console.debug('invokeMethod failed', methodName, e);
      throw e;
    }
  }
}

// This class should only be instantiated after Cordova fires the deviceready event.
class CordovaPlatform implements OutlinePlatform {
  getVpnApi(): VpnApi | undefined {
    if (hasDeviceSupport) {
      return new CordovaVpnApi();
    }
    return undefined;
  }

  getUrlInterceptor() {
    if (cordova.platformId === 'ios') {
      return new interceptors.AppleUrlInterceptor(appleLaunchUrl);
    } else if (cordova.platformId === 'android') {
      return new interceptors.AndroidUrlInterceptor();
    }
    console.warn('no intent interceptor available');
    return new interceptors.UrlInterceptor();
  }

  getClipboard() {
    return new CordovaClipboard();
  }

  getErrorReporter(env: EnvironmentVariables) {
    const sharedTags = {'build.number': env.APP_BUILD_NUMBER};
    return hasDeviceSupport
      ? new CordovaErrorReporter(
          env.APP_VERSION,
          env.SENTRY_DSN || '',
          sharedTags
        )
      : new SentryErrorReporter(
          env.APP_VERSION,
          env.SENTRY_DSN || '',
          sharedTags
        );
  }

  getUpdater() {
    return new AbstractUpdater();
  }

  getVpnServiceInstaller(): VpnInstaller {
    return new NoOpVpnInstaller();
  }

  getApiFetch(): typeof fetch | undefined {
    return isApplePlatform() ? appleApiFetch() : undefined;
  }

  getSecretBackend(): SecretBackend | undefined {
    if (!hasDeviceSupport) {
      return undefined;
    }
    return {
      get: async (name: string) =>
        (await pluginExec<string | null>('secretGet', name)) ?? null,
      set: (name: string, value: string) =>
        pluginExec<void>('secretSet', name, value),
      remove: (name: string) => pluginExec<void>('secretRemove', name),
    };
  }

  quitApplication() {
    // Only used in macOS because menu bar apps provide no alternative way of quitting.
    cordova.exec(
      () => {},
      () => {},
      OUTLINE_PLUGIN_NAME,
      'quitApplication',
      []
    );
  }
}

// cordova-ios call a global function with this signature when a URL is
// intercepted. We handle URL interceptions with an intent interceptor; however,
// when the app is launched via URL our start up sequence misses the call due to
// a race. Define the function temporarily here, and set a global variable.
let appleLaunchUrl: string;
window.handleOpenURL = (url: string) => {
  appleLaunchUrl = url;
};

function isApplePlatform() {
  return cordova.platformId === 'ios' || cordova.platformId === 'osx';
}

// ProxyGrid API requests through the plugin's native HTTP (only https://api.proxygrid.net).
function appleApiFetch(): typeof fetch {
  return nativeApiFetch((method, url, headers, body) =>
    pluginExec<NativeResponse>('apiRequest', method, url, headers, body)
  );
}

// CI only (the iOS Simulator job launches the app with -pgSelfTest): proves that ProxyGrid API
// requests go through the native path, and shows what the page's own fetch gets. Unauthenticated
// requests only; the report goes to a file in the app's own Documents folder.
async function runSelfTestIfRequested() {
  if (!isApplePlatform()) return;
  try {
    if (!(await pluginExec<string>('selfTestRequested'))) return;
  } catch {
    return;
  }
  const out: Record<string, unknown> = {origin: location.origin};
  const native = appleApiFetch();
  const base = 'https://api.proxygrid.net';
  try {
    const pricing = await new ProxyGridApi(
      async () => null,
      base,
      native
    ).publicPricing();
    out.apiClientPricing = typeof pricing?.currency === 'string';
  } catch (e) {
    out.apiClientPricingError = String(e);
  }
  try {
    const r = await native(`${base}/public/pricing`);
    out.pricingStatus = r.status;
  } catch (e) {
    out.pricingError = String(e);
  }
  try {
    const r = await native(`${base}/vpn/status`, {
      headers: {Authorization: 'Bearer invalid'},
    });
    out.statusStatus = r.status;
  } catch (e) {
    out.statusError = String(e);
  }
  try {
    const r = await fetch(`${base}/vpn/status`, {
      headers: {Authorization: 'Bearer invalid'},
    });
    out.webviewFetchStatus = r.status;
  } catch (e) {
    out.webviewFetchError = String(e);
  }
  try {
    await pluginExec<void>(
      'apiRequest',
      'GET',
      'https://example.com/',
      {},
      null
    );
    out.otherHostRefused = false;
  } catch {
    out.otherHostRefused = true;
  }
  await pluginExec<void>('selfTestReport', JSON.stringify(out)).catch(() => {});
}

// https://cordova.apache.org/docs/en/latest/cordova/events/events.html#deviceready
document.addEventListener('deviceready', async () => {
  installDefaultMethodChannel(new CordovaMethodChannel());
  void runSelfTestIfRequested();
  try {
    await main(new CordovaPlatform());
  } catch (e) {
    console.error('main() failed: ', e);
  }
});
