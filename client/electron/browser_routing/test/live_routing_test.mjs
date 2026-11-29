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

// Live Browser Routing test on real ProxyGrid exits (manual workflow only; dedicated test
// account). No mocks: the real sign-in, account, pools API, controller, launcher and pg-gateway
// from this checkout, and real browsers loading real sites.
//
//   A  country = South Korea, Auto Assign, 4 browsers -> 4 distinct KR exits. Each browser's public
//      IPv4, read by two independent IP-check sites inside that browser, equals its exit's
//      registry IPv4, and every exit is in the KR pool. Leak checks on real sites: DNS (no local
//      lookups in Chromium's net-log / Firefox's resolver log), WebRTC (STUN), IPv6.
//   D  one route's upstream is cut by revoking that route's own key (the test account's only;
//      no other user is touched): that route fails and stays blocked (no fallback, failover off),
//      the others keep their exits.
//   B  2 exits pinned for 4 browsers: shared 2+2, every browser on its pinned exit.
//   Q  bytes: the account's used_bytes grows by the routed traffic (nodes report every ~60 s).
//
// Env: BR_JS (tsc output), PG_GATEWAY, PG_LIVE_EMAIL, PG_LIVE_PASSWORD, PROXYGRID_COGNITO_REGION,
// PROXYGRID_USER_POOL_ID, PROXYGRID_USER_POOL_CLIENT_ID, PROXYGRID_API_URL (optional),
// BROWSERS (default chrome,coccoc,firefox,edge), REQUIRE_BROWSERS, MIN_KR_EXITS (default 4),
// RESULTS (JSON path). Secrets are never printed: the email and every access key are masked
// with ::add-mask:: before use.

import {randomBytes} from 'node:crypto';
import * as fs from 'node:fs';
import {createRequire} from 'node:module';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';

import {BidiBrowser, CdpBrowser} from './devtools.mjs';

const require = createRequire(import.meta.url);
const BR = process.env.BR_JS;
const EL = path.join(BR, 'electron', 'browser_routing');
const PG = path.join(BR, 'web', 'app', 'proxygrid');
const {detectBrowsers} = require(path.join(EL, 'browsers.js'));
const {GatewayClient} = require(path.join(EL, 'gateway_client.js'));
const {BrowserRoutingSessions} = require(path.join(EL, 'sessions.js'));
const {BrowserRoutingController} = require(path.join(PG, 'browser_routing.js'));
const {ProxyGridAccount} = require(path.join(PG, 'account.js'));
const {ProxyGridApi, DEFAULT_API_BASE} = require(path.join(PG, 'api.js'));
const {CognitoClient} = require(path.join(PG, 'cognito.js'));
const {ProxyGridSession} = require(path.join(PG, 'session.js'));
const {catalogFromLocations, countryExits} = require(path.join(PG, 'exits.js'));

const WORK = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-live-'));
const COUNTRY = 'KR';
const IP_SITES = [
  {name: 'api.ipify.org', url: 'https://api.ipify.org/?format=json', parse: t => JSON.parse(t).ip},
  {name: 'checkip.amazonaws.com', url: 'https://checkip.amazonaws.com/', parse: t => t.trim()},
];
const COUNTRY_SITE = 'https://ipinfo.io/json';
const RESOLVER_SITE = 'http://edns.ip-api.com/json';
const LEAK_PAGE = 'https://api.ipify.org/?format=json';
const VISITED_HOSTS = ['api.ipify.org', 'api64.ipify.org', 'api6.ipify.org', 'checkip.amazonaws.com', 'ipinfo.io', 'edns.ip-api.com'];

const results = {country: COUNTRY, exits: [], testA: [], testB: [], testD: null, quota: null, checks: [], notes: []};
const failures = [];
function check(name, ok, detail = '') {
  results.checks.push({name, ok, detail: String(detail)});
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
  if (!ok) failures.push(name);
}
function note(msg) {
  results.notes.push(msg);
  console.log(`NOTE  ${msg}`);
}
function mask(value) {
  if (process.env.GITHUB_ACTIONS && value) console.log(`::add-mask::${value}`);
}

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

// --- Leak analysis (same rules as the CI network test, for the real hosts visited here).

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
  const udpTarget = new Map();
  for (const e of log.events) {
    if (name(e) === 'UDP_CONNECT' && e.params?.address) udpTarget.set(e.source?.id, e.params.address);
  }
  let localDns = 0;
  let quicSessions = 0;
  let udpSent = 0;
  for (const e of log.events) {
    const n = name(e);
    const p = JSON.stringify(e.params ?? {});
    if (/^HOST_RESOLVER_(MANAGER_JOB|DNS_TASK|SYSTEM_TASK)/.test(n) && VISITED_HOSTS.some(h => p.includes(h))) localDns++;
    if (n === 'QUIC_SESSION') quicSessions++;
    if (n === 'UDP_BYTES_SENT' && !isLocal(e.params?.address ?? udpTarget.get(e.source?.id))) udpSent++;
  }
  return {
    ok: localDns === 0 && quicSessions === 0 && udpSent === 0,
    detail: `events=${log.events.length} localDns=${localDns} quicSessions=${quicSessions} udpPacketsSent=${udpSent}`,
  };
}

function analyzeFirefoxDnsLog(prefix) {
  const dir = path.dirname(prefix);
  const base = path.basename(prefix);
  const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter(f => f.startsWith(base)) : [];
  if (!files.length) return {ok: false, detail: 'no Firefox DNS log written'};
  let hits = 0;
  for (const f of files) {
    for (const l of fs.readFileSync(path.join(dir, f), 'utf8').split('\n')) {
      if (VISITED_HOSTS.some(h => l.includes(h)) && /resolv|lookup|getaddrinfo/i.test(l)) hits++;
    }
  }
  return {ok: hits === 0, detail: `files=${files.length} lookups=${hits}`};
}

function webrtcLeaks(cands, directIp) {
  if (!Array.isArray(cands)) return {ok: false, detail: 'no WebRTC result'};
  const bad = cands.filter(c => {
    if (typeof c !== 'string' || c.startsWith('error')) return false;
    if (directIp && c.includes(directIp)) return true;
    const typ = /typ (\w+)/.exec(c)?.[1];
    const addr = c.split(' ')[4] ?? '';
    if (typ === 'host') return !addr.endsWith('.local');
    return typ === 'srflx' || typ === 'prflx';
  });
  return {ok: bad.length === 0, detail: `candidates=${cands.length} leaking=${bad.length}`};
}

const WEBRTC_PROBE = `(async () => {
  const out = [];
  try {
    const pc = new RTCPeerConnection({iceServers: [{urls: 'stun:stun.l.google.com:19302'}]});
    pc.createDataChannel('probe');
    pc.onicecandidate = e => { if (e.candidate && e.candidate.candidate) out.push(e.candidate.candidate); };
    await pc.setLocalDescription(await pc.createOffer());
    await new Promise(r => setTimeout(r, 6000));
    pc.close();
  } catch (e) { out.push('error ' + e); }
  return JSON.stringify(out);
})()`;

const IPV6_PROBE = `(async () => {
  const r = {};
  try { await fetch('https://api6.ipify.org/?format=json', {mode: 'no-cors', cache: 'no-store'}); r.v6only = 'reachable'; }
  catch (e) { r.v6only = 'blocked'; }
  try { r.dual = (await (await fetch('https://api64.ipify.org/?format=json', {cache: 'no-store'})).json()).ip; }
  catch (e) { r.dual = 'error ' + e; }
  return JSON.stringify(r);
})()`;

const BODY_TEXT = 'JSON.stringify(document.body ? document.body.innerText : "")';

/** The public IPv4 each site sees from inside this browser. */
async function measure(dev) {
  const out = {};
  for (const site of IP_SITES) {
    const nav = await dev.navigate(`${site.url}${site.url.includes('?') ? '&' : '?'}n=${randomBytes(4).toString('hex')}`);
    if (!nav.ok) {
      out[site.name] = `error: ${nav.error}`;
      continue;
    }
    try {
      out[site.name] = site.parse(await dev.evaluate(BODY_TEXT));
    } catch (e) {
      out[site.name] = `error: ${e.message}`;
    }
  }
  return out;
}

async function directPublicIp() {
  try {
    return (await (await fetch('https://api.ipify.org/?format=json')).json()).ip;
  } catch {
    return null;
  }
}

async function main() {
  for (const v of ['PG_LIVE_EMAIL', 'PG_LIVE_PASSWORD', 'PROXYGRID_USER_POOL_ID', 'PROXYGRID_USER_POOL_CLIENT_ID']) {
    if (!process.env[v]) throw new Error(`${v} is not set`);
  }
  mask(process.env.PG_LIVE_EMAIL);
  mask(process.env.PG_LIVE_PASSWORD);

  // --- Sign in and account (the app's own code).
  const store = new Map();
  const memStorage = {
    getItem: k => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: k => store.delete(k),
  };
  const cognito = new CognitoClient({
    region: process.env.PROXYGRID_COGNITO_REGION || 'ap-northeast-1',
    userPoolId: process.env.PROXYGRID_USER_POOL_ID,
    clientId: process.env.PROXYGRID_USER_POOL_CLIENT_ID,
  });
  const session = new ProxyGridSession(cognito, memStorage);
  const state = await session.signIn(process.env.PG_LIVE_EMAIL, process.env.PG_LIVE_PASSWORD);
  check('test account signs in', state.kind === 'signedIn', state.kind);
  if (state.kind !== 'signedIn') return;
  const api = new ProxyGridApi(() => session.getIdToken(), process.env.PROXYGRID_API_URL || DEFAULT_API_BASE);
  const servers = {add: async () => {}, forget: async () => {}, getAll: () => [], getAccessKey: () => undefined};
  const prefs = new Map();
  const account = new ProxyGridAccount(session, api, servers, {get: k => prefs.get(k) ?? null, set: (k, v) => prefs.set(k, v)});
  await account.refresh();
  const status0 = account.current.status;
  check('account status loads', !!status0, account.current.error ?? '');
  if (!status0) return;
  note(`plan=${status0.plan?.id} used_bytes=${status0.used_bytes} remaining_bytes=${status0.remaining_bytes}`);

  // Every access key is masked before anything can print it.
  const routingKey = account.routingKey.bind(account);
  account.routingKey = async (...args) => {
    const k = await routingKey(...args);
    mask(k.accessKey);
    mask(k.accessKey.split('/').pop()?.split('#')[0]);
    return k;
  };

  // --- The live KR pool.
  const locations = await account.routingLocations();
  check('GET /vpn/locations is live', !!locations, locations ? 'pools API' : '404');
  if (!locations) return;
  const pool = countryExits(catalogFromLocations(locations), COUNTRY);
  const healthy = pool.filter(e => e.available && e.ipv4);
  results.exits = pool.map(e => ({exitId: e.id, label: e.label, ipv4: e.ipv4, available: e.available}));
  console.log(`KR exits: ${pool.map(e => `${e.id}=${e.ipv4}${e.available ? '' : '(unavailable)'}`).join(' ') || 'none'}`);
  const minExits = Number(process.env.MIN_KR_EXITS ?? 4);
  check(`at least ${minExits} healthy KR exits are listed`, healthy.length >= minExits, `${healthy.length}: ${healthy.map(e => e.id).join(',')}`);
  if (healthy.length < minExits) return;
  const krIps = new Set(healthy.map(e => e.ipv4));

  // --- Browsers and gateway (the app's own launcher and pg-gateway).
  const all = detectBrowsers();
  console.log('detected browsers:', all.map(b => `${b.id}=${b.path}`).join(', ') || 'none');
  const wanted = (process.env.BROWSERS ?? 'chrome,coccoc,firefox,edge').split(',').map(s => s.trim()).filter(Boolean);
  const plan = wanted.filter(id => all.some(b => b.id === id));
  for (const id of wanted) if (!plan.includes(id)) note(`browser not installed, not tested here: ${id}`);
  for (const id of (process.env.REQUIRE_BROWSERS ?? '').split(',').filter(Boolean)) {
    check(`required browser installed: ${id}`, plan.includes(id), all.find(b => b.id === id)?.path ?? 'not found');
  }
  check('four browsers to route', plan.length >= 4, plan.join(','));
  if (plan.length < 4) return;

  const directIp = await directPublicIp();
  mask(directIp);
  note('runner direct public IP measured (masked); used to detect WebRTC/IPv6 leaks');

  const gateway = new GatewayClient(process.env.PG_GATEWAY);
  console.log('gateway:', JSON.stringify(await gateway.hello()));
  const sessions = new BrowserRoutingSessions({
    gateway,
    profilesDir: path.join(WORK, 'profiles'),
    browsers: () => all,
    extraArgs: b => (b.kind === 'firefox' ? ['-headless'] : ['--headless=new', '--disable-gpu']),
  });
  process.env.MOZ_LOG = 'nsHostResolver:5';
  process.env.MOZ_LOG_FILE = path.join(WORK, 'firefox-dns');

  const devs = new Map(); // session id -> {dev, kind, netlog}
  let n = 0;
  const backend = {
    browsers: async () => all.map(b => ({id: b.id, name: b.name, kind: b.kind})),
    launch: async req => {
      const browser = all.find(b => b.id === req.browserId);
      const port = await freePort();
      const netlog = path.join(WORK, `netlog-${n++}.json`);
      const extraArgs =
        browser?.kind === 'firefox'
          ? ['--remote-debugging-port', String(port)]
          : [`--remote-debugging-port=${port}`, `--log-net-log=${netlog}`];
      const s = await sessions.launch({...req, startUrl: 'about:blank', extraArgs});
      const dev = browser?.kind === 'firefox' ? new BidiBrowser(port) : new CdpBrowser(port);
      await dev.open();
      devs.set(s.id, {dev, kind: browser?.kind, netlog});
      return s;
    },
    list: async () => sessions.refreshStats(),
    checkExit: async id => sessions.checkExit(id),
    stop: async id => {
      devs.get(id)?.dev.close();
      return sessions.stop(id);
    },
  };
  const controller = new BrowserRoutingController(backend, account, async () => false);
  const live = () => sessions.list().filter(s => s.status === 'connected');
  const exitOf = s => healthy.find(e => e.id === s.exitId);

  // ---------------------------------------------------------------- Test A
  await controller.setCountry(COUNTRY);
  const a = await controller.autoAssign(plan.slice(0, 4));
  const routesA = live();
  check('A: four routes launched with Auto Assign', a.errors.length === 0 && routesA.length === 4, a.errors.join('; '));
  check('A: four distinct exits', new Set(routesA.map(s => s.exitId)).size === 4, routesA.map(s => s.exitId).join(','));
  const measuredIps = [];
  for (const s of routesA) {
    const exit = exitOf(s);
    const {dev} = devs.get(s.id);
    const m = await measure(dev);
    const seen = IP_SITES.map(site => m[site.name]);
    measuredIps.push(seen[0]);
    let country = null;
    if ((await dev.navigate(COUNTRY_SITE)).ok) {
      try {
        country = JSON.parse(await dev.evaluate(BODY_TEXT)).country ?? null;
      } catch {
        country = null;
      }
    }
    const ok = !!exit && seen.every(ip => ip === exit.ipv4) && s.verified && s.exitIp === exit.ipv4 && krIps.has(exit.ipv4);
    results.testA.push({browser: s.browserId, exit: s.exitId, expected: exit?.ipv4 ?? null, measured: m, gatewayCheck: s.exitIp, ipinfoCountry: country, ok});
    check(`A: ${s.browserId} -> ${s.exitId}: both IP sites see the exit's registry IPv4`, ok,
      `${IP_SITES.map(site => `${site.name}=${m[site.name]}`).join(' ')} expected=${exit?.ipv4} app-check=${s.exitIp} ipinfo-country=${country}`);
  }
  check('A: the four measured IPs are distinct', new Set(measuredIps).size === 4, measuredIps.join(','));
  check('A: every measured IP is in the KR pool', measuredIps.every(ip => krIps.has(ip)), measuredIps.join(','));

  // Leak checks on real sites, per browser.
  for (const s of routesA) {
    const {dev, kind} = devs.get(s.id);
    const exit = exitOf(s);
    if (!(await dev.navigate(LEAK_PAGE)).ok) {
      check(`A leaks: ${s.browserId} test page loads`, false);
      continue;
    }
    const wr = webrtcLeaks(await dev.evaluate(WEBRTC_PROBE, 30000), directIp);
    check(`A leaks: ${s.browserId} WebRTC exposes no local or public address`, wr.ok, wr.detail);
    const v6 = await dev.evaluate(IPV6_PROBE);
    check(`A leaks: ${s.browserId} IPv6-only site unreachable, dual-stack site sees the exit IPv4`,
      v6.v6only === 'blocked' && v6.dual === exit?.ipv4, `v6only=${v6.v6only} dual=${v6.dual === exit?.ipv4 ? 'exit IPv4' : v6.dual}`);
    if ((await dev.navigate(RESOLVER_SITE)).ok) {
      try {
        const d = JSON.parse(await dev.evaluate(BODY_TEXT));
        note(`${s.browserId}: DNS resolver seen by edns.ip-api.com: ${d.dns?.geo ?? '?'} (${d.dns?.ip === directIp ? 'runner IP!' : 'not the runner'})`);
      } catch {
        note(`${s.browserId}: edns.ip-api.com gave no readable answer`);
      }
    }
    if (kind !== 'firefox') {
      const nl = analyzeNetLog(devs.get(s.id).netlog);
      // The net-log is complete only once the browser exits; checked again after stopAll below.
      results.notes.push(`${s.browserId} net-log so far: ${nl.detail}`);
    }
  }

  // ---------------------------------------------------------------- Test D
  const victim = routesA[routesA.length - 1];
  const others = routesA.filter(s => s.id !== victim.id);
  const victimExit = exitOf(victim);
  const reused = await api.createSelectorKey({exit_id: victim.exitId});
  mask(reused.ssconf_url);
  check('D: the victim route key is the reused pinned key', reused.reused === true && reused.key?.exit?.exit_id === victim.exitId,
    `reused=${reused.reused} exit=${reused.key?.exit?.exit_id}`);
  await api.revokeKey(reused.key.key_id);
  note(`D: revoked the test account's own key for ${victim.exitId} (no other user's key is touched)`);
  const dStart = Date.now();
  let victimState = null;
  while (Date.now() - dStart < 5 * 60 * 1000) {
    await sleep(15000);
    victimState = await controller.checkExit(victim.id).catch(e => ({status: 'error', error: e.message}));
    if (victimState.status !== 'connected') break;
  }
  const dSeconds = Math.round((Date.now() - dStart) / 1000);
  check('D: the cut route is marked failed', victimState?.status === 'failed', `after ${dSeconds}s: ${victimState?.status} ${victimState?.error ?? ''}`);
  const vm = await measure(devs.get(victim.id).dev);
  const vBlocked = IP_SITES.every(site => String(vm[site.name]).startsWith('error'));
  check('D: the cut browser is blocked (no fallback to another exit, country or direct)', vBlocked,
    IP_SITES.map(site => `${site.name}=${String(vm[site.name]).startsWith('error') ? 'blocked' : vm[site.name]}`).join(' '));
  const after = [];
  for (const s of others) {
    const m = await measure(devs.get(s.id).dev);
    const ok = IP_SITES.every(site => m[site.name] === exitOf(s)?.ipv4);
    after.push({browser: s.browserId, exit: s.exitId, ok});
    check(`D: ${s.browserId} keeps its exit ${s.exitId}`, ok, IP_SITES.map(site => `${site.name}=${m[site.name]}`).join(' '));
  }
  const victimNow = sessions.list().find(s => s.id === victim.id);
  check('D: failover is off by default (the cut route was not moved)', victimNow?.exitId === victim.exitId && victimNow?.status === 'failed',
    `${victimNow?.exitId} ${victimNow?.status}`);
  results.testD = {browser: victim.browserId, exit: victim.exitId, expected: victimExit?.ipv4, secondsToFail: dSeconds, state: victimState?.status, blocked: vBlocked, others: after};

  // Net-logs are complete once the browsers have exited.
  const netlogs = [...devs.values()].filter(d => d.kind !== 'firefox').map(d => d.netlog);
  const routeNames = new Map(routesA.map(s => [devs.get(s.id)?.netlog, s.browserId]));
  await controller.stopAll();
  await sleep(2000);
  for (const file of netlogs) {
    const r = analyzeNetLog(file);
    check(`A leaks: ${routeNames.get(file) ?? 'chromium'} net-log shows no local DNS, QUIC or UDP for the real sites`, r.ok, r.detail);
  }
  if (plan.slice(0, 4).includes('firefox')) {
    const f = analyzeFirefoxDnsLog(path.join(WORK, 'firefox-dns'));
    check('A leaks: firefox made no local DNS lookups of the real sites', f.ok, f.detail);
  }

  // ---------------------------------------------------------------- Test B
  const twoExits = controller.exits().filter(e => e.available && e.id !== victim.exitId).slice(0, 2);
  check('B: two healthy exits to pin', twoExits.length === 2, twoExits.map(e => e.id).join(','));
  if (twoExits.length === 2) {
    const errs = [];
    for (const [i, id] of plan.slice(0, 4).entries()) {
      try {
        await controller.launch(id, twoExits[i % 2].key);
      } catch (e) {
        errs.push(`${id}: ${e.message}`);
      }
    }
    const routesB = live();
    check('B: four routes on two pinned exits', errs.length === 0 && routesB.length === 4, errs.join('; '));
    const counts = {};
    for (const s of routesB) counts[s.exitId] = (counts[s.exitId] ?? 0) + 1;
    check('B: shared fairly (2 + 2)', Object.values(counts).length === 2 && Object.values(counts).every(c => c === 2), JSON.stringify(counts));
    for (const s of routesB) {
      const exit = exitOf(s);
      const m = await measure(devs.get(s.id).dev);
      const ok = !!exit && IP_SITES.every(site => m[site.name] === exit.ipv4) && krIps.has(exit.ipv4);
      results.testB.push({browser: s.browserId, exit: s.exitId, expected: exit?.ipv4 ?? null, measured: m, ok});
      check(`B: ${s.browserId} -> ${s.exitId}: both IP sites see the pinned exit`, ok,
        `${IP_SITES.map(site => `${site.name}=${m[site.name]}`).join(' ')} expected=${exit?.ipv4}`);
    }
  }

  // ---------------------------------------------------------------- Quota
  const gwBytes = (await gateway.stats().catch(() => [])).reduce((t, s) => t + s.bytesUp + s.bytesDown, 0);
  await controller.stopAll();
  let status1 = status0;
  const qStart = Date.now();
  while (Date.now() - qStart < 5 * 60 * 1000) {
    await sleep(30000);
    await account.refresh();
    status1 = account.current.status ?? status1;
    if (status1.used_bytes > status0.used_bytes) break;
  }
  const delta = status1.used_bytes - status0.used_bytes;
  results.quota = {usedBefore: status0.used_bytes, usedAfter: status1.used_bytes, delta, gatewayBytesLastRound: gwBytes, waitedSeconds: Math.round((Date.now() - qStart) / 1000)};
  check('Q: routed traffic is counted against the account quota', delta > 0,
    `used ${status0.used_bytes} -> ${status1.used_bytes} (+${delta} bytes); gateway counted ${gwBytes} bytes in test B alone`);
  await gateway.shutdown?.();
}

const timer = setTimeout(() => {
  check('live test finished in time', false, '30 minutes');
  finish();
}, 30 * 60 * 1000);

function finish() {
  clearTimeout(timer);
  if (process.env.RESULTS) fs.writeFileSync(process.env.RESULTS, JSON.stringify(results, null, 2));
  console.log(failures.length ? `${failures.length} check(s) failed` : 'All live Browser Routing checks passed.');
  process.exit(failures.length ? 1 : 0);
}

main().then(finish, e => {
  check('live test ran', false, e.message);
  finish();
});
