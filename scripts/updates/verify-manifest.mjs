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

// Verifies a signed ProxyGridVPN update manifest the way the app does, and optionally downloads
// every installer it lists to check size and SHA-256 against the served files.
//
//   node scripts/updates/verify-manifest.mjs beta.json beta.json.sig [--version 1.0.0-beta.4]
//     [--channel beta] [--check-assets] [--public-keys client/electron/updates/public_keys.json]

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {parseArgs} from 'node:util';

const {values: a, positionals} = parseArgs({
  allowPositionals: true,
  options: {
    version: {type: 'string'},
    channel: {type: 'string'},
    'check-assets': {type: 'boolean', default: false},
    'public-keys': {type: 'string'},
  },
});

function fail(msg) {
  console.error(`verify-manifest: FAIL ${msg}`);
  process.exit(1);
}

const [manifestFile, sigFile] = positionals;
if (!manifestFile || !sigFile)
  fail('usage: verify-manifest.mjs <manifest.json> <manifest.json.sig>');
const body = fs.readFileSync(manifestFile);
const sig = Buffer.from(fs.readFileSync(sigFile, 'utf8').trim(), 'base64');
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
const keys = JSON.parse(fs.readFileSync(keysFile, 'utf8')).keys ?? [];
if (!keys.length) fail(`no public keys in ${keysFile}.`);
const ok =
  sig.length === 64 &&
  keys.some(k => {
    const pub = crypto.createPublicKey({
      key: Buffer.from(k.spki, 'base64'),
      format: 'der',
      type: 'spki',
    });
    return crypto.verify(null, body, pub, sig);
  });
if (!ok)
  fail('the signature does not verify against the built-in public keys.');
console.log('OK   signature verifies against a built-in key');

const m = JSON.parse(body.toString('utf8'));
if (m.schema !== 1 || m.app !== 'vpn')
  fail('not a ProxyGridVPN manifest (schema/app).');
if (a.channel && m.channel !== a.channel)
  fail(`channel is ${m.channel}, expected ${a.channel}.`);
if (a.version && m.version !== a.version)
  fail(`version is ${m.version}, expected ${a.version}.`);
const exp = Date.parse(m.expires_at);
if (!(exp > Date.now())) fail(`expired at ${m.expires_at}.`);
if (Date.parse(m.issued_at) > Date.now() + 10 * 60000)
  fail(`issued_at ${m.issued_at} is in the future.`);
console.log(
  `OK   ${m.channel} ${m.version}, issued ${m.issued_at}, expires ${m.expires_at} (${Math.round((exp - Date.now()) / 86400000)} days)`
);

const allowed = [
  'https://github.com/proxygridx/proxygridvpn-client/releases/download/',
  'https://proxygrid.net/dl/',
];
for (const [platform, asset] of Object.entries(m.platforms ?? {})) {
  if (!allowed.some(p => asset.url.startsWith(p)))
    fail(`${platform}: URL not allowed: ${asset.url}`);
  if (!/^[0-9a-f]{64}$/.test(asset.sha256)) fail(`${platform}: bad sha256.`);
  if (!a['check-assets']) {
    console.log(
      `     ${platform}: ${asset.size} bytes ${asset.sha256} ${asset.url}`
    );
    continue;
  }
  const res = await fetch(asset.url, {redirect: 'follow'});
  if (!res.ok) fail(`${platform}: ${asset.url} answered HTTP ${res.status}.`);
  const h = crypto.createHash('sha256');
  let size = 0;
  for await (const chunk of res.body) {
    h.update(chunk);
    size += chunk.length;
  }
  const sum = h.digest('hex');
  if (size !== asset.size || sum !== asset.sha256) {
    fail(
      `${platform}: served file is ${size} bytes ${sum}, manifest says ${asset.size} ${asset.sha256}.`
    );
  }
  console.log(`OK   ${platform}: served file matches (${size} bytes, ${sum})`);
}
console.log('verify-manifest: all checks passed');
