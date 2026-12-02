// Copyright 2020 The Outline Authors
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

// Directly import @sentry/electron main process code.
// See: https://docs.sentry.io/platforms/javascript/guides/electron/#webpack-configuration
import {promises as fsPromises} from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as process from 'process';
import * as url from 'url';

import * as net from '@outline/infrastructure/net';
import * as Sentry from '@sentry/electron/main';
import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  Menu,
  MenuItemConstructorOptions,
  nativeImage,
  net as electronNet,
  powerMonitor,
  session,
  shell,
  Tray,
} from 'electron';

import {AppSettingsStore} from './app_settings';
import {
  activeBrowserRoutes,
  handleBrowserRoutingMethod,
  shutdownBrowserRouting,
} from './browser_routing/ipc';
import {lookupIp} from './connectivity';
import {invokeGoMethod} from './go_plugin';
import {GoVpnTunnel} from './go_vpn_tunnel';
import {installRoutingServices, RoutingDaemon} from './routing_service';
import {getSecret, removeSecret, setSecret} from './secret_store';
import {TunnelStore} from './tunnel_store';
import {launchInstaller} from './updates/launch_installer';
import {platformKey} from './updates/manifest';
import {UpdateSettings, Updater, UpdaterConfig} from './updates/updater';
import {closeVpn, establishVpn, onVpnStateChanged} from './vpn_service';
import {VpnTunnel} from './vpn_tunnel';
import {
  StartRequestJson,
  TunnelStatus,
} from '../web/app/outline_server_repository/vpn';
import {
  describeNetError,
  isDiagnosableUrl,
} from '../web/app/proxygrid/network_diagnosis';
import {
  BROWSER_DOWNLOAD_URL,
  OPEN_BROWSER_URL,
  openBrowserLink,
} from '../web/app/proxygrid/open_browser';
import * as errors from '../web/model/errors';

// TODO: can we define these macros in other .d.ts files with default values?
// Build-time macros injected by webpack's DefinePlugin:
//   - SENTRY_DSN is either undefined or a url string
//   - APP_VERSION should always be a string
declare const SENTRY_DSN: string | undefined;
declare const APP_VERSION: string;
//   - UPDATE_CONFIG: signing keys and manifest address for in-app updates (webpack_electron_main.mjs)
declare const UPDATE_CONFIG: UpdaterConfig;

// Run-time environment variables:
const debugMode = process.env.OUTLINE_DEBUG === 'true';

const IS_LINUX = os.platform() === 'linux';
const IS_WINDOWS = os.platform() === 'win32';

// When the app is started from a terminal (or with stdout/stderr piped) and
// the reader goes away (e.g. the terminal is closed), any further console
// output fails with EPIPE. Without a listener, Node turns that into an uncaught
// exception that crashes the main process. EPIPE only means nobody is reading
// our console output anymore, which is harmless, so we ignore it. Any other
// stream error is rethrown.
//
// This is attached to the process streams rather than at individual call sites
// because they are the only common sink: console.* calls across
// client/electron/*.ts and the debug-mode child-process pipes in process.ts
// all write here.
function ignoreBrokenPipe(stream: NodeJS.WriteStream): void {
  stream.on('error', (err: NodeJS.ErrnoException) => {
    if (err.code === 'EPIPE') {
      return;
    }
    throw err;
  });
}
ignoreBrokenPipe(process.stdout);
ignoreBrokenPipe(process.stderr);

if (IS_LINUX) {
  // GPU rendering freezes the UI on some Linux systems (buttons never paint on
  // the first-run screen): https://github.com/OutlineFoundation/outline-apps/issues/2794
  // Must be set before the app's "ready" event.
  app.commandLine.appendSwitch('disable-gpu');
}

// Used for the auto-connect feature. There will be a tunnel in store
// if the user was connected at shutdown.
const tunnelStore = new TunnelStore(app.getPath('userData'));
const appSettings = new AppSettingsStore(app.getPath('userData'));
let updater: Updater | null = null;

// Keep a global reference of the window object, if you don't, the window will
// be closed automatically when the JavaScript object is garbage collected.
let mainWindow: Electron.BrowserWindow | null;
let tray: Tray;

let isAppQuitting = false;
// Default to English strings in case we fail to retrieve them from the renderer process.
let localizedStrings: {[key: string]: string} = {
  'tray-open-window': 'Open',
  'connected-server-state': 'Connected',
  'disconnected-server-state': 'Disconnected',
  quit: 'Quit',
};

const TRAY_ICON_IMAGES = {
  connected: createTrayIconImage('connected.png'),
  disconnected: createTrayIconImage('disconnected.png'),
};

const enum Options {
  AUTOSTART = '--autostart',
}

let currentTunnel: VpnTunnel | undefined;

// Bumped by every stop, so a start that is still resolving the server address can tell that the
// user disconnected in the meantime and back out instead of connecting an untracked tunnel.
let vpnGeneration = 0;

// StartProxying requests run one at a time, so two of them cannot both pass the
// "already connected" check and leave one tunnel orphaned.
let startChain: Promise<unknown> = Promise.resolve();
function serializeStart<T>(fn: () => Promise<T>): Promise<T> {
  const run = startChain.then(fn, fn);
  startChain = run.catch(() => {});
  return run;
}

/**
 * Sentry must be initialized before electron app is ready:
 *   - https://github.com/getsentry/sentry-electron/blob/3.0.7/src/main/ipc.ts#L70
 */
function setupSentry(): void {
  // Use 'typeof(v)' instead of '!!v' here to prevent ReferenceError
  if (typeof SENTRY_DSN !== 'undefined' && typeof APP_VERSION !== 'undefined') {
    // This config makes console (log/info/warn/error - no debug!) output go to breadcrumbs.
    Sentry.init({
      dsn: SENTRY_DSN,
      release: APP_VERSION,
      maxBreadcrumbs: 100,
      debug: debugMode,
    });
  }
}

function setupMenu(): void {
  if (debugMode) {
    Menu.setApplicationMenu(
      Menu.buildFromTemplate([
        {
          label: 'Developer',
          submenu: Menu.buildFromTemplate([
            {role: 'reload'},
            {role: 'forceReload'},
            {role: 'toggleDevTools'},
          ]),
        },
      ])
    );
  } else {
    // Hide standard menu.
    Menu.setApplicationMenu(null);
  }
}

function setupTray(): void {
  tray = new Tray(TRAY_ICON_IMAGES.disconnected);
  // On Linux, the click event is never fired: https://github.com/electron/electron/issues/14941
  tray.on('click', () => {
    mainWindow?.show();
  });
  tray.setToolTip('ProxyGridVPN');
  updateTray(TunnelStatus.DISCONNECTED);
}

function setupWindow(): void {
  // Create the browser window.
  mainWindow = new BrowserWindow({
    width: 432,
    height: 768,
    resizable: false,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      preload: path.join(__dirname, 'preload.js'),
    },
  });

  // Icon is not shown in Ubuntu Dock. It is a recurrent issue happened in Linux:
  //   - https://github.com/electron-userland/electron-builder/issues/2269
  // A workaround is to forcibly set the icon of the main window.
  //
  // This is a workaround because the icon is fixed to 64x64, which might look blurry
  // on higher dpi (>= 200%) settings. Setting it to a higher resolution icon (e.g., 128x128)
  // does not work either because Ubuntu's image resize algorithm is pretty bad, the icon
  // looks too sharp in a regular dpi (100%) setting.
  //
  // The ideal solution would be: either electron-builder supports the app icon; or we add
  // dpi-aware features to this app.
  if (IS_LINUX) {
    mainWindow.setIcon(
      path.join(
        app.getAppPath(),
        'client',
        'electron',
        'icons',
        'png',
        '64x64.png'
      )
    );
  }

  const pathToIndexHtml = path.join(
    app.getAppPath(),
    'client',
    'www',
    'index_electron.html'
  );
  const webAppUrl = new url.URL(`file://${pathToIndexHtml}`);

  // Debug mode, etc.
  const queryParams = new url.URLSearchParams();
  if (debugMode) {
    queryParams.set('debug', 'true');
  }
  queryParams.set('appName', app.getName());
  webAppUrl.search = queryParams.toString();

  const webAppUrlAsString = webAppUrl.toString();

  console.info(`loading web app from ${webAppUrlAsString}`);
  mainWindow.loadURL(webAppUrlAsString);

  mainWindow.on('close', (event: Event) => {
    if (isAppQuitting) {
      // Actually close the window if we are quitting.
      return;
    }
    // Hide instead of close so we don't need to create a new one.
    event.preventDefault();
    mainWindow.hide();
  });

  mainWindow.on('closed', () => {
    // Clear the reference so callers can detect that the window is gone.
    mainWindow = null;
  });
  if (os.platform() === 'win32') {
    // On Windows we hide the app from the taskbar.
    mainWindow.on('minimize', () => {
      mainWindow.hide();
    });
  }

  // TODO: is this the most appropriate event?
  mainWindow.webContents.on('did-finish-load', () => {
    // TODO: refactor channel name and namespace to a constant
    mainWindow.webContents.send(
      'outline-ipc-localization-request',
      Object.keys(localizedStrings)
    );
    interceptShadowsocksLink(process.argv);
  });

  // The client is a single page app - loading any other page means the
  // user clicked on one of the Privacy, Terms, etc., links. These should
  // open in the user's browser.
  mainWindow.webContents.on(
    'will-navigate',
    (event: Electron.Event, url: string) => {
      try {
        const parsed: URL = new URL(url);
        if (parsed.protocol === 'https:') {
          shell.openExternal(url);
        } else {
          console.warn(
            `Refusing to open URL with protocol "${parsed.protocol}"`
          );
        }
      } catch (e) {
        console.warn(`Could not parse URL ${url}:`, e);
      }
      event.preventDefault();
    }
  );
}

function updateTray(status: TunnelStatus) {
  const isConnected = status === TunnelStatus.CONNECTED;
  tray.setImage(
    isConnected ? TRAY_ICON_IMAGES.connected : TRAY_ICON_IMAGES.disconnected
  );
  // Retrieve localized strings, falling back to the pre-populated English default.
  const statusString = isConnected
    ? localizedStrings['connected-server-state']
    : localizedStrings['disconnected-server-state'];
  let menuTemplate = [
    {label: statusString, enabled: false},
    {type: 'separator'} as MenuItemConstructorOptions,
    {
      label: 'Open ProxyGrid Browser',
      click: (): void => void openProxyGridBrowser(),
    },
    {type: 'separator'} as MenuItemConstructorOptions,
    {label: localizedStrings['quit'], click: quitApp},
  ];
  if (IS_LINUX) {
    // Because the click event is never fired on Linux, we need an explicit open option.
    menuTemplate = [
      {
        label: localizedStrings['tray-open-window'],
        click: () => mainWindow.show(),
      },
      ...menuTemplate,
    ];
  }
  tray.setContextMenu(Menu.buildFromTemplate(menuTemplate));
}

// Opens a ProxyGrid Browser link (proxygrid-browser://open or a sign-in handoff link). Returns
// false when ProxyGrid Browser is not installed or the link is not one this app may open.
async function openProxyGridBrowserLink(link: string): Promise<boolean> {
  const result = await openBrowserLink(link, {
    isBrowserInstalled: () =>
      !!app.getApplicationNameForProtocol('proxygrid-browser://'),
    openExternal: target => shell.openExternal(target),
  });
  if (result === 'rejected')
    console.warn('refusing to open a ProxyGrid Browser link');
  return result === 'opened';
}

// The "Open ProxyGrid Browser" tray action: opens the browser, or offers the download page.
async function openProxyGridBrowser() {
  if (await openProxyGridBrowserLink(OPEN_BROWSER_URL)) return;
  const options = {
    type: 'info' as const,
    message: 'ProxyGrid Browser is not installed.',
    detail: `Download it from ${BROWSER_DOWNLOAD_URL}`,
    buttons: ['Download', 'Close'],
    defaultId: 0,
    cancelId: 1,
  };
  const {response} = mainWindow
    ? await dialog.showMessageBox(mainWindow, options)
    : await dialog.showMessageBox(options);
  if (response === 0) await shell.openExternal(BROWSER_DOWNLOAD_URL);
}

// Explains why the renderer could not reach ProxyGrid sign-in or the API: repeats the request
// from the main process, where Chromium reports the specific net::ERR_* code. Returns null if
// the request now succeeds from here too.
async function diagnoseConnection(target: string): Promise<string | null> {
  if (!isDiagnosableUrl(target)) return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10000);
  try {
    await electronNet.fetch(target, {
      method: 'GET',
      signal: controller.signal,
      bypassCustomProtocolHandlers: true,
    });
    return 'the request works from the app itself but was blocked in its window';
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    if (controller.signal.aborted) return describeNetError('ERR_TIMED_OUT');
    const code = /net::(ERR_[A-Z0-9_]+)/.exec(message)?.[1];
    console.warn(
      `connection diagnosis for ${new URL(target).host}: ${message}`
    );
    return code ? describeNetError(code) : message;
  } finally {
    clearTimeout(timer);
  }
}

// Native confirmation for the sign-in handoff. Web content cannot draw or click this dialog.
async function confirmHandoff(email: string): Promise<boolean> {
  mainWindow?.show();
  const options = {
    type: 'question' as const,
    message: `Sign in to ProxyGrid Browser as ${email}?`,
    detail:
      'ProxyGrid Browser asked to sign in with your ProxyGrid account. It gets its own session; ' +
      'your password is not shared. Only allow this if you just started it from ProxyGrid Browser.',
    buttons: ['Allow', 'Cancel'],
    defaultId: 1,
    cancelId: 1,
    noLink: true,
  };
  const {response} = mainWindow
    ? await dialog.showMessageBox(mainWindow, options)
    : await dialog.showMessageBox(options);
  return response === 0;
}

function createTrayIconImage(imageName: string) {
  const image = nativeImage.createFromPath(
    path.join(app.getAppPath(), 'client', 'resources', 'tray', imageName)
  );
  if (image.isEmpty()) {
    throw new Error(`cannot find ${imageName} tray icon image`);
  }
  return image;
}

// Signals that the app is quitting and quits the app. This is necessary because we override the
// window 'close' event to support minimizing to the system tray.
async function quitApp() {
  isAppQuitting = true;
  await shutdownBrowserRouting().catch(console.error);
  await stopVpn();
  app.quit();
}

function interceptShadowsocksLink(argv: string[]) {
  if (argv.length > 1) {
    const protocols = ['ss://', 'ssconf://', 'proxygridvpn://'];
    let url = argv[1];
    for (const protocol of protocols) {
      if (url.startsWith(protocol)) {
        if (mainWindow) {
          // The system adds a trailing slash to the intercepted URL (before the fragment).
          // Remove it before sending to the UI.
          url = `${protocol}${url
            .substring(protocol.length)
            .replace(/\/$/g, '')}`;
          // TODO: refactor channel name and namespace to a constant
          mainWindow.webContents.send('outline-ipc-add-server', url);
        } else {
          console.error('called with URL but mainWindow not open');
        }
      }
    }
  }
}

// Set the app to launch at startup to connect automatically in case of a shutdown while
// proxying.
async function setupAutoLaunch(request: StartRequestJson): Promise<void> {
  try {
    await tunnelStore.save(request);
    if (IS_WINDOWS) {
      app.setLoginItemSettings({openAtLogin: true, args: [Options.AUTOSTART]});
    }
    // TODO(linux): support auto-launch on Debian. First check whether the Go
    // backend service already restores the tunnel on reboot — if so, no
    // Electron-side auto-launch hook is needed.
  } catch (e) {
    console.error(`Failed to set up auto-launch: ${e.message}`);
  }
}

async function tearDownAutoLaunch() {
  try {
    if (IS_WINDOWS) {
      app.setLoginItemSettings({openAtLogin: false});
    }
    await tunnelStore.clear();
  } catch (e) {
    console.error(`Failed to tear down auto-launch: ${e.message}`);
  }
}

// Factory function to create a VPNTunnel instance backed by a network stack
// specified at build time.
async function createVpnTunnel(
  request: StartRequestJson,
  isAutoConnect: boolean
): Promise<VpnTunnel> {
  // We must convert the host from a potential "hostname" to an "IP" address
  // because startVpn will add a routing table entry that prefixed with this
  // host (e.g. "<host>/32"), therefore <host> must be an IP address.
  // TODO: make sure we resolve it in the native code
  const {host} = net.splitHostPort(request.firstHop);
  if (!host) {
    throw new errors.IllegalServerConfiguration('host is missing');
  }
  const hostIp = await lookupIp(host);
  const routing = new RoutingDaemon(hostIp || '', isAutoConnect);
  const tunnel = new GoVpnTunnel(routing, request.id, request.client);
  routing.onNetworkChange = tunnel.networkChanged.bind(tunnel);
  return tunnel;
}

// Invoked by both the start-proxying event handler and auto-connect.
async function startVpn(request: StartRequestJson, isAutoConnect: boolean) {
  console.debug('startVpn called with request ', JSON.stringify(request));

  if (IS_LINUX) {
    await establishVpn(request);
    return;
  }

  if (currentTunnel) {
    throw new Error('already connected');
  }

  const generation = vpnGeneration;
  const tunnel = await createVpnTunnel(request, isAutoConnect);
  if (generation !== vpnGeneration) {
    throw new Error('connection attempt cancelled by disconnect');
  }
  if (currentTunnel) {
    throw new Error('already connected');
  }
  currentTunnel = tunnel;
  if (debugMode) {
    currentTunnel.enableDebugMode();
  }

  currentTunnel.onceDisconnected
    .then(() => {
      console.log(`disconnected from ${request.id}`);
      currentTunnel = undefined;
      setUiTunnelStatus(TunnelStatus.DISCONNECTED, request.id);
    })
    .catch(e => {
      console.error(`failed to disconnect from ${request.id}:`, e);
      throw e;
    });

  currentTunnel.onReconnecting(() => {
    console.log(`reconnecting to ${request.id}`);
    setUiTunnelStatus(TunnelStatus.RECONNECTING, request.id);
  });

  currentTunnel.onReconnected(() => {
    console.log(`reconnected to ${request.id}`);
    setUiTunnelStatus(TunnelStatus.CONNECTED, request.id);
  });

  // Don't check connectivity on boot: if the key was revoked or network connectivity is not ready,
  // we want the system to stay "connected" so that traffic doesn't leak.
  await currentTunnel.connect(!isAutoConnect);
  setUiTunnelStatus(TunnelStatus.CONNECTED, request.id);
}

// Invoked by both the stop-proxying event and quit handler.
async function stopVpn() {
  vpnGeneration++;
  if (IS_LINUX) {
    await Promise.all([closeVpn(), tearDownAutoLaunch()]);
    return;
  }

  if (!currentTunnel) {
    return;
  }

  const onceDisconnected = currentTunnel.onceDisconnected;
  void currentTunnel.disconnect();
  await tearDownAutoLaunch();
  await onceDisconnected;
}

function setUiTunnelStatus(status: TunnelStatus, tunnelId: string) {
  // TODO: refactor channel name and namespace to a constant
  const event = 'outline-ipc-proxy-status';
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(event, tunnelId, status);
  } else {
    console.warn(`received ${event} event but no mainWindow to notify`);
  }
  updateTray(status);
}

// In-app updates: a signed manifest, a verified download, and the official installer started only
// when the user clicks Install (after a warning if the VPN or Browser Routing is active).
async function setupUpdater() {
  const updatesSession = session.fromPartition('proxygrid-updates'); // no cookies, no cache sharing
  updater = new Updater({
    config: UPDATE_CONFIG,
    currentVersion: app.getVersion(),
    platform: platformKey(process.platform, process.arch),
    dir: path.join(app.getPath('userData'), 'updates'),
    legacyAutoCheck: (await appSettings.load()).autoUpdate,
    fetch: (u, init) =>
      updatesSession.fetch(u, {...init, cache: 'no-store', redirect: 'follow'}),
    freeBytes: async dir => {
      try {
        // fs.statfs: Node 18.15+ (Electron); not in this repo's @types/node.
        const st = await (
          fsPromises as unknown as {
            statfs(p: string): Promise<{bavail: number; bsize: number}>;
          }
        ).statfs(dir);
        return st.bavail * st.bsize;
      } catch {
        return null;
      }
    },
    prepareForInstall: async () => {
      // Keep "reconnect at start" if the VPN was connected, so the new version reconnects the
      // same way it does after a restart. Routes are never restarted automatically.
      const request = await tunnelStore
        .load()
        .catch((): StartRequestJson | undefined => undefined);
      await shutdownBrowserRouting().catch(console.error);
      await stopVpn();
      if (request) await tunnelStore.save(request);
    },
    installDidNotStart: () => tunnelStore.clear(),
    launchInstaller,
    quit: () => {
      // Not quitApp(): that would forget the reconnect marker kept above.
      isAppQuitting = true;
      app.quit();
    },
    onChange: state => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send(
          'outline-ipc-updates-state',
          JSON.stringify(state)
        );
      }
    },
  });
  await updater.init();
  powerMonitor.on('resume', () => updater?.onResume());
  if (!debugMode) updater.start();
}

function updatesContext() {
  return {
    state: updater?.current ?? null,
    vpnConnected: !!currentTunnel,
    browserRoutes: activeBrowserRoutes(),
  };
}

function main() {
  setupSentry();

  if (!app.requestSingleInstanceLock()) {
    console.log('another instance is running - exiting');
    app.quit();
  }

  app.setAsDefaultProtocolClient('ss');
  app.setAsDefaultProtocolClient('ssconf');
  app.setAsDefaultProtocolClient('proxygridvpn');

  // This method will be called when Electron has finished
  // initialization and is ready to create browser windows.
  // Some APIs can only be used after this event occurs.
  app.on('ready', async () => {
    // To clearly identify app restarts in Sentry.
    console.info('ProxyGridVPN is starting');

    setupMenu();
    setupTray();
    // TODO(fortuna): Start the app with the window hidden on auto-start?
    setupWindow();

    if (IS_LINUX) {
      await onVpnStateChanged(setUiTunnelStatus);
    }

    let requestAtShutdown: StartRequestJson | undefined;
    try {
      requestAtShutdown = await tunnelStore.load();
    } catch (e) {
      // No tunnel at shutdown, or failure - either way, no need to start.
      // TODO: Instead of quitting, how about creating the system tray icon?
      console.warn('Could not load active tunnel: ', e);
      await tunnelStore.clear();
    }
    if (requestAtShutdown) {
      console.info(
        `was connected at shutdown, reconnecting to ${requestAtShutdown.id}`
      );
      setUiTunnelStatus(TunnelStatus.RECONNECTING, requestAtShutdown.id);
      try {
        await serializeStart(() => startVpn(requestAtShutdown, true));
        console.log(`reconnected to ${requestAtShutdown.id}`);
      } catch (e) {
        console.error(`could not reconnect: ${e.name} (${e.message})`);
      }
    }

    await setupUpdater().catch(e =>
      console.error('could not set up in-app updates', e)
    );
  });

  app.on('second-instance', (event: Event, argv: string[]) => {
    interceptShadowsocksLink(argv);
    // Someone tried to run a second instance, we should focus our window.
    mainWindow?.show();
  });

  app.on('activate', () => {
    // On OS X it's common to re-create a window in the app when the
    // dock icon is clicked and there are no other windows open.
    mainWindow?.show();
  });

  // This event fires whenever the app's window receives focus.
  app.on('browser-window-focus', () => {
    // TODO: refactor channel name and namespace to a constant
    mainWindow?.webContents.send('outline-ipc-push-clipboard');
  });

  // This IPC handler allows the renderer process to call functions exposed by the backend.
  // It takes two arguments:
  //   - method: The name of the method to call.
  //   - params: A string representing the input data to the function.
  //
  // The handler returns the output string from the Go function if successful.
  // Both the input string and output string need to be interpreted by the renderer process according
  // to the specific API being called.
  // If the function encounters an error, it throws an Error that can be parsed by the `PlatformError`.
  ipcMain.handle(
    'outline-ipc-invoke-method',
    async (_, method: string, params: string): Promise<string> => {
      // TODO(fortuna): move all other IPCs here.
      switch (method) {
        case 'StartProxying': {
          // Connects to a proxy server specified by a config.
          //
          // If any issues occur, an Error will be thrown, which you can try-catch around
          // `ipcRenderer.invoke`. But you should avoid depending on the specific error type.
          // Instead, you should use its message property (which would probably be a JSON representation
          // of a PlatformError). See https://github.com/electron/electron/issues/24427.
          //
          // TODO: refactor channel name and namespace to a constant
          const request = JSON.parse(params) as StartRequestJson;
          return await serializeStart(async () => {
            // TODO: Rather than first disconnecting, implement a more efficient switchover (as well as
            //       being faster, this would help prevent traffic leaks - the Cordova clients already do
            //       this).
            if (currentTunnel) {
              console.log('disconnecting from current server...');
              const onceDisconnected = currentTunnel.onceDisconnected;
              void currentTunnel.disconnect();
              await onceDisconnected;
            }

            console.log(`connecting to ${request.name} (${request.id})...`);

            try {
              await startVpn(request, false);
              console.log(`connected to ${request.name} (${request.id})`);
              await setupAutoLaunch(request);
              // Auto-connect requires IPs; the hostname in here has already been resolved (see above).
              tunnelStore.save(request).catch(() => {
                console.error('Failed to store tunnel.');
              });
            } catch (e) {
              console.error('could not connect:', e);
              // Clean up the state. Starts are serialized, so currentTunnel is this attempt's.
              // No need to await: stopVpn might throw another error, which can be ignored.
              void stopVpn();
              throw e;
            }
            return '';
          });
        }

        case 'ConfirmHandoff': {
          const {email} = JSON.parse(params) as {email: string};
          if (typeof email !== 'string' || !email || email.length > 320) {
            return JSON.stringify({allowed: false});
          }
          return JSON.stringify({allowed: await confirmHandoff(email)});
        }

        case 'OpenProxyGridBrowserLink': {
          const {url: link} = JSON.parse(params) as {url: string};
          return JSON.stringify({
            opened:
              typeof link === 'string' &&
              (await openProxyGridBrowserLink(link)),
          });
        }

        case 'DiagnoseConnection': {
          const {url: target} = JSON.parse(params) as {url: string};
          return JSON.stringify({
            reason:
              typeof target === 'string'
                ? await diagnoseConnection(target)
                : null,
          });
        }

        case 'SecretGet': {
          const {name} = JSON.parse(params) as {name: string};
          return JSON.stringify({value: await getSecret(name)});
        }

        case 'SecretSet': {
          const {name, value} = JSON.parse(params) as {
            name: string;
            value: string;
          };
          await setSecret(name, value);
          return '';
        }

        case 'SecretRemove': {
          const {name} = JSON.parse(params) as {name: string};
          await removeSecret(name);
          return '';
        }

        case 'UpdatesGet':
          return JSON.stringify(updatesContext());

        case 'UpdatesCheck':
          await updater?.check();
          return JSON.stringify(updatesContext());

        case 'UpdatesDownload':
          void updater?.download();
          return '';

        case 'UpdatesInstall':
          // The UI has shown the disconnect warning (UpdatesGet tells it whether one is needed).
          await updater?.install();
          return JSON.stringify(updatesContext());

        case 'UpdatesSnooze': {
          const {version} = JSON.parse(params) as {version: string};
          if (typeof version === 'string') await updater?.snooze(version);
          return '';
        }

        case 'UpdatesSetSettings': {
          const patch = JSON.parse(params) as Partial<UpdateSettings>;
          await updater?.setSettings(patch);
          return '';
        }

        case 'UpdatesOpenInstaller':
          await updater?.openInstaller();
          return '';

        case 'UpdatesRetry':
          await updater?.retryAfterUnfinished();
          return '';

        case 'UpdatesDismiss':
          updater?.dismissNotices();
          return '';

        case 'StopProxying':
          // Disconnects from the current server, if any.
          // TODO: refactor channel name and namespace to a constant
          await stopVpn();
          return '';

        default: {
          const routed = await handleBrowserRoutingMethod(method, params);
          if (routed !== undefined) return routed;
          return await invokeGoMethod(method, params);
        }
      }
    }
  );

  // Install backend services and return the error code
  // TODO: refactor channel name and namespace to a constant
  ipcMain.handle('outline-ipc-install-outline-services', async () => {
    // catch custom errors (even simple as numbers) does not work for ipcRenderer:
    // https://github.com/electron/electron/issues/24427
    try {
      await installRoutingServices();
      return errors.ErrorCode.NO_ERROR;
    } catch (e) {
      if (typeof e === 'number') {
        return e;
      }
      return errors.ErrorCode.UNEXPECTED;
    }
  });

  // TODO: refactor channel name and namespace to a constant
  ipcMain.on('outline-ipc-quit-app', quitApp);

  // TODO: refactor channel name and namespace to a constant
  ipcMain.on(
    'outline-ipc-localization-response',
    (_, localizationResult: {[key: string]: string}) => {
      if (localizationResult) {
        localizedStrings = localizationResult;
      }
      updateTray(TunnelStatus.DISCONNECTED);
    }
  );
}

main();
