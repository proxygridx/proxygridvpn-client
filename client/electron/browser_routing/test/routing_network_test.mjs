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

// Browser Routing network test with real browsers and real packets (CI only), for the strict
// country lock (specs/proxygridvpn-browser-routing-country-lock-2026-11-29.md, tests A-E).
//
// Local Shadowsocks servers simulate exits: Korea sel1-sel3 (sending from 127.0.0.11-.13) and
// Japan tyo1-tyo2 (127.0.0.21-.22). The source address a page sees is its route's exit IP. The
// servers resolve the made-up name exit-echo.test, which exists nowhere else, so a page loads
// only if its browser sent the name through its route (remote DNS).
//
// The test drives the app's real country-lock controller (client/web/app/proxygrid/
// browser_routing.ts) against a mock GET /vpn/locations and pinned keys, over the real session
// manager, gateway and launcher (client/electron/browser_routing), with the installed browsers:
//   - Japan first; then switching to Korea stops every Japanese route and reassigns the same
//     browsers in Korea (test C); no request leaves from Japan afterwards;
//   - Korea with 4 routes on 3 exits: distinct exits first, then fair sharing (tests A and B);
//     every request of a route leaves from its exit, verified by the gateway before "connected";
//   - one Korean exit dies: only that route fails and is blocked, nothing moves to Japan or goes
//     direct; with the same-country failover policy on, it moves to another Korean exit (D);
//   - a launch whose measured exit IP differs from the assigned exit is refused;
//   - IPv6 refused; no local DNS, QUIC or UDP packets in Chromium's net-log; no Firefox DNS
//     lookup of the test name; no WebRTC host or server-reflexive candidates;
//   - a non-browser local process and the LAN address are refused;
//   - gateway memory and CPU; optionally a real outline-ss-server and the runner's public IP.
//
// Usage: node routing_network_test.mjs   (environment: see below)
//   BR_JS             tsc output root (--rootDir client): electron/browser_routing/*.js and
//                     web/app/proxygrid/*.js
//   PG_GATEWAY        path to the pg-gateway binary
//   SS_SERVER         path to the ss-test-server binary
//   OUTLINE_SS_SERVER optional path to outline-ss-server
//   BROWSERS          optional comma-separated browser ids (default: chrome,coccoc,edge,firefox;
//                     missing ones are noted, and a second Chrome fills a fourth route)
//   RESULTS           optional path for a JSON summary

/* eslint-disable n/no-process-exit */
import {execFileSync, spawn} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import {createRequire} from 'node:module';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';

const require = createRequire(import.meta.url);
const BR = process.env.BR_JS;
const EL = path.join(BR, 'electron', 'browser_routing');
const {detectBrowsers} = require(path.join(EL, 'browsers.js'));
const {GatewayClient} = require(path.join(EL, 'gateway_client.js'));
const {BrowserRoutingSessions} = require(path.join(EL, 'sessions.js'));
const {BrowserRoutingController} = require(path.join(BR, 'web', 'app', 'proxygrid', 'browser_routing.js'));

const IS_WIN = process.platform === 'win32';
const WORK = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-routing-'));
const CIPHER = 'chacha20-ietf-poly1305';
const TEST_HOST = 'exit-echo.test';

const results = {checks: [], sessions: [], overhead: null, notes: []};
const failures = [];
function check(name, ok, detail = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
  results.checks.push({name, ok, detail: String(detail)});
  if (!ok) failures.push(name);
}
function note(msg) {
  console.log(`NOTE  ${msg}`);
  results.notes.push(msg);
}

// ---------------------------------------------------------------------------------------------
// The echo/test web server. It sees each request's source address: the exit of its route.

const records = new Map(); // token -> {ips: Set, ticks: number[], webrtc, load}
function rec(token) {
  if (!records.has(token)) {
    records.set(token, {ips: new Set(), ticks: [], webrtc: null, load: false, blobs: 0});
  }
  return records.get(token);
}
const BLOB = Buffer.alloc(2 * 1024 * 1024, 7);

const PAGE = `<!doctype html><meta charset="utf-8"><title>routing test</title>
<script>
const s = new URLSearchParams(location.search).get('s');
const report = (k, v) => fetch('/report?s=' + s + '&k=' + k, {method: 'POST', body: JSON.stringify(v)}).catch(() => {});
(async () => {
  await report('load', {ua: navigator.userAgent});
  try {
    const pc = new RTCPeerConnection({iceServers: [{urls: 'stun:stun.l.google.com:19302'}]});
    pc.createDataChannel('x');
    const cands = [];
    pc.onicecandidate = e => { if (e.candidate && e.candidate.candidate) cands.push(e.candidate.candidate); };
    await pc.setLocalDescription(await pc.createOffer());
    await new Promise(r => setTimeout(r, 5000));
    await report('webrtc', cands);
    pc.close();
  } catch (e) {
    await report('webrtc', ['error: ' + e]);
  }
  let v6 = 'blocked';
  try {
    await fetch('http://[2001:4860:4860::8888]/', {mode: 'no-cors', signal: AbortSignal.timeout(8000)});
    v6 = 'reached';
  } catch (e) {}
  await report('ipv6', v6);
  for (let i = 0; i < 5; i++) {
    try { await (await fetch('/blob?s=' + s + '&i=' + i)).arrayBuffer(); } catch (e) {}
  }
  setInterval(() => fetch('/tick?s=' + s + '&t=' + Date.now()).catch(() => {}), 500);
})();
</script><p>routing test</p>`;

function startEcho() {
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const ip = (req.socket.remoteAddress ?? '').replace(/^::ffff:/, '');
    const token = u.searchParams.get('s');
    if (token) rec(token).ips.add(ip);
    if (u.pathname === '/ip') {
      res.end(ip);
    } else if (u.pathname === '/page') {
      res.setHeader('content-type', 'text/html');
      res.end(PAGE);
    } else if (u.pathname === '/tick') {
      rec(token).ticks.push(Date.now());
      res.end('ok');
    } else if (u.pathname === '/blob') {
      rec(token).blobs++;
      res.setHeader('content-type', 'application/octet-stream');
      res.end(BLOB);
    } else if (u.pathname === '/report') {
      let body = '';
      req.on('data', d => (body += d));
      req.on('end', () => {
        const k = u.searchParams.get('k');
        try {
          const v = JSON.parse(body || 'null');
          if (k === 'load') rec(token).load = true;
          if (k === 'webrtc') rec(token).webrtc = v;
          if (k === 'ipv6') rec(token).ipv6 = v;
        } catch {
          // ignore
        }
        res.end('ok');
      });
    } else {
      res.statusCode = 404;
      res.end();
    }
  });
  return new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => resolve({server, port: server.address().port}));
  });
}

// ---------------------------------------------------------------------------------------------
// Shadowsocks servers (one per exit).

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
    s.on('error', reject);
  });
}

async function startExit(id, exitIp, country, location) {
  // Two tries on fresh ports, 30 s each: a just-built .exe can be slow on its first start (the
  // Windows runner scans it), and a free port can be taken before the server binds it.
  let lastError;
  for (let attempt = 1; attempt <= 2; attempt++) {
    const port = await freePort();
    const secret = randomBytes(12).toString('hex');
    const proc = spawn(
      process.env.SS_SERVER,
      [
        '-listen', `127.0.0.1:${port}`,
        '-cipher', CIPHER,
        '-secret', secret,
        '-outbound-ip', exitIp,
        '-map', `${TEST_HOST}=127.0.0.1`,
      ],
      {stdio: ['ignore', 'ignore', 'pipe']}
    );
    let log = '';
    let exited = null;
    proc.stderr.on('data', d => (log = (log + d).slice(-2000)));
    proc.on('exit', code => (exited = code));
    try {
      await waitForPort(port, 30000, () => exited !== null);
      const user = Buffer.from(`${CIPHER}:${secret}`).toString('base64url');
      return {id, port, exitIp, country, location, proc, down: false, key: `ss://${user}@127.0.0.1:${port}`};
    } catch (e) {
      kill(proc);
      lastError = new Error(`exit ${id} (attempt ${attempt}): ${e.message}${exited !== null ? `, server exited with ${exited}` : ''}; server log: ${log.trim().slice(-400) || 'none'}`);
      note(lastError.message);
    }
  }
  throw lastError;
}

async function waitForPort(port, timeoutMs = 10000, gaveUp = () => false) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end && !gaveUp()) {
    const ok = await new Promise(resolve => {
      const c = net.connect(port, '127.0.0.1', () => {
        c.destroy();
        resolve(true);
      });
      c.on('error', () => resolve(false));
    });
    if (ok) return;
    await sleep(200);
  }
  throw new Error(`port ${port} did not open`);
}

function kill(proc) {
  if (!proc || proc.exitCode !== null) return;
  if (IS_WIN) {
    try {
      execFileSync('taskkill', ['/PID', String(proc.pid), '/T', '/F'], {stdio: 'ignore'});
    } catch {
      proc.kill();
    }
  } else {
    proc.kill('SIGKILL');
  }
}

// ---------------------------------------------------------------------------------------------
// Leak analysis.

function readNetLogEvents(file) {
  if (!fs.existsSync(file)) return null;
  const text = fs.readFileSync(file, 'utf8');
  const constantsMatch = /"logEventTypes":(\{[^}]*\})/.exec(text);
  const types = constantsMatch ? JSON.parse(constantsMatch[1]) : {};
  const byId = Object.fromEntries(Object.entries(types).map(([k, v]) => [v, k]));
  const events = [];
  const start = text.indexOf('"events": [');
  if (start < 0) return {events, byId};
  for (const line of text.slice(start).split('\n').slice(1)) {
    const t = line.trim().replace(/,$/, '');
    if (!t.startsWith('{')) continue;
    try {
      events.push(JSON.parse(t));
    } catch {
      // truncated last line (browser killed)
    }
  }
  return {events, byId};
}

function analyzeNetLog(file) {
  const log = readNetLogEvents(file);
  if (!log) return {ok: false, detail: 'no net-log written'};
  const name = e => log.byId[e.type] ?? String(e.type);
  const isLocal = a => /^(127\.|\[::1\]|0\.0\.0\.0:|\[::\]:)/.test(a ?? '');
  // UDP sockets: the address each was connected to. Chrome connects (without sending) a UDP
  // socket to a public address to check IPv6 reachability; only bytes actually sent count.
  const udpTarget = new Map();
  for (const e of log.events) {
    if (name(e) === 'UDP_CONNECT' && e.params?.address) udpTarget.set(e.source?.id, e.params.address);
  }
  let localDns = 0;
  let quicSessions = 0;
  let quicPackets = 0;
  let udpSent = 0;
  const udpSentTo = new Set();
  const probes = new Set();
  const quicNames = new Set();
  for (const e of log.events) {
    const n = name(e);
    const p = JSON.stringify(e.params ?? {});
    if (/^HOST_RESOLVER_(MANAGER_JOB|DNS_TASK|SYSTEM_TASK)/.test(n) && p.includes(TEST_HOST)) {
      localDns++;
    }
    if (n.startsWith('QUIC')) quicNames.add(n);
    if (n === 'QUIC_SESSION') quicSessions++;
    if (n === 'QUIC_SESSION_PACKET_SENT' || n === 'QUIC_SESSION_COALESCED_PACKET_SENT') quicPackets++;
    if (n === 'UDP_BYTES_SENT') {
      const to = e.params?.address ?? udpTarget.get(e.source?.id);
      if (!isLocal(to)) {
        udpSent++;
        udpSentTo.add(to ?? 'unknown');
      }
    }
  }
  for (const [, a] of udpTarget) if (!isLocal(a)) probes.add(a);
  return {
    ok: localDns === 0 && quicSessions === 0 && quicPackets === 0 && udpSent === 0,
    detail:
      `events=${log.events.length} localDns=${localDns} quicSessions=${quicSessions} ` +
      `quicPackets=${quicPackets} udpPacketsSent=${udpSent}` +
      (udpSentTo.size ? ` to ${[...udpSentTo].join(' ')}` : '') +
      (probes.size ? `; UDP connect probes without data: ${[...probes].join(' ')}` : '') +
      (quicNames.size ? `; QUIC event types: ${[...quicNames].join(',')}` : ''),
  };
}

function analyzeFirefoxDnsLog(prefix) {
  const dir = path.dirname(prefix);
  const base = path.basename(prefix);
  const files = fs.readdirSync(dir).filter(f => f.startsWith(base));
  if (!files.length) return {ok: false, detail: 'no Firefox DNS log written'};
  let hits = 0;
  let lines = 0;
  for (const f of files) {
    const text = fs.readFileSync(path.join(dir, f), 'utf8');
    lines += text.split('\n').length;
    for (const l of text.split('\n')) {
      if (l.includes(TEST_HOST) && /resolv|lookup|getaddrinfo/i.test(l)) hits++;
    }
  }
  return {ok: hits === 0, detail: `files=${files.length} lines=${lines} lookups=${hits}`};
}

function webrtcLeaks(cands) {
  if (!Array.isArray(cands)) return {ok: false, detail: 'no WebRTC report'};
  const bad = cands.filter(c => {
    if (typeof c !== 'string' || c.startsWith('error')) return false;
    const typ = /typ (\w+)/.exec(c)?.[1];
    const addr = c.split(' ')[4] ?? '';
    // Host candidates hidden behind mDNS (*.local) reveal no address; anything else is a leak.
    if (typ === 'host') return !addr.endsWith('.local');
    return typ === 'srflx' || typ === 'prflx';
  });
  const errors = cands.filter(c => typeof c === 'string' && c.startsWith('error'));
  return {
    ok: bad.length === 0,
    detail: `candidates=${cands.length} leaking=${bad.length}${errors.length ? ' ' + errors[0] : ''}${bad.length ? ' ' + bad.slice(0, 2).join(' | ') : ''}`,
  };
}

// ---------------------------------------------------------------------------------------------
// Process overhead.

function processUsage(pid) {
  try {
    if (IS_WIN) {
      const out = execFileSync(
        'powershell',
        ['-NoProfile', '-Command', `$p = Get-Process -Id ${pid}; "$($p.WorkingSet64) $($p.TotalProcessorTime.TotalSeconds)"`],
        {encoding: 'utf8'}
      ).trim();
      const [ws, cpu] = out.split(/\s+/).map(Number);
      return {rssMB: ws / 1048576, cpuSeconds: cpu};
    }
    const out = execFileSync('ps', ['-o', 'rss=,time=', '-p', String(pid)], {encoding: 'utf8'}).trim();
    const [rss, time] = out.split(/\s+/);
    const parts = time.split(/[:.-]/).map(Number);
    let cpu = 0;
    if (time.includes('-')) cpu = parts[0] * 86400 + parts[1] * 3600 + parts[2] * 60 + parts[3];
    else if (parts.length === 3 && time.includes('.')) cpu = parts[0] * 60 + parts[1] + parts[2] / 100;
    else if (parts.length === 3) cpu = parts[0] * 3600 + parts[1] * 60 + parts[2];
    else cpu = parts[0] * 60 + parts[1];
    return {rssMB: Number(rss) / 1024, cpuSeconds: cpu};
  } catch (e) {
    return {error: String(e)};
  }
}

// ---------------------------------------------------------------------------------------------
// Local access checks.

function socksGreetingAnswered(port, host = '127.0.0.1') {
  return new Promise(resolve => {
    const c = net.connect(port, host);
    let answered = false;
    const done = v => {
      c.destroy();
      resolve(v);
    };
    c.setTimeout(4000, () => done({connected: true, answered}));
    c.on('connect', () => c.write(Buffer.from([5, 1, 0])));
    c.on('data', () => {
      answered = true;
      done({connected: true, answered});
    });
    c.on('close', () => done({connected: true, answered}));
    c.on('error', e => done({connected: false, answered, error: e.code}));
  });
}

function lanAddress() {
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list ?? []) {
      if (a.family === 'IPv4' && !a.internal) return a.address;
    }
  }
  return null;
}

// ---------------------------------------------------------------------------------------------

const IP_URLS = ['https://api.ipify.org', 'https://checkip.amazonaws.com'];
async function retryIp(fn) {
  let last;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const ip = await fn(IP_URLS[attempt % IP_URLS.length]);
      if (/^\d+\.\d+\.\d+\.\d+$/.test(ip)) return ip;
      last = new Error(`not an IPv4 address: ${String(ip).slice(0, 40)}`);
    } catch (e) {
      last = e;
    }
    await sleep(2000);
  }
  throw last;
}

async function realServerCheck(gateway) {
  const bin = process.env.OUTLINE_SS_SERVER;
  if (!bin) {
    note('outline-ss-server check skipped (OUTLINE_SS_SERVER not set)');
    return;
  }
  const port = await freePort();
  const secret = randomBytes(12).toString('hex');
  const cfg = path.join(WORK, 'outline-ss-server.yml');
  fs.writeFileSync(
    cfg,
    `keys:\n  - id: ci\n    port: ${port}\n    cipher: ${CIPHER}\n    secret: ${secret}\n`
  );
  const proc = spawn(bin, ['-config', cfg], {stdio: ['ignore', 'ignore', 'pipe']});
  let log = '';
  proc.stderr.on('data', d => (log += d));
  try {
    await waitForPort(port);
    const user = Buffer.from(`${CIPHER}:${secret}`).toString('base64url');
    await gateway.start('real', `ss://${user}@127.0.0.1:${port}`);
    // Retried, with a second IP service: the runner's own internet (through the system VPN in
    // Test F) is not what this checks.
    const direct = await retryIp(async url => (await (await fetch(url, {signal: AbortSignal.timeout(15000)})).text()).trim());
    const viaGateway = await retryIp(url => gateway.exitIp('real', url));
    // Hosted runners may leave through more than one NAT address in the same block.
    const sameBlock = viaGateway.split('.').slice(0, 3).join('.') === direct.split('.').slice(0, 3).join('.');
    check(
      'outline-ss-server: exit IP through the gateway is the runner public IP (same NAT block)',
      viaGateway === direct || sameBlock,
      `gateway=${viaGateway} direct=${direct}`
    );
    await gateway.stop('real');
  } catch (e) {
    check('outline-ss-server: exit IP through the gateway', false, `${e.message} ${log.slice(-300)}`);
  } finally {
    kill(proc);
  }
}

function mockLocations(exits) {
  const countries = [];
  for (const [country, label, location, locLabel] of [
    ['KR', 'South Korea', 'ap-northeast-2', 'Seoul'],
    ['JP', 'Japan', 'ap-northeast-1', 'Tokyo'],
  ]) {
    countries.push({
      country,
      label,
      status: 'available',
      locations: [
        {
          location,
          label: locLabel,
          status: 'available',
          exits: exits
            .filter(e => e.country === country)
            .map(e => ({
              exit_id: e.id,
              label: e.id.toUpperCase(),
              ipv4: e.exitIp,
              status: e.down ? 'unavailable' : 'available',
              load: 'low',
            })),
        },
      ],
    });
  }
  return {countries};
}

// Standard automation flags (Puppeteer's defaults): CI windows may be hidden or occluded (macOS
// runners, browsers that ignore --headless), and Chromium would otherwise throttle or background
// the test page. They change scheduling only, nothing about networking or the route.
const CHROMIUM_TEST_FLAGS = [
  '--disable-background-timer-throttling',
  '--disable-renderer-backgrounding',
  '--disable-backgrounding-occluded-windows',
  // The test exits reach only the test host, never the internet. Browsers that ship built-in
  // extensions (Cốc Cốc has five, with service workers) can stall a fresh profile while those
  // wait on downloads that can't happen here. Real exits have internet; the live test on real
  // ProxyGrid exits runs the browsers without these flags.
  '--disable-extensions',
  '--disable-component-extensions-with-background-pages',
  '--disable-background-networking',
  '--disable-default-apps',
  // No --disable-features here: Chromium keeps only the last such switch, which would undo the
  // launcher's own --disable-features (prediction, DoH, async DNS).
];

/**
 * Makes sure each route's test page is running its script (it reports "load" first). A page
 * that stays silent is diagnosed over DevTools: its tabs are logged, the test tab is brought to
 * the front (or opened again), and the page gets one more chance. The page's own requests still
 * go through the route; DevTools is a direct local connection to the browser.
 */
async function ensurePagesRunning(sessionsList, routes, echoPort) {
  for (const s of sessionsList) {
    const r = routes.get(s.id);
    if (!r || r.kind !== 'chromium' || !r.devtoolsPort) continue;
    const end = Date.now() + 15000;
    while (Date.now() < end && !rec(r.token).load) await sleep(250);
    if (rec(r.token).load) continue;
    const base = `http://127.0.0.1:${r.devtoolsPort}`;
    let targets = [];
    try {
      targets = await (await fetch(`${base}/json/list`)).json();
    } catch (e) {
      note(`${s.browserId}/${s.exitId}: page silent after 15 s and DevTools unreachable (${e.message})`);
      continue;
    }
    const summary = targets.map(t => `${t.type}:${String(t.url).replace(/s=[^&]+/, 's=…').slice(0, 80)}`).join(' | ');
    const page = targets.find(t => t.type === 'page' && String(t.url).includes(r.token));
    let action;
    try {
      if (page) {
        await fetch(`${base}/json/activate/${page.id}`);
        action = 'activated the test tab';
      } else {
        const url = `http://${TEST_HOST}:${echoPort}/page?s=${r.token}`;
        await fetch(`${base}/json/new?${encodeURIComponent(url)}`, {method: 'PUT'});
        action = 'opened the test page in a new tab';
      }
    } catch (e) {
      action = `could not act on the tab (${e.message})`;
    }
    const end2 = Date.now() + 20000;
    while (Date.now() < end2 && !rec(r.token).load) await sleep(250);
    note(`${s.browserId}/${s.exitId}: test page silent after 15 s; tabs: ${summary || 'none'}; ${action}; ` +
      (rec(r.token).load ? 'the page then ran' : 'the page still did not run'));
  }
}

async function waitTicks(tokens, n, ms = 60000) {
  const end = Date.now() + ms;
  while (Date.now() < end && tokens.some(t => rec(t).ticks.length < n)) await sleep(500);
}

async function main() {
  const {server: echo, port: echoPort} = await startEcho();
  const all = detectBrowsers();
  console.log('detected browsers:', all.map(b => `${b.id}=${b.path}`).join(', ') || 'none');
  const wanted = (process.env.BROWSERS ?? 'chrome,coccoc,edge,firefox').split(',').map(s => s.trim()).filter(Boolean);
  const plan = wanted.filter(id => all.some(b => b.id === id));
  for (const id of wanted) if (!plan.includes(id)) note(`browser not installed, not verified here: ${id}`);
  for (const id of (process.env.REQUIRE_BROWSERS ?? '').split(',').filter(Boolean)) {
    check(`required browser installed and detected: ${id}`, plan.includes(id), all.find(b => b.id === id)?.path ?? 'not found');
  }
  while (plan.length < 4 && plan.includes('chrome')) plan.push('chrome');
  check('four browser routes are available', plan.length >= 4, plan.join(','));

  const exits = [
    await startExit('sel1', '127.0.0.11', 'KR', 'ap-northeast-2'),
    await startExit('sel2', '127.0.0.12', 'KR', 'ap-northeast-2'),
    await startExit('sel3', '127.0.0.13', 'KR', 'ap-northeast-2'),
    await startExit('tyo1', '127.0.0.21', 'JP', 'ap-northeast-1'),
    await startExit('tyo2', '127.0.0.22', 'JP', 'ap-northeast-1'),
  ];
  const byId = Object.fromEntries(exits.map(e => [e.id, e]));
  const byIp = Object.fromEntries(exits.map(e => [e.exitIp, e]));

  const gateway = new GatewayClient(process.env.PG_GATEWAY);
  console.log('gateway:', JSON.stringify(await gateway.hello()));
  const sessions = new BrowserRoutingSessions({
    gateway,
    profilesDir: path.join(WORK, 'profiles'),
    exitIpUrl: `http://${TEST_HOST}:${echoPort}/ip`,
    exitGraceMs: 1000,
    browsers: () => all,
    extraArgs: b => (b.kind === 'firefox' ? ['-headless'] : ['--headless=new', '--disable-gpu', ...CHROMIUM_TEST_FLAGS]),
  });
  process.env.MOZ_LOG = 'nsHostResolver:5';
  process.env.MOZ_LOG_FILE = path.join(WORK, 'firefox-dns');

  // Each launch gets a page token; the token's requests show where that route exits.
  const routes = new Map(); // session id -> {token, browserId, netlog}
  let launchNo = 0;
  const backend = {
    browsers: async () => all.map(b => ({id: b.id, name: b.name, kind: b.kind})),
    launch: async req => {
      const n = launchNo++;
      const token = `t${n}${randomBytes(3).toString('hex')}`;
      const browser = all.find(b => b.id === req.browserId);
      const netlog = path.join(WORK, `netlog-${n}.json`);
      const devtoolsPort = browser?.kind === 'chromium' ? await freePort() : null;
      const session = await sessions.launch({
        ...req,
        startUrl: `http://${TEST_HOST}:${echoPort}/page?s=${token}`,
        extraArgs: browser?.kind === 'chromium' ? [`--log-net-log=${netlog}`, `--remote-debugging-port=${devtoolsPort}`] : [],
      });
      routes.set(session.id, {token, browserId: req.browserId, netlog, kind: browser?.kind, exitIp: req.expectedExitIp, devtoolsPort});
      return session;
    },
    list: async () => sessions.refreshStats(),
    checkExit: async id => sessions.checkExit(id),
    stop: async id => sessions.stop(id),
  };
  const account = {
    current: {status: null, activeRegions: null},
    routingLocations: async () => mockLocations(exits),
    routingKey: async r => {
      const e = byId[r.exitId];
      if (r.kind !== 'pinned' || !e) throw new Error('unexpected key request');
      return {
        accessKey: e.key,
        mode: 'pinned',
        exit: {exitId: e.id, label: e.id.toUpperCase(), ipv4: e.exitIp, country: e.country, location: e.location, draining: false},
        migratedFrom: null,
      };
    },
  };
  const controller = new BrowserRoutingController(backend, account, async () => false);
  const live = () => sessions.list().filter(s => s.status === 'connected');
  const tokenOf = s => routes.get(s.id)?.token;

  // --- Japan, then switch to Korea (test C).
  await controller.setCountry('JP');
  const jp = await controller.autoAssign(plan.slice(0, 2));
  check('Japan: two routes launched', jp.errors.length === 0 && live().length === 2, jp.errors.join('; '));
  const jpSessions = live();
  await ensurePagesRunning(jpSessions, routes, echoPort);
  const jpTokens = jpSessions.map(tokenOf);
  await waitTicks(jpTokens, 3);
  for (const s of jpSessions) {
    const ips = [...rec(tokenOf(s)).ips];
    check(`Japan: ${s.browserId} exits from its Japanese exit`, ips.length === 1 && byIp[ips[0]]?.country === 'JP' && s.verified,
      `seen=${ips.join(',')} verified=${s.verified}`);
  }
  check('Japan: the two routes use distinct exits', new Set(jpSessions.map(s => s.exitId)).size === 2,
    jpSessions.map(s => s.exitId).join(','));

  const sw = await controller.setCountry('KR');
  check('switching to Korea stopped every Japanese route and reassigned them', sw.stopped === 2 && sw.errors.length === 0,
    `stopped=${sw.stopped} errors=${sw.errors.join('; ')}`);
  const more = await controller.autoAssign(plan.slice(2, 4));
  check('Korea: the other routes launched', more.errors.length === 0, more.errors.join('; '));
  const kr = live();
  await ensurePagesRunning(kr, routes, echoPort);
  const krTokens = kr.map(tokenOf);
  const jpTicksAfterSwitch = jpTokens.map(t => rec(t).ticks.length);
  await waitTicks(krTokens, 4);
  await sleep(3000);
  check('no Japanese route survives the switch',
    jpTokens.every((t, i) => rec(t).ticks.length === jpTicksAfterSwitch[i]) &&
      !sessions.list().some(s => s.region === 'ap-northeast-1'),
    jpTokens.map(t => rec(t).ticks.length).join(','));

  // --- Korea: 4 routes on 3 exits (tests A and B).
  const krExits = kr.map(s => s.exitId);
  check('Korea: four verified routes', kr.length === 4 && kr.every(s => s.verified), `${kr.length} ${krExits.join(',')}`);
  check('Korea: distinct exits first, then fair sharing', new Set(krExits.slice(0, 3)).size === 3 && krExits.every(x => x?.startsWith('sel')),
    krExits.join(','));
  for (const s of kr) {
    const ips = [...rec(tokenOf(s)).ips];
    const want = byId[s.exitId]?.exitIp;
    check(`Korea: ${s.browserId}/${s.exitId} - every request left from its exit`, ips.length === 1 && ips[0] === want && s.exitIp === want,
      `seen=${ips.join(',')} measured=${s.exitIp} expected=${want}`);
    check(`Korea: ${s.browserId}/${s.exitId} - page loaded through the route (remote DNS)`, rec(tokenOf(s)).load,
      `ticks=${rec(tokenOf(s)).ticks.length} blobs=${rec(tokenOf(s)).blobs}`);
  }

  // Overhead under load.
  const usage = gateway.pid ? processUsage(gateway.pid) : {error: 'no pid'};
  const stats = await gateway.stats();
  const total = stats.reduce((a, s) => a + s.bytesDown + s.bytesUp, 0);
  results.overhead = {...usage, bytes: total, sessions: stats.length};
  check('gateway memory stays small', typeof usage.rssMB === 'number' && usage.rssMB < 200,
    `rss=${usage.rssMB?.toFixed?.(1)}MB cpu=${usage.cpuSeconds}s bytes=${total}`);

  // Leak checks on the Korean routes.
  for (const s of kr) {
    const r = rec(tokenOf(s));
    const w = webrtcLeaks(r.webrtc);
    check(`${s.browserId}/${s.exitId}: WebRTC exposes no local or public address`, w.ok, w.detail);
    check(`${s.browserId}/${s.exitId}: IPv6 target not reachable`, r.ipv6 === 'blocked', String(r.ipv6));
  }

  // A route whose measured exit differs from the assigned exit is refused.
  {
    let err = null;
    try {
      await sessions.launch({
        browserId: plan[0], region: 'ap-northeast-2', regionLabel: 'mismatch', exitId: 'sel1', exitLabel: 'SEL1',
        expectedExitIp: byId.sel2.exitIp, mode: 'pinned', accessKey: byId.sel1.key,
        startUrl: `http://${TEST_HOST}:${echoPort}/page?s=mismatch`,
      });
    } catch (e) {
      err = e.message;
    }
    check('a mismatched exit IP refuses the route (no browser started)', !!err && /verification failed/i.test(err) && !records.has('mismatch'), err ?? 'launched');
  }

  // Local access.
  {
    const s = kr[0];
    const st = () => gateway.stats().then(x => x.find(y => y.session === s.id));
    const port = (await st())?.port;
    const before = (await st())?.refused ?? 0;
    const local = await socksGreetingAnswered(port);
    const after = (await st())?.refused ?? 0;
    check('a non-browser local process is refused', !local.answered && after > before, `answered=${local.answered} refused ${before}->${after}`);
    const lan = lanAddress();
    if (lan) {
      const r = await socksGreetingAnswered(port, lan);
      check('the gateway is not reachable on the LAN address', !r.connected, `${lan}:${port} ${r.error ?? 'connected'}`);
    }
  }

  // --- One Korean exit dies (test D).
  const victim = kr.find(s => s.exitId === 'sel2') ?? kr[1];
  const victimExit = byId[victim.exitId];
  kill(victimExit.proc);
  victimExit.down = true;
  const before = new Map(kr.map(s => [s.id, rec(tokenOf(s)).ticks.length]));
  await sleep(8000);
  const grew = s => rec(tokenOf(s)).ticks.length - before.get(s.id);
  const vNow = sessions.list().find(s => s.id === victim.id);
  check(`exit down: ${victim.browserId}/${victim.exitId} route failed and is blocked`, vNow?.status === 'failed' && !vNow.verified && grew(victim) === 0,
    `status=${vNow?.status} error=${vNow?.error} new ticks=${grew(victim)}`);
  check(`exit down: ${victim.browserId} never left from another exit or country`,
    [...rec(tokenOf(victim)).ips].every(ip => ip === victimExit.exitIp), [...rec(tokenOf(victim)).ips].join(','));
  for (const s of kr.filter(x => x !== victim)) {
    check(`exit down: ${s.browserId}/${s.exitId} keeps working`, grew(s) >= 6, `new ticks=${grew(s)}`);
  }
  // Failover off: nothing moves.
  check('failover off: the failed route stays stopped', (await controller.handleFailures(sessions.list())).length === 0 &&
    sessions.list().filter(s => s.status === 'connected').length === 3);
  // Failover on: the route moves to another Korean exit, with a notice.
  controller.failover = true;
  const notices = await controller.handleFailures(await backend.list());
  const moved = live().find(s => s.browserId === victim.browserId && !kr.some(k => k.id === s.id));
  if (moved) {
    await waitTicks([tokenOf(moved)], 3, 45000);
  }
  const movedIps = moved ? [...rec(tokenOf(moved)).ips] : [];
  check('failover on: moved to another Korean exit only, with a notice',
    notices.length === 1 && !!moved && byId[moved.exitId]?.country === 'KR' && moved.exitId !== victim.exitId &&
      movedIps.length === 1 && movedIps[0] === byId[moved.exitId].exitIp,
    `${notices.join(' ')} -> ${moved?.exitId} seen=${movedIps.join(',')}`);

  await realServerCheck(gateway);

  // Stop everything (browsers flush their logs on exit), then read the leak logs.
  await sessions.stopAll();
  await sleep(2000);
  for (const [, r] of routes) {
    if (r.kind !== 'chromium' || !fs.existsSync(r.netlog)) continue;
    const a = analyzeNetLog(r.netlog);
    check(`${r.browserId} (${r.exitIp}): net-log shows no local DNS, QUIC or UDP packets`, a.ok, a.detail);
  }
  if (plan.includes('firefox')) {
    const a = analyzeFirefoxDnsLog(path.join(WORK, 'firefox-dns'));
    check('firefox: no local DNS lookup of the test name', a.ok, a.detail);
  }

  results.sessions = [...routes.values()].map(r => ({browser: r.browserId, exit: r.exitIp, ticks: rec(r.token).ticks.length}));
  gateway.shutdown();
  for (const e of exits) kill(e.proc);
  echo.close();
}

const timer = setTimeout(() => {
  check('test finished in time', false, '6 minutes');
  finish();
}, 6 * 60 * 1000);

function finish() {
  clearTimeout(timer);
  if (process.env.RESULTS) fs.writeFileSync(process.env.RESULTS, JSON.stringify(results, null, 2));
  console.log(failures.length ? `${failures.length} check(s) failed` : 'All Browser Routing checks passed.');
  process.exit(failures.length ? 1 : 0);
}

main().then(finish, e => {
  check('test ran', false, e.stack ?? e);
  finish();
});
