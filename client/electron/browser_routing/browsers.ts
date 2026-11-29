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
 * Browser detection and the launch settings for managed Browser Routing sessions.
 *
 * A managed session is always a new browser instance with its own, new profile directory. It
 * never touches the user's existing profiles or running windows. Every setting here exists to keep
 * the session's traffic on its gateway: remote DNS through SOCKS5, no QUIC, WebRTC only through
 * the proxy, no prediction or prefetch, and no direct fallback.
 *
 * This module has no Electron dependency, so the CI network tests use it as is.
 */

import {execFileSync} from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

export type BrowserKind = 'chromium' | 'firefox';

export interface BrowserInfo {
  /** Stable id: chrome, coccoc, edge, brave, chromium, vivaldi, firefox, or custom-<n>. */
  id: string;
  name: string;
  kind: BrowserKind;
  /** Absolute path of the browser executable. */
  path: string;
  /** Added by the user (chosen executable). */
  custom?: boolean;
}

interface Candidate {
  id: string;
  name: string;
  kind: BrowserKind;
  win?: string[];
  winAppPath?: string;
  mac?: string[];
  linux?: string[];
}

const CANDIDATES: Candidate[] = [
  {
    id: 'chrome',
    name: 'Google Chrome',
    kind: 'chromium',
    win: [
      '%ProgramFiles%\\Google\\Chrome\\Application\\chrome.exe',
      '%ProgramFiles(x86)%\\Google\\Chrome\\Application\\chrome.exe',
      '%LocalAppData%\\Google\\Chrome\\Application\\chrome.exe',
    ],
    winAppPath: 'chrome.exe',
    mac: ['Google Chrome.app/Contents/MacOS/Google Chrome'],
    linux: ['google-chrome', 'google-chrome-stable'],
  },
  {
    // Cốc Cốc (Chromium based). Windows installs per user or per machine as
    // ...\CocCoc\Browser\Application\browser.exe; macOS as CocCoc.app.
    id: 'coccoc',
    name: 'Cốc Cốc',
    kind: 'chromium',
    win: [
      '%LocalAppData%\\CocCoc\\Browser\\Application\\browser.exe',
      '%ProgramFiles%\\CocCoc\\Browser\\Application\\browser.exe',
      '%ProgramFiles(x86)%\\CocCoc\\Browser\\Application\\browser.exe',
    ],
    mac: [
      'CocCoc.app/Contents/MacOS/CocCoc',
      'Cốc Cốc.app/Contents/MacOS/CocCoc',
    ],
    linux: ['coccoc-browser', 'coccoc'],
  },
  {
    id: 'edge',
    name: 'Microsoft Edge',
    kind: 'chromium',
    win: [
      '%ProgramFiles(x86)%\\Microsoft\\Edge\\Application\\msedge.exe',
      '%ProgramFiles%\\Microsoft\\Edge\\Application\\msedge.exe',
    ],
    winAppPath: 'msedge.exe',
    mac: ['Microsoft Edge.app/Contents/MacOS/Microsoft Edge'],
    linux: ['microsoft-edge', 'microsoft-edge-stable'],
  },
  {
    id: 'brave',
    name: 'Brave',
    kind: 'chromium',
    win: [
      '%ProgramFiles%\\BraveSoftware\\Brave-Browser\\Application\\brave.exe',
      '%ProgramFiles(x86)%\\BraveSoftware\\Brave-Browser\\Application\\brave.exe',
      '%LocalAppData%\\BraveSoftware\\Brave-Browser\\Application\\brave.exe',
    ],
    winAppPath: 'brave.exe',
    mac: ['Brave Browser.app/Contents/MacOS/Brave Browser'],
    linux: ['brave-browser', 'brave'],
  },
  {
    id: 'vivaldi',
    name: 'Vivaldi',
    kind: 'chromium',
    win: [
      '%LocalAppData%\\Vivaldi\\Application\\vivaldi.exe',
      '%ProgramFiles%\\Vivaldi\\Application\\vivaldi.exe',
    ],
    mac: ['Vivaldi.app/Contents/MacOS/Vivaldi'],
    linux: ['vivaldi', 'vivaldi-stable'],
  },
  {
    id: 'chromium',
    name: 'Chromium',
    kind: 'chromium',
    win: ['%LocalAppData%\\Chromium\\Application\\chrome.exe'],
    mac: ['Chromium.app/Contents/MacOS/Chromium'],
    linux: ['chromium', 'chromium-browser'],
  },
  {
    id: 'firefox',
    name: 'Firefox',
    kind: 'firefox',
    win: [
      '%ProgramFiles%\\Mozilla Firefox\\firefox.exe',
      '%ProgramFiles(x86)%\\Mozilla Firefox\\firefox.exe',
    ],
    winAppPath: 'firefox.exe',
    mac: ['Firefox.app/Contents/MacOS/firefox'],
    linux: ['firefox'],
  },
];

function expandWindowsVars(p: string, env: NodeJS.ProcessEnv): string | null {
  let missing = false;
  const out = p.replace(/%([^%]+)%/g, (_, name: string) => {
    const key = Object.keys(env).find(
      k => k.toLowerCase() === name.toLowerCase()
    );
    const v = key ? env[key] : undefined;
    if (!v) missing = true;
    return v ?? '';
  });
  return missing ? null : out;
}

function windowsAppPath(exe: string): string | null {
  for (const hive of ['HKLM', 'HKCU']) {
    try {
      const out = execFileSync(
        'reg',
        [
          'query',
          `${hive}\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\${exe}`,
          '/ve',
        ],
        {encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000}
      );
      const m = /REG_(?:EXPAND_)?SZ\s+(.+)$/m.exec(out);
      if (m) return m[1].trim().replace(/^"|"$/g, '');
    } catch {
      // Not registered in this hive.
    }
  }
  return null;
}

function isExecutable(p: string): boolean {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function which(name: string, env: NodeJS.ProcessEnv): string | null {
  for (const dir of (env.PATH ?? '').split(path.delimiter)) {
    if (!dir) continue;
    const p = path.join(dir, name);
    try {
      fs.accessSync(p, fs.constants.X_OK);
      if (fs.statSync(p).isFile()) return fs.realpathSync(p);
    } catch {
      // Not here.
    }
  }
  return null;
}

/** Finds the supported browsers installed on this machine. */
export function detectBrowsers(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env
): BrowserInfo[] {
  const found: BrowserInfo[] = [];
  for (const c of CANDIDATES) {
    let exe: string | null = null;
    if (platform === 'win32') {
      for (const p of c.win ?? []) {
        const full = expandWindowsVars(p, env);
        if (full && isExecutable(full)) {
          exe = full;
          break;
        }
      }
      if (!exe && c.winAppPath) {
        const p = windowsAppPath(c.winAppPath);
        if (p && isExecutable(p)) exe = p;
      }
    } else if (platform === 'darwin') {
      const roots = ['/Applications', path.join(os.homedir(), 'Applications')];
      for (const root of roots) {
        for (const rel of c.mac ?? []) {
          const full = path.join(root, rel);
          if (isExecutable(full)) {
            exe = full;
            break;
          }
        }
        if (exe) break;
      }
    } else {
      for (const name of c.linux ?? []) {
        exe = which(name, env);
        if (exe) break;
      }
    }
    if (!exe && platform === 'darwin' && c.id === 'coccoc')
      exe = findMacApp(/c[oố]c\s*c[oố]c/i);
    if (exe) found.push({id: c.id, name: c.name, kind: c.kind, path: exe});
  }
  return found;
}

/** Finds an app bundle in /Applications whose name matches, and returns its executable. */
function findMacApp(name: RegExp): string | null {
  for (const root of [
    '/Applications',
    path.join(os.homedir(), 'Applications'),
  ]) {
    let entries: string[] = [];
    try {
      entries = fs.readdirSync(root);
    } catch {
      continue;
    }
    for (const e of entries) {
      if (!e.endsWith('.app') || !name.test(e.normalize('NFC'))) continue;
      try {
        const plist = fs.readFileSync(
          path.join(root, e, 'Contents', 'Info.plist'),
          'utf8'
        );
        const m =
          /<key>CFBundleExecutable<\/key>\s*<string>([^<]+)<\/string>/.exec(
            plist
          );
        const exe = m && path.join(root, e, 'Contents', 'MacOS', m[1]);
        if (exe && isExecutable(exe)) return exe;
      } catch {
        // Binary plist or unreadable: skip.
      }
    }
  }
  return null;
}

/** The kind of a browser executable the user chose (Firefox family or Chromium family). */
export function kindOfExecutable(file: string): BrowserKind {
  return /firefox|librewolf|waterfox|floorp/i.test(path.basename(file))
    ? 'firefox'
    : 'chromium';
}

/** Options for a managed launch. */
export interface LaunchOptions {
  /** The session's gateway port on 127.0.0.1. */
  port: number;
  /** The new, empty profile directory for this session. */
  profileDir: string;
  /** Page to open first. */
  startUrl?: string;
  /**
   * Map every host name to "not found" in Chromium's own resolver, so nothing can be resolved
   * locally (all names go to the proxy). On by default; see docs/browser-routing.md.
   */
  blockLocalDns?: boolean;
  /** Extra arguments, for tests only (for example --headless). */
  extraArgs?: string[];
}

/** The command-line flags for a managed Chromium-based session. */
export function chromiumArgs(opts: LaunchOptions): string[] {
  const args = [
    `--user-data-dir=${opts.profileDir}`,
    `--proxy-server=socks5://127.0.0.1:${opts.port}`,
    // Chromium bypasses the proxy for loopback by default; "<-loopback>" removes that rule, so
    // even localhost goes to the gateway (which refuses it).
    '--proxy-bypass-list=<-loopback>',
    '--disable-quic',
    '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
    '--webrtc-ip-handling-policy=disable_non_proxied_udp',
    '--disable-features=NetworkPrediction,DnsOverHttps,AsyncDns',
    '--dns-prefetch-disable',
    '--disable-domain-reliability',
    '--disable-breakpad',
    '--no-first-run',
    '--no-default-browser-check',
    '--no-pings',
  ];
  if (opts.blockLocalDns !== false) {
    args.push('--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1');
  }
  args.push(...(opts.extraArgs ?? []));
  if (opts.startUrl) args.push(opts.startUrl);
  return args;
}

/** Preferences for a managed Firefox profile (user.js), as [name, value] pairs. */
export function firefoxPrefs(
  port: number
): Array<[string, string | number | boolean]> {
  return [
    ['network.proxy.type', 1],
    ['network.proxy.socks', '127.0.0.1'],
    ['network.proxy.socks_port', port],
    ['network.proxy.socks_version', 5],
    ['network.proxy.socks_remote_dns', true],
    ['network.proxy.no_proxies_on', ''],
    ['network.proxy.allow_hijacking_localhost', true],
    ['network.proxy.failover_direct', false],
    ['network.proxy.share_proxy_settings', false],
    ['network.proxy.http', ''],
    ['network.proxy.ssl', ''],
    // No DNS outside the proxy: TRR (DoH) off, so names only resolve through SOCKS5.
    ['network.trr.mode', 5],
    ['network.dns.disablePrefetch', true],
    ['network.dns.disablePrefetchFromHTTPS', true],
    ['network.prefetch-next', false],
    ['network.predictor.enabled', false],
    ['network.http.speculative-parallel-limit', 0],
    ['network.http.http3.enable', false],
    ['media.peerconnection.ice.proxy_only_if_behind_proxy', true],
    ['media.peerconnection.ice.default_address_only', true],
    ['media.peerconnection.ice.no_host', true],
    ['browser.shell.checkDefaultBrowser', false],
    ['browser.aboutwelcome.enabled', false],
    ['datareporting.policy.dataSubmissionEnabled', false],
    ['toolkit.telemetry.reportingpolicy.firstRun', false],
    ['app.normandy.enabled', false],
    ['captivedetect.canonicalURL', ''],
    ['network.captive-portal-service.enabled', false],
    ['network.connectivity-service.enabled', false],
  ];
}

/** Renders Firefox prefs as user.js. */
export function firefoxUserJs(port: number): string {
  return (
    firefoxPrefs(port)
      .map(([k, v]) => `user_pref(${JSON.stringify(k)}, ${JSON.stringify(v)});`)
      .join('\n') + '\n'
  );
}

/** Writes the profile files a browser needs before its first launch. */
export function prepareProfile(
  browser: BrowserInfo,
  opts: LaunchOptions
): void {
  fs.mkdirSync(opts.profileDir, {recursive: true, mode: 0o700});
  if (browser.kind === 'firefox') {
    fs.writeFileSync(
      path.join(opts.profileDir, 'user.js'),
      firefoxUserJs(opts.port),
      {mode: 0o600}
    );
  }
}

/** The arguments for launching a managed session of this browser. */
export function launchArgs(
  browser: BrowserInfo,
  opts: LaunchOptions
): string[] {
  if (browser.kind === 'firefox') {
    const args = ['-no-remote', '-new-instance', '-profile', opts.profileDir];
    args.push(...(opts.extraArgs ?? []));
    if (opts.startUrl) args.push(opts.startUrl);
    return args;
  }
  return chromiumArgs(opts);
}
