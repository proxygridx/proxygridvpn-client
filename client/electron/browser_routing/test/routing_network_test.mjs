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

// Browser Routing network test with real browsers and real packets (CI only).
//
// Several Shadowsocks servers run locally, each sending its outbound connections from its own
// loopback address (127.0.0.11, .12, ...): that address is the "exit IP" a page sees. Each server
// resolves the made-up name exit-echo.test, which does not exist anywhere else, so a page can only
// load if its browser sent the name through its route (remote DNS).
//
// The servers model one country with three exits (KR #1, #2, #3). The test launches the installed
// browsers at the same time with the app's own launcher code (client/electron/browser_routing):
// Chrome on KR #1, Firefox on KR #2, Edge on KR #3, and a fourth Chromium session sharing KR #1's
// key on its own gateway. It checks:
//   - every request of a session arrives from that session's exit, and the gateway's own exit IP
//     measurement agrees;
//   - a launch whose server-reported exit IP does not match the measured one is refused;
//   - killing one exit's server blocks only that browser (fail closed, never direct, no move to
//     another exit); the others keep loading;
//   - sticky sessions: switching one session to another exit restarts only that browser;
//   - IPv6 is refused in managed sessions;
//   - no local DNS, QUIC or non-proxied UDP in Chromium's net-log; Firefox's DNS log has no
//     lookup of the test name; WebRTC exposes no host or server-reflexive candidates;
//   - the gateway refuses a non-browser local process and is not reachable on the LAN address;
//   - the gateway's memory and CPU use under load;
//   - optionally (OUTLINE_SS_SERVER), compatibility with a real outline-ss-server and the
//     runner's real public IP through it.
//
// Usage: node routing_network_test.mjs   (environment: see below)
//   BR_JS             directory with the compiled launcher modules (browsers.js, sessions.js, ...)
//   PG_GATEWAY        path to the pg-gateway binary
//   SS_SERVER         path to the ss-test-server binary
//   OUTLINE_SS_SERVER optional path to outline-ss-server
//   BROWSERS          optional comma-separated browser ids (default: chrome,edge,firefox + a
//                     fourth Chromium session)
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
const {detectBrowsers} = require(path.join(BR, 'browsers.js'));
const {GatewayClient} = require(path.join(BR, 'gateway_client.js'));
const {BrowserRoutingSessions} = require(path.join(BR, 'sessions.js'));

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

async function startExit(index) {
  const port = await freePort();
  const secret = randomBytes(12).toString('hex');
  const exitIp = `127.0.0.${11 + index}`;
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
  proc.stderr.on('data', () => {});
  await waitForPort(port);
  const user = Buffer.from(`${CIPHER}:${secret}`).toString('base64url');
  return {index, port, exitIp, proc, key: `ss://${user}@127.0.0.1:${port}`};
}

async function waitForPort(port, timeoutMs = 10000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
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
    const direct = (await (await fetch('https://api.ipify.org')).text()).trim();
    const viaGateway = await gateway.exitIp('real', 'https://api.ipify.org');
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

async function main() {
  const {server: echo, port: echoPort} = await startEcho();
  const all = detectBrowsers();
  console.log('detected browsers:', all.map(b => `${b.id}=${b.path}`).join(', ') || 'none');
  const wanted = (process.env.BROWSERS ?? 'chrome,edge,firefox').split(',').map(s => s.trim()).filter(Boolean);
  const plan = wanted.map(id => all.find(b => b.id === id)).filter(Boolean);
  for (const id of wanted) if (!all.find(b => b.id === id)) note(`browser not installed: ${id}`);
  // A fourth Chromium session: another installed Chromium browser, or a second Chrome profile.
  const fourth = all.find(b => b.kind === 'chromium' && !plan.some(p => p.id === b.id)) ??
    plan.find(b => b.kind === 'chromium');
  if (fourth) plan.push(fourth);
  check('at least three browser sessions are available', plan.length >= 3, plan.map(b => b.id).join(','));

  // One country, three exits; the fourth session shares KR #1.
  const exits = [];
  for (let i = 0; i < 3; i++) exits.push(await startExit(i));
  const exitFor = (browser, i) => {
    if (i >= 3) return exits[0];
    if (browser.id === 'chrome') return exits[0];
    if (browser.id === 'firefox') return exits[1];
    if (browser.id === 'edge') return exits[2];
    return exits[i % 3];
  };

  const gateway = new GatewayClient(process.env.PG_GATEWAY);
  const hello = await gateway.hello();
  console.log('gateway:', JSON.stringify(hello));
  const sessions = new BrowserRoutingSessions({
    gateway,
    profilesDir: path.join(WORK, 'profiles'),
    exitIpUrl: `http://${TEST_HOST}:${echoPort}/ip`,
    exitGraceMs: 1000,
    browsers: () => all,
    extraArgs: b => (b.kind === 'firefox' ? ['-headless'] : ['--headless=new', '--disable-gpu']),
  });

  // Firefox DNS log (applies to Firefox only; Chromium ignores it).
  const mozLog = path.join(WORK, 'firefox-dns');
  process.env.MOZ_LOG = 'nsHostResolver:5';
  process.env.MOZ_LOG_FILE = mozLog;

  // Launch everything at the same time.
  const launches = plan.map((browser, i) => {
    const token = `t${i}${randomBytes(3).toString('hex')}`;
    const netlog = path.join(WORK, `netlog-${i}.json`);
    return {browser, token, netlog, exit: exitFor(browser, i)};
  });
  const t0 = Date.now();
  const launched = await Promise.allSettled(
    launches.map(l =>
      sessions.launch({
        browserId: l.browser.id,
        region: 'ap-northeast-2',
        regionLabel: `Seoul · KR #${l.exit.index + 1}`,
        exitId: `sel${l.exit.index + 1}`,
        exitLabel: `KR #${l.exit.index + 1}`,
        expectedExitIp: l.exit.exitIp,
        mode: 'pinned',
        accessKey: l.exit.key,
        startUrl: `http://${TEST_HOST}:${echoPort}/page?s=${l.token}`,
        extraArgs: l.browser.kind === 'chromium' ? [`--log-net-log=${l.netlog}`] : [],
      })
    )
  );
  console.log(`launched ${launched.length} sessions in ${Date.now() - t0} ms`);
  launched.forEach((r, i) => {
    const l = launches[i];
    if (r.status === 'fulfilled') {
      l.session = r.value;
      check(
        `${l.browser.id}#${i}: gateway exit IP matches its exit`,
        r.value.exitIp === l.exit.exitIp,
        `measured=${r.value.exitIp} expected=${l.exit.exitIp}`
      );
    } else {
      check(`${l.browser.id}#${i}: launched`, false, r.reason?.message ?? r.reason);
    }
  });
  const live = launches.filter(l => l.session);

  // Wait for every page to load, report WebRTC and start ticking.
  const deadline = Date.now() + 60000;
  while (Date.now() < deadline && live.some(l => rec(l.token).ticks.length < 4)) await sleep(500);
  for (const l of live) {
    const r = rec(l.token);
    check(`${l.browser.id}#${launches.indexOf(l)}: page loaded through its route (remote DNS)`, r.load && r.ticks.length >= 4,
      `load=${r.load} ticks=${r.ticks.length} blobs=${r.blobs}`);
  }

  // Overhead under load (pages fetched 10 MB each).
  await sleep(3000);
  const usage = gateway.pid ? processUsage(gateway.pid) : {error: 'no pid'};
  const stats = await gateway.stats();
  const total = stats.reduce((a, s) => a + s.bytesDown + s.bytesUp, 0);
  results.overhead = {...usage, bytes: total, sessions: stats.length};
  console.log('gateway overhead:', JSON.stringify(results.overhead));
  check('gateway memory stays small', typeof usage.rssMB === 'number' && usage.rssMB < 200,
    `rss=${usage.rssMB?.toFixed?.(1)}MB cpu=${usage.cpuSeconds}s bytes=${total}`);

  // Exit consistency: each session's requests come only from its exit.
  for (const l of live) {
    const ips = [...rec(l.token).ips];
    check(`${l.browser.id}#${launches.indexOf(l)}: every request left from its exit`, ips.length === 1 && ips[0] === l.exit.exitIp,
      `seen=${ips.join(',')} expected=${l.exit.exitIp}`);
  }

  // WebRTC.
  for (const l of live) {
    const w = webrtcLeaks(rec(l.token).webrtc);
    check(`${l.browser.id}#${launches.indexOf(l)}: WebRTC exposes no local or public address`, w.ok, w.detail);
  }

  // A key whose server-reported exit differs from where traffic actually leaves is refused.
  {
    const browser = plan[0];
    const before = sessions.list().length;
    let err = null;
    try {
      await sessions.launch({
        browserId: browser.id,
        region: 'ap-northeast-2',
        regionLabel: 'mismatch test',
        exitId: 'sel1',
        expectedExitIp: exits[1].exitIp,
        mode: 'pinned',
        accessKey: exits[0].key,
        startUrl: `http://${TEST_HOST}:${echoPort}/page?s=mismatch`,
      });
    } catch (e) {
      err = e.message;
    }
    check('a mismatched exit IP refuses the launch (no browser started)',
      !!err && /mismatch/i.test(err) && sessions.list().length === before && !records.has('mismatch'), err ?? 'launched');
  }

  // IPv6 is not routed in managed sessions.
  for (const l of live) {
    const v6 = rec(l.token).ipv6;
    check(`${l.browser.id}#${launches.indexOf(l)}: IPv6 target not reachable`, v6 === 'blocked', String(v6));
  }

  // Local access: a non-browser process and the LAN address.
  if (live[0]) {
    const port = (await gateway.stats()).find(s => s.session === live[0].session.id)?.port;
    const before = (await gateway.stats()).find(s => s.session === live[0].session.id)?.refused ?? 0;
    const local = await socksGreetingAnswered(port);
    const after = (await gateway.stats()).find(s => s.session === live[0].session.id)?.refused ?? 0;
    check('a non-browser local process is refused', !local.answered && after > before,
      `answered=${local.answered} refused ${before}->${after}`);
    const lan = lanAddress();
    if (lan) {
      const r = await socksGreetingAnswered(port, lan);
      check('the gateway is not reachable on the LAN address', !r.connected, `${lan}:${port} ${r.error ?? 'connected'}`);
    } else {
      note('no LAN address to test');
    }
  }

  // Fail closed: kill the first session's exit server.
  if (live.length >= 2) {
    const victim = live.find(l => l.exit.index === 1) ?? live[0];
    kill(victim.exit.proc);
    await sleep(3000);
    const counts = new Map(live.map(l => [l.token, rec(l.token).ticks.length]));
    await sleep(6000);
    const grew = l => rec(l.token).ticks.length - counts.get(l.token);
    check(`${victim.browser.id}: blocked after its exit server died (fail closed)`, grew(victim) === 0, `new ticks=${grew(victim)}`);
    for (const l of live.filter(x => x !== victim)) {
      check(`${l.browser.id}#${launches.indexOf(l)}: still routed while another exit is down`, grew(l) >= 6, `new ticks=${grew(l)}`);
    }
    const st = sessions.list().find(s => s.id === victim.session.id);
    check(`${victim.browser.id}: session shows the upstream as down`, st?.status === 'upstream_down', st?.status);
    check(`${victim.browser.id}: did not move to another exit (no request from another address)`,
      [...rec(victim.token).ips].every(ip => ip === victim.exit.exitIp), [...rec(victim.token).ips].join(','));

    // Sticky sessions: switch one running session (a Chromium on KR #1) to KR #3. Only that
    // browser restarts; the others keep their exits and keep loading.
    const mover = live.find(l => l !== victim && l.exit.index === 0 && l.browser.kind === 'chromium');
    if (mover) {
      const others = live.filter(l => l !== victim && l !== mover);
      const c2 = new Map(others.map(l => [l.token, rec(l.token).ticks.length]));
      await sessions.stop(mover.session.id);
      const moved = {...mover, token: `m${randomBytes(3).toString('hex')}`, exit: exits[2]};
      try {
        moved.session = await sessions.launch({
          browserId: mover.browser.id,
          region: 'ap-northeast-2',
          regionLabel: 'Seoul · KR #3',
          exitId: 'sel3',
          expectedExitIp: exits[2].exitIp,
          mode: 'pinned',
          accessKey: exits[2].key,
          startUrl: `http://${TEST_HOST}:${echoPort}/page?s=${moved.token}`,
        });
        const end = Date.now() + 45000;
        while (Date.now() < end && rec(moved.token).ticks.length < 4) await sleep(500);
        const ips = [...rec(moved.token).ips];
        check(`${mover.browser.id}: switched session leaves from the new exit`, ips.length === 1 && ips[0] === exits[2].exitIp,
          `seen=${ips.join(',')} ticks=${rec(moved.token).ticks.length}`);
        const oldTicks = rec(mover.token).ticks.length;
        await sleep(3000);
        check(`${mover.browser.id}: the old session sends nothing after the switch`, rec(mover.token).ticks.length === oldTicks);
      } catch (e) {
        check(`${mover.browser.id}: switched session launched`, false, e.message);
      }
      for (const l of others) {
        const grew2 = rec(l.token).ticks.length - c2.get(l.token);
        const ips = [...rec(l.token).ips];
        check(`${l.browser.id}#${launches.indexOf(l)}: kept its exit while another session switched (sticky)`,
          grew2 >= 5 && ips.length === 1 && ips[0] === l.exit.exitIp, `new ticks=${grew2} seen=${ips.join(',')}`);
      }
    } else {
      note('no second Chromium session on KR #1 to switch');
    }
  }

  await realServerCheck(gateway);

  // Stop everything (browsers flush their logs on exit), then read the leak logs.
  await sessions.stopAll();
  await sleep(2000);
  for (const l of live) {
    if (l.browser.kind === 'chromium') {
      const a = analyzeNetLog(l.netlog);
      check(`${l.browser.id}#${launches.indexOf(l)}: net-log shows no local DNS, QUIC or direct UDP`, a.ok, a.detail);
    }
  }
  if (live.some(l => l.browser.kind === 'firefox')) {
    const a = analyzeFirefoxDnsLog(mozLog);
    check('firefox: no local DNS lookup of the test name', a.ok, a.detail);
  }

  results.sessions = live.map(l => ({browser: l.browser.id, exit: l.exit.exitIp, measured: l.session.exitIp, ticks: rec(l.token).ticks.length}));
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
