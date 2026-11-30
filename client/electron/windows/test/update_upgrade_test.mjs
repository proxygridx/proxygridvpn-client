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

// Real in-app upgrade test (Windows CI runner only; never on a developer machine). Both builds
// embed an ephemeral TEST public key generated in the CI job; production keys are never used.
//
// 1. Install N; seed servers/keys, an account session, the installation ID, Browser Routing
//    settings and a custom browser.
// 2. A local server serves test-key-signed manifests and the N+1 installer (with HTTP Range).
//    Checks: wrong arch not offered; bad signature rejected; replayed (older) manifest rejected;
//    the notice appears and Remind me later hides it; a corrupted installer is rejected and never
//    run; an interrupted download resumes with Range.
// 3. Install from Settings → Updates through the in-app confirmation: the official installer runs
//    silently, N+1 starts and recognizes the update; all seeded data is unchanged; the service and
//    the TAP adapter are healthy; nothing is offered on the latest version.
// 4. An unfinished update shows "The update didn't finish" with Try again.
//
// Env: INSTALLER_N, INSTALLER_N1, VERSION_N, VERSION_N1, TEST_KEY_PEM (file), UPDATE_PORT.

// Requires Node 22 (global WebSocket and fetch).
/* global fetch, WebSocket */
/* eslint-disable n/no-process-exit */

import {execFileSync, spawn, spawnSync} from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';

const env = name => {
  const v = process.env[name];
  if (!v) throw new Error(`${name} is not set`);
  return v;
};
const INSTALLER_N = env('INSTALLER_N');
const INSTALLER_N1 = env('INSTALLER_N1');
const VERSION_N = env('VERSION_N');
const VERSION_N1 = env('VERSION_N1');
const KEY = crypto.createPrivateKey(
  fs.readFileSync(env('TEST_KEY_PEM'), 'utf8')
);
const WRONG_KEY = crypto.generateKeyPairSync('ed25519').privateKey;
const PORT = Number(process.env.UPDATE_PORT ?? 8735);
const DEBUG_PORT = 9341;
// The app's data folder (Electron userData). Found at run time: the folder under %APPDATA% that
// holds the app's encrypted secret store, so the test never assumes the packaged app's name.
let APPDATA_DIR = null;
function findAppDataDir() {
  const base = env('APPDATA');
  const hit = fs
    .readdirSync(base, {withFileTypes: true})
    .filter(d => d.isDirectory())
    .map(d => path.join(base, d.name))
    .find(d => fs.existsSync(path.join(d, 'secrets.v1.json')));
  if (!hit)
    throw new Error('could not find the app data folder (secrets.v1.json)');
  return hit;
}

const results = [];
let failed = 0;
function check(name, ok, detail = '') {
  results.push({name, ok, detail});
  console.log(
    `${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`
  );
  if (!ok) failed++;
}
const sha = b => crypto.createHash('sha256').update(b).digest('hex');

// ------------------------------------------------------------------ update server
const n1Bytes = fs.readFileSync(INSTALLER_N1);
const n1Name = path.basename(INSTALLER_N1);
const corrupt = Buffer.from(n1Bytes);
corrupt[Math.floor(corrupt.length / 2)] ^= 0xff;
const server = {manifest: '', sig: '', dropOnceAt: 0, requests: []};

function setManifest(over, key = KEY) {
  const m = {
    schema: 1,
    app: 'vpn',
    channel: 'beta',
    version: VERSION_N1,
    issued_at: new Date().toISOString(),
    expires_at: new Date(Date.now() + 7 * 86400000).toISOString(),
    critical: false,
    notes_markdown: 'Test release notes.',
    platforms: {
      'windows-x86': {
        url: `http://127.0.0.1:${PORT}/dl/${n1Name}`,
        sha256: sha(n1Bytes),
        size: n1Bytes.length,
      },
    },
    ...over,
  };
  const body = Buffer.from(JSON.stringify(m));
  server.manifest = body;
  server.sig = crypto.sign(null, body, key).toString('base64');
  return m;
}

const srv = http.createServer((req, res) => {
  const range = req.headers.range ?? null;
  server.requests.push({url: req.url, range});
  if (req.url === '/updates/beta.json') return res.end(server.manifest);
  if (req.url === '/updates/beta.json.sig') return res.end(server.sig);
  const bad = req.url === `/dl/bad/${n1Name}`;
  if (req.url === `/dl/${n1Name}` || bad) {
    const bytes = bad ? corrupt : n1Bytes;
    let start = 0;
    const m = /^bytes=(\d+)-$/.exec(range ?? '');
    if (m) start = Number(m[1]);
    const part = bytes.subarray(start);
    res.writeHead(m ? 206 : 200, {
      'Content-Length': part.length,
      'Accept-Ranges': 'bytes',
      ...(m
        ? {
            'Content-Range': `bytes ${start}-${bytes.length - 1}/${bytes.length}`,
          }
        : {}),
    });
    if (!bad && !m && server.dropOnceAt > 0) {
      const cut = server.dropOnceAt;
      server.dropOnceAt = 0;
      res.write(part.subarray(0, cut), () =>
        setTimeout(() => res.socket.destroy(), 200)
      );
      return;
    }
    return res.end(part);
  }
  res.writeHead(404).end();
});

// ------------------------------------------------------------------ app control
function installedExe() {
  for (const root of [
    process.env.ProgramFiles,
    process.env['ProgramFiles(x86)'],
  ]) {
    const p = root && path.join(root, 'ProxyGridVPN', 'ProxyGridVPN.exe');
    if (p && fs.existsSync(p)) return p;
  }
  return null;
}

function killApp() {
  spawnSync('taskkill', ['/IM', 'ProxyGridVPN.exe', '/F', '/T'], {
    stdio: 'ignore',
  });
}

let ws = null;
async function launch() {
  killApp();
  await sleep(1500);
  const exe = installedExe();
  if (!exe) throw new Error('ProxyGridVPN.exe is not installed');
  spawn(exe, [`--remote-debugging-port=${DEBUG_PORT}`], {
    stdio: 'ignore',
    detached: true,
  }).unref();
  for (let i = 0; i < 90; i++) {
    try {
      const list = await (
        await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/list`)
      ).json();
      const page = list.find(
        t =>
          t.type === 'page' &&
          t.webSocketDebuggerUrl &&
          /\/client\/www\/index[\w-]*\.html/.test(t.url)
      );
      if (page) {
        ws = await connect(page.webSocketDebuggerUrl);
        await waitFor(
          () =>
            evaluate(
              '!!(window.electron && document.querySelector("app-root"))'
            ),
          60000,
          'app ready'
        );
        return;
      }
    } catch {
      // not up yet
    }
    await sleep(1000);
  }
  throw new Error('the app did not open a debuggable page');
}

function connect(url) {
  return new Promise((resolve, reject) => {
    const sock = new WebSocket(url);
    let id = 0;
    const pending = new Map();
    sock.onmessage = ev => {
      const msg = JSON.parse(ev.data);
      if (msg.id && pending.has(msg.id)) {
        pending.get(msg.id)(msg);
        pending.delete(msg.id);
      }
    };
    sock.onopen = () =>
      resolve({
        send: (method, params = {}) =>
          new Promise(r => {
            const n = ++id;
            pending.set(n, r);
            sock.send(JSON.stringify({id: n, method, params}));
          }),
        close: () => sock.close(),
      });
    sock.onerror = () => reject(new Error('DevTools connection failed'));
  });
}

async function evaluate(expression) {
  const r = await ws.send('Runtime.evaluate', {
    expression,
    awaitPromise: true,
    returnByValue: true,
  });
  if (r.result?.exceptionDetails)
    throw new Error(
      r.result.exceptionDetails.exception?.description ?? 'evaluation failed'
    );
  return r.result?.result?.value;
}

async function invoke(method, params = {}) {
  const out = await evaluate(
    `window.electron.methodChannel.invoke('invoke-method', ${JSON.stringify(method)}, ${JSON.stringify(JSON.stringify(params))})`
  );
  return out ? JSON.parse(out) : null;
}
const state = async () => (await invoke('UpdatesGet')).state;

async function waitFor(fn, ms, what) {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) {
    try {
      last = await fn();
      if (last) return last;
    } catch {
      // retry
    }
    await sleep(500);
  }
  throw new Error(`timed out waiting for ${what}`);
}

// The update panel lives in shadow DOM: app-root > home-view|updates-view > update-panel.
const PANEL = where => `(() => {
  const root = document.querySelector('app-root').shadowRoot;
  const host = root.querySelector(${JSON.stringify(where === 'page' ? '#updatesView' : '#homeView')});
  const panel = host && host.shadowRoot && host.shadowRoot.querySelector('update-panel');
  return panel && panel.shadowRoot;
})()`;
const exists = (where, sel) =>
  evaluate(
    `!!(${PANEL(where)} && ${PANEL(where)}.querySelector(${JSON.stringify(sel)}))`
  );
const click = (where, sel) =>
  evaluate(`(${PANEL(where)}).querySelector(${JSON.stringify(sel)}).click()`);

// ------------------------------------------------------------------ seeded data
const SEED_SECRETS = {
  servers_v1: JSON.stringify([
    {
      id: 'ci-server',
      accessKey: 'ss://Y2hhY2hhMjAtaWV0Zi1wb2x5MTMwNTpjaS10ZXN0@127.0.0.1:1#CI',
      name: 'CI test server',
    },
  ]),
  // Stands in for the account session and other secrets in the same encrypted store (a fake
  // session would be signed out by the app itself when its refresh fails).
  ci_upgrade_probe: crypto.randomBytes(24).toString('base64'),
  proxygrid_installation_id: crypto.randomUUID(),
};
const SEED_LOCAL = {
  proxygrid_routing_country: 'KR',
  proxygrid_region: 'ap-northeast-2',
};
const browsersJson = () =>
  path.join(APPDATA_DIR, 'browser-routing', 'browsers.json');
const BROWSERS_SEED = JSON.stringify(
  [
    {
      id: 'custom-ci',
      name: 'CI Browser',
      kind: 'chromium',
      path: 'C:\\ci\\browser.exe',
      custom: true,
    },
  ],
  null,
  2
);

async function snapshot() {
  const secrets = {};
  for (const name of Object.keys(SEED_SECRETS)) {
    const v = (await invoke('SecretGet', {name}))?.value ?? null;
    secrets[name] = v === null ? null : sha(Buffer.from(v)); // compared, never printed
  }
  const local = JSON.parse(
    await evaluate(
      `JSON.stringify(Object.fromEntries(${JSON.stringify(Object.keys(SEED_LOCAL))}.map(k => [k, localStorage.getItem(k)])))`
    )
  );
  const browsers = fs.existsSync(browsersJson())
    ? sha(fs.readFileSync(browsersJson()))
    : null;
  return {secrets, local, browsers};
}

// ------------------------------------------------------------------ test
async function main() {
  await new Promise(r => srv.listen(PORT, '127.0.0.1', r));

  // Install N.
  const inst = spawnSync(INSTALLER_N, ['/S'], {stdio: 'ignore'});
  check(
    `install N (${VERSION_N})`,
    inst.status === 0 && !!installedExe(),
    `exit=${inst.status}`
  );
  await launch();
  let s = await state();
  check(
    'N reports its version and supports in-app updates',
    s?.currentVersion === VERSION_N &&
      s?.supported === true &&
      s?.platform === 'windows-x86',
    `${s?.currentVersion} supported=${s?.supported} platform=${s?.platform}`
  );
  await invoke('UpdatesSetSettings', {
    autoCheck: false,
    autoDownload: false,
    channel: 'beta',
  });

  // Seed user data.
  for (const [name, value] of Object.entries(SEED_SECRETS))
    await invoke('SecretSet', {name, value});
  APPDATA_DIR = findAppDataDir();
  console.log(`app data folder: ${APPDATA_DIR}`);
  await evaluate(
    `(${JSON.stringify(SEED_LOCAL)}) && Object.entries(${JSON.stringify(SEED_LOCAL)}).forEach(([k, v]) => localStorage.setItem(k, v))`
  );
  fs.mkdirSync(path.dirname(browsersJson()), {recursive: true});
  fs.writeFileSync(browsersJson(), BROWSERS_SEED);
  // Restart N so the app itself loads the seeded server list from its encrypted store. Chromium
  // writes Local Storage to disk with a delay, and launch() force-closes the app: wait first.
  await sleep(8000);
  await launch();
  const serverShown = await waitFor(
    () =>
      evaluate(
        "JSON.stringify(document.querySelector('app-root').servers || []).includes('CI test server')"
      ),
    20000,
    'seeded server in the app'
  ).catch(() => false);
  const before = await snapshot();
  check(
    'seeded data is loaded by N (server listed, secrets, Browser Routing settings)',
    !!serverShown &&
      Object.values(before.secrets).every(Boolean) &&
      before.local.proxygrid_routing_country === 'KR' &&
      !!before.browsers
  );

  // Wrong arch only: nothing offered.
  setManifest({
    platforms: {
      'windows-aarch64': {
        url: `http://127.0.0.1:${PORT}/dl/${n1Name}`,
        sha256: sha(n1Bytes),
        size: n1Bytes.length,
      },
    },
  });
  s = (await invoke('UpdatesCheck')).state;
  check(
    'a manifest for another architecture offers nothing',
    !s.available && s.lastResult === 'up_to_date',
    `${s.lastResult}`
  );

  // Bad signature: rejected before anything is read.
  setManifest({}, WRONG_KEY);
  s = (await invoke('UpdatesCheck')).state;
  check(
    'a manifest with a bad signature is rejected',
    s.error?.code === 'bad_signature' && !s.available,
    s.error?.code
  );

  // Valid manifest (T2): notice appears.
  const t1 = new Date(Date.now() - 60 * 60000).toISOString();
  setManifest({issued_at: new Date().toISOString()});
  s = (await invoke('UpdatesCheck')).state;
  check(
    'a valid signed manifest offers N+1',
    s.available?.version === VERSION_N1 && s.phase === 'available',
    `${s.phase} ${s.available?.version}`
  );
  await waitFor(
    () => exists('home', '[data-test="update-banner"]'),
    10000,
    'update banner'
  ).catch(() => false);
  check(
    'the update notice appears on the home screen',
    await exists('home', '[data-test="update-banner"]')
  );

  // Replay: an older manifest is rejected and the offer stays.
  setManifest({issued_at: t1});
  s = (await invoke('UpdatesCheck')).state;
  check(
    'a replayed (older) manifest is rejected',
    /Older/.test(s.error?.message ?? '') && s.phase === 'available',
    `${s.error?.code} ${s.phase}`
  );

  // Remind me later hides the notice for this version.
  await click('home', '[data-test="update-remind-later"]');
  await sleep(1000);
  s = await state();
  check(
    'Remind me later hides the notice for 24 h',
    !(await exists('home', '[data-test="update-banner"]')) &&
      s.available?.snoozedUntil > Date.now() + 23 * 3600000
  );

  // Corrupted installer: rejected, deleted, never run.
  setManifest({
    platforms: {
      'windows-x86': {
        url: `http://127.0.0.1:${PORT}/dl/bad/${n1Name}`,
        sha256: sha(n1Bytes),
        size: n1Bytes.length,
      },
    },
  });
  await invoke('UpdatesCheck');
  await invoke('UpdatesDownload');
  s = await waitFor(
    async () => {
      const x = await state();
      return x.phase === 'failed' || x.phase === 'ready' ? x : null;
    },
    180000,
    'corrupted download result'
  );
  const dlDir = path.join(APPDATA_DIR, 'updates', 'download');
  const leftovers = fs.existsSync(dlDir) ? fs.readdirSync(dlDir) : [];
  check(
    'a corrupted installer is rejected and deleted',
    s.error?.code === 'bad_checksum' && leftovers.length === 0,
    `${s.error?.code} files=${leftovers.join(',')}`
  );

  // Interrupted download resumes with Range.
  server.dropOnceAt = Math.floor(n1Bytes.length * 0.4);
  setManifest({});
  s = (await invoke('UpdatesCheck')).state;
  check(
    'the new manifest is offered again after the failed download',
    s.phase === 'available',
    s.phase
  );
  await invoke('UpdatesDownload');
  // Wait for this download's own outcome (not the earlier failure).
  s = await waitFor(
    async () => {
      const x = await state();
      return (x.phase === 'failed' && x.error?.code === 'download') ||
        x.phase === 'ready'
        ? x
        : null;
    },
    180000,
    'interrupted download'
  );
  const partial = await waitFor(
    () =>
      fs.existsSync(dlDir) &&
      fs.readdirSync(dlDir).find(f => f.endsWith('.partial')),
    5000,
    'partial file'
  ).catch(() => null);
  check(
    'an interrupted download stops with a retryable error',
    s.phase === 'failed' && s.error?.code === 'download' && !!partial,
    `${s.phase} ${s.error?.code} partial=${!!partial}`
  );
  await invoke('UpdatesDownload');
  s = await waitFor(
    async () => {
      const x = await state();
      return x.phase === 'ready' ||
        (x.phase === 'failed' && x.error?.code !== 'download')
        ? x
        : null;
    },
    180000,
    'resumed download'
  );
  const resumed = server.requests.some(
    r => r.url === `/dl/${n1Name}` && /^bytes=[1-9]\d*-$/.test(r.range ?? '')
  );
  check(
    'the download resumes with HTTP Range and verifies',
    s.phase === 'ready' && resumed,
    `${s.phase} range=${resumed}`
  );

  // Install from Settings → Updates (the notice there shows even while snoozed).
  await evaluate("document.querySelector('app-root').changePage('updates')");
  await waitFor(
    () => exists('page', '[data-test="update-install"]'),
    15000,
    'install button'
  );
  await click('page', '[data-test="update-install"]');
  await waitFor(
    () => exists('page', '[data-test="update-confirm"]'),
    10000,
    'install confirmation'
  );
  check(
    'installing asks first (in-app confirmation)',
    await exists('page', '[data-test="update-confirm"]')
  );
  await click('page', '[data-test="update-confirm-continue"]');
  const pendingFile = path.join(APPDATA_DIR, 'updates', 'pending.json');
  await waitFor(() => fs.existsSync(pendingFile), 20000, 'pending.json').catch(
    () => false
  );
  check(
    'the app records the pending update before starting the installer',
    fs.existsSync(pendingFile)
  );
  try {
    ws?.close();
  } catch {
    // the app is closing
  }

  // The silent installer replaces the app and starts N+1, which recognizes the update.
  const done = await waitFor(
    () => !fs.existsSync(pendingFile),
    600000,
    'N+1 to start after install'
  ).catch(() => false);
  check('the installer ran and N+1 started and recognized the update', !!done);
  await sleep(5000);
  await launch();
  s = await state();
  check(
    'N+1 is installed',
    s?.currentVersion === VERSION_N1,
    s?.currentVersion
  );
  const after = await snapshot();
  check(
    'servers and keys, the encrypted secret store and the installation ID survive',
    JSON.stringify(after.secrets) === JSON.stringify(before.secrets)
  );
  check(
    'the app still lists the seeded server',
    !!(await evaluate(
      "JSON.stringify(document.querySelector('app-root').servers || []).includes('CI test server')"
    ))
  );
  check(
    'Browser Routing country and region survive',
    JSON.stringify(after.local) === JSON.stringify(before.local),
    JSON.stringify(after.local)
  );
  check('custom browsers survive', after.browsers === before.browsers);
  const cleaned = await waitFor(
    () => !fs.existsSync(dlDir),
    360000,
    'downloaded installer removed'
  ).catch(() => false);
  check(
    'downloaded installer is cleaned up (retried while the installer finishes)',
    !!cleaned
  );
  const svc =
    spawnSync('sc', ['query', 'ProxyGridVPNService'], {encoding: 'utf8'})
      .stdout ?? '';
  check(
    'the routing service is running after the upgrade',
    /RUNNING/.test(svc)
  );
  let tap = '';
  try {
    tap = execFileSync(
      'powershell',
      [
        '-NoProfile',
        '-Command',
        "(Get-NetAdapter -Name 'proxygrid-tap0' -ErrorAction Stop).Name",
      ],
      {encoding: 'utf8'}
    ).trim();
  } catch {
    tap = '';
  }
  check(
    'the TAP adapter survives the upgrade',
    tap === 'proxygrid-tap0',
    tap || 'missing'
  );
  setManifest({});
  s = (await invoke('UpdatesCheck')).state;
  check(
    'nothing is offered on the latest version',
    !s.available &&
      s.lastResult === 'up_to_date' &&
      !(await exists('home', '[data-test="update-banner"]')),
    s.lastResult
  );

  // Unfinished update: the next start says so and offers Try again.
  fs.writeFileSync(
    pendingFile,
    JSON.stringify({
      from: VERSION_N1,
      to: '99.0.0',
      file: path.join(dlDir, 'x.exe'),
      sha256: 'a'.repeat(64),
      at: Date.now(),
    })
  );
  await launch();
  await waitFor(
    () => exists('home', '[data-test="update-unfinished"]'),
    15000,
    'unfinished notice'
  ).catch(() => false);
  check(
    'an unfinished update is reported on the next start',
    await exists('home', '[data-test="update-unfinished"]')
  );
  await invoke('UpdatesRetry');
  check('Try again clears the unfinished update', !fs.existsSync(pendingFile));
}

const timer = setTimeout(() => {
  check('test finished in time', false, '25 minutes');
  finish();
}, 25 * 60000);

function finish() {
  clearTimeout(timer);
  try {
    killApp();
  } catch {
    // ignore
  }
  srv.close();
  if (process.env.RESULTS)
    fs.writeFileSync(process.env.RESULTS, JSON.stringify(results, null, 2));
  console.log(
    failed ? `${failed} check(s) failed` : 'All in-app update checks passed.'
  );
  process.exit(failed ? 1 : 0);
}

main().then(finish, e => {
  check('test ran', false, e.stack ?? e.message);
  finish();
});
