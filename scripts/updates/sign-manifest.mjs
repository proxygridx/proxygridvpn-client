#!/usr/bin/env node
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

// Builds and signs the ProxyGridVPN update manifest (<channel>.json + <channel>.json.sig).
//
//   PG_UPDATE_SIGNING_KEY=<Ed25519 private key, PEM> node scripts/updates/sign-manifest.mjs \
//     --version 1.0.0-beta.4 --assets dist --url-base https://github.com/.../download/<tag>/ \
//     --channels beta --out out [--notes-url URL] [--notes-file notes.md] [--critical] \
//     [--minimum 1.0.0-beta.3] [--expires-days 30]
//
//   Re-sign an existing manifest with new dates (refresh before it expires):
//   PG_UPDATE_SIGNING_KEY=... node scripts/updates/sign-manifest.mjs --refresh beta.json --out out
//
// The key is read from the environment only; it is never printed or written to disk. Installer
// file names map to platforms: *-ia32.exe -> windows-x86 (the Intel/AMD app, also used on x64),
// *-arm64.exe -> windows-aarch64, *-arm64.dmg -> darwin-aarch64, *-x64.dmg -> darwin-x86_64.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {parseArgs} from 'node:util';

const {values: a} = parseArgs({
  options: {
    version: {type: 'string'},
    assets: {type: 'string'},
    'url-base': {type: 'string'},
    channels: {type: 'string', default: 'beta'},
    out: {type: 'string', default: '.'},
    'notes-url': {type: 'string'},
    'notes-file': {type: 'string'},
    critical: {type: 'boolean', default: false},
    minimum: {type: 'string'},
    'expires-days': {type: 'string', default: '30'},
    refresh: {type: 'string'},
    'public-keys': {type: 'string'},
    'check-key': {type: 'boolean', default: false},
  },
});

function fail(msg) {
  console.error(`sign-manifest: ${msg}`);
  process.exit(1);
}

const pem = process.env.PG_UPDATE_SIGNING_KEY;
if (!pem) fail('PG_UPDATE_SIGNING_KEY is not set.');
let key;
try {
  key = crypto.createPrivateKey(pem);
} catch {
  fail('PG_UPDATE_SIGNING_KEY is not a valid private key (PEM).');
}
if (key.asymmetricKeyType !== 'ed25519')
  fail('PG_UPDATE_SIGNING_KEY must be an Ed25519 key.');

// The signing key must match a public key built into the app, or no installed app would accept it.
const pubSpki = crypto
  .createPublicKey(key)
  .export({type: 'spki', format: 'der'})
  .toString('base64');
const keysFile =
  a['public-keys'] ??
  path.join(
    path.dirname(new URL(import.meta.url).pathname),
    '..',
    '..',
    'client',
    'electron',
    'updates',
    'public_keys.json'
  );
const builtIn = JSON.parse(fs.readFileSync(keysFile, 'utf8')).keys ?? [];
const matched = builtIn.find(k => k.spki === pubSpki);
if (!matched) {
  fail(
    `the signing key does not match any key in ${path.relative(process.cwd(), keysFile)}; installed apps would reject it.`
  );
}
if (a['check-key']) {
  // Only says whether the secret matches; nothing about the key itself is printed.
  console.log(
    `sign-manifest: OK the signing key matches built-in public key "${matched.id}".`
  );
  process.exit(0);
}

const PLATFORM_BY_SUFFIX = [
  [/-ia32\.exe$/i, 'windows-x86'],
  [/-arm64\.exe$/i, 'windows-aarch64'],
  [/-arm64\.dmg$/i, 'darwin-aarch64'],
  [/-x64\.dmg$/i, 'darwin-x86_64'],
];

function sha256(file) {
  return crypto
    .createHash('sha256')
    .update(fs.readFileSync(file))
    .digest('hex');
}

const now = new Date();
const days = Number(a['expires-days']);
if (!(days > 0 && days <= 90)) fail('--expires-days must be between 1 and 90.');
const dates = {
  issued_at: now.toISOString(),
  expires_at: new Date(now.getTime() + days * 86400000).toISOString(),
};

const manifests = [];
if (a.refresh) {
  const old = JSON.parse(fs.readFileSync(a.refresh, 'utf8'));
  if (old.schema !== 1 || old.app !== 'vpn')
    fail('--refresh: not a ProxyGridVPN manifest.');
  manifests.push({...old, ...dates});
} else {
  for (const req of ['version', 'assets', 'url-base'])
    if (!a[req]) fail(`--${req} is required.`);
  if (!/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(a.version))
    fail('--version is not semver.');
  const base = a['url-base'].endsWith('/')
    ? a['url-base']
    : `${a['url-base']}/`;
  if (!base.startsWith('https://') && process.env.PG_UPDATE_TEST !== '1')
    fail('--url-base must be https.');
  const platforms = {};
  for (const f of fs.readdirSync(a.assets).sort()) {
    const hit = PLATFORM_BY_SUFFIX.find(([re]) => re.test(f));
    if (!hit) continue;
    if (!f.includes(a.version))
      fail(`${f} does not carry version ${a.version}.`);
    const file = path.join(a.assets, f);
    platforms[hit[1]] = {
      url: base + encodeURIComponent(f),
      sha256: sha256(file),
      size: fs.statSync(file).size,
    };
  }
  if (!Object.keys(platforms).length)
    fail(`no installers found in ${a.assets}.`);
  const channels = a.channels
    .split(',')
    .map(s => s.trim())
    .filter(Boolean);
  for (const channel of channels) {
    if (!['stable', 'beta'].includes(channel))
      fail(`unknown channel ${channel}.`);
    if (channel === 'stable' && a.version.includes('-'))
      fail('a prerelease cannot go to the stable channel.');
    manifests.push({
      schema: 1,
      app: 'vpn',
      channel,
      version: a.version,
      published_at: now.toISOString(),
      ...dates,
      ...(a.minimum ? {minimum_supported_version: a.minimum} : {}),
      critical: a.critical,
      ...(a['notes-url'] ? {notes_url: a['notes-url']} : {}),
      ...(a['notes-file']
        ? {
            notes_markdown: fs
              .readFileSync(a['notes-file'], 'utf8')
              .slice(0, 20000),
          }
        : {}),
      platforms,
    });
  }
}

fs.mkdirSync(a.out, {recursive: true});
for (const m of manifests) {
  const body = Buffer.from(JSON.stringify(m, null, 2) + '\n');
  const sig = crypto.sign(null, body, key).toString('base64');
  fs.writeFileSync(path.join(a.out, `${m.channel}.json`), body);
  fs.writeFileSync(path.join(a.out, `${m.channel}.json.sig`), sig + '\n');
  console.log(
    `signed ${m.channel}.json: version ${m.version}, platforms ${Object.keys(m.platforms).join(', ')}, expires ${m.expires_at}`
  );
}
