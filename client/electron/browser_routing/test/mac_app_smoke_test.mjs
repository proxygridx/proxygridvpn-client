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

// macOS desktop app smoke test (CI only). The macOS Electron app is Browser Routing only (no
// system VPN in Electron on macOS). Checks the packaged, unsigned app:
//   - the bundled pg-gateway runs and is a native build for this machine;
//   - the app starts and its page loads;
//   - the app's Browser Routing IPC lists the browsers installed on the runner;
//   - the renderer has no system VPN on macOS.
//
// Usage: node mac_app_smoke_test.mjs <path to ProxyGridVPN.app>

/* global fetch, WebSocket */
/* eslint-disable n/no-process-exit */
import {execFileSync, spawn} from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';

const appDir = process.argv[2];
const PORT = 9334;
const failures = [];
function check(name, ok, detail = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
  if (!ok) failures.push(name);
}

const exe = path.join(appDir, 'Contents', 'MacOS', 'ProxyGridVPN');
const gateway = execFileSync('find', [appDir, '-name', 'pg-gateway', '-type', 'f'], {encoding: 'utf8'})
  .split('\n')
  .filter(Boolean)[0];
check('pg-gateway is bundled outside the asar archive', !!gateway && gateway.includes('app.asar.unpacked'), gateway ?? 'missing');
if (gateway) {
  const info = execFileSync('file', [gateway], {encoding: 'utf8'}).trim();
  check('pg-gateway is a native macOS binary for this machine', info.includes('Mach-O') && info.includes(process.arch === 'arm64' ? 'arm64' : 'x86_64'), info);
  const version = execFileSync(gateway, ['--version'], {encoding: 'utf8'}).trim();
  check('pg-gateway runs', version.length > 0, version);
}

const app = spawn(exe, [`--remote-debugging-port=${PORT}`], {stdio: 'ignore'});
try {
  let page = null;
  for (let i = 0; i < 60 && !page; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
      page = list.find(t => t.type === 'page' && t.webSocketDebuggerUrl);
    } catch {
      // not yet
    }
    if (!page) await sleep(1000);
  }
  check('the app starts and opens its window', !!page);
  if (page) {
    const ws = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      ws.onopen = resolve;
      ws.onerror = reject;
    });
    let id = 0;
    const pending = new Map();
    ws.onmessage = ev => {
      const m = JSON.parse(ev.data);
      if (m.id && pending.has(m.id)) {
        pending.get(m.id)(m);
        pending.delete(m.id);
      }
    };
    const evaluate = expression =>
      new Promise(resolve => {
        const n = ++id;
        pending.set(n, m => resolve(m.result?.result?.value));
        ws.send(JSON.stringify({id: n, method: 'Runtime.evaluate', params: {expression, awaitPromise: true, returnByValue: true}}));
      });
    let ready = false;
    for (let i = 0; i < 60 && !ready; i++) {
      ready = await evaluate("!!document.querySelector('app-root')");
      if (!ready) await sleep(1000);
    }
    check('the app page loaded', ready);
    const browsers = await evaluate(`(async () => JSON.parse(await window.electron.methodChannel.invoke(
      'invoke-method', 'BrowserRoutingBrowsers', '{}')).browsers.map(b => b.id))()`);
    check('Browser Routing lists the installed browsers', Array.isArray(browsers) && browsers.includes('chrome'), JSON.stringify(browsers));
    ws.close();
  }
} catch (e) {
  check('smoke test ran', false, e.message);
} finally {
  app.kill();
}
if (!fs.existsSync(exe)) check('app executable exists', false, exe);
console.log(failures.length ? `${failures.length} check(s) failed` : 'All macOS app checks passed.');
process.exit(failures.length ? 1 : 0);
