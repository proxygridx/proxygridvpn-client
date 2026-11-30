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

// Run: npm run action client/electron/updates/test (node:test, no Electron).

import {strict as assert} from 'assert';
import * as crypto from 'crypto';

import {
  compareSemver,
  defaultChannel,
  isAllowedAssetUrl,
  ManifestError,
  platformKey,
  PublicKey,
  verifyManifest,
  VerifyContext,
} from './manifest';

// node:test (Node 18+); this repo's @types/node predates its type declarations.
type TestFn = (name: string, fn: () => void) => void;
// eslint-disable-next-line @typescript-eslint/no-require-imports
const {describe, it} = require('node:test') as {describe: TestFn; it: TestFn};

function keyPair(id = 'test') {
  const {publicKey, privateKey} = crypto.generateKeyPairSync('ed25519');
  const pub: PublicKey = {
    id,
    spki: publicKey.export({type: 'spki', format: 'der'}).toString('base64'),
  };
  return {pub, privateKey};
}

const NOW = Date.parse('2026-12-01T00:00:00Z');
const SHA = 'a'.repeat(64);
const URL_OK =
  'https://github.com/proxygridx/proxygridvpn-client/releases/download/proxygridvpn-v1.0.0-beta.4/ProxyGridVPN-1.0.0-beta.4-ia32.exe';

function manifest(over: Record<string, unknown> = {}) {
  return {
    schema: 1,
    app: 'vpn',
    channel: 'beta',
    version: '1.0.0-beta.4',
    issued_at: '2026-11-30T12:00:00Z',
    expires_at: '2026-12-30T12:00:00Z',
    critical: false,
    platforms: {'windows-x86': {url: URL_OK, sha256: SHA, size: 1000}},
    ...over,
  };
}

function signed(obj: unknown, privateKey: crypto.KeyObject) {
  const body = Buffer.from(JSON.stringify(obj));
  return {body, sig: crypto.sign(null, body, privateKey).toString('base64')};
}

function ctx(pub: PublicKey, over: Partial<VerifyContext> = {}): VerifyContext {
  return {
    keys: [pub],
    channel: 'beta',
    installedVersion: '1.0.0-beta.3',
    platform: 'windows-x86',
    now: NOW,
    lastIssuedAt: 0,
    ...over,
  };
}

function code(fn: () => unknown): string {
  try {
    fn();
  } catch (e) {
    if (e instanceof ManifestError) return e.code;
    throw e;
  }
  return 'no error';
}

describe('verifyManifest', () => {
  const {pub, privateKey} = keyPair();

  it('accepts a signed newer version for this platform', () => {
    const {body, sig} = signed(manifest(), privateKey);
    const r = verifyManifest(body, sig, ctx(pub));
    assert.equal(r.kind, 'available');
    if (r.kind === 'available') {
      assert.equal(r.asset.sha256, SHA);
      assert.equal(r.required, false);
    }
  });

  it('rejects a bad signature before reading the body', () => {
    const other = keyPair('other');
    const {body, sig} = signed(manifest(), other.privateKey);
    assert.equal(
      code(() => verifyManifest(body, sig, ctx(pub))),
      'bad_signature'
    );
    // Even a body that isn't JSON is a signature error, not a parse error.
    assert.equal(
      code(() => verifyManifest(Buffer.from('<html>'), sig, ctx(pub))),
      'bad_signature'
    );
  });

  it('rejects a modified body', () => {
    const {body, sig} = signed(manifest(), privateKey);
    const tampered = Buffer.from(
      body.toString().replace('1.0.0-beta.4', '1.0.0-beta.9')
    );
    assert.equal(
      code(() => verifyManifest(tampered, sig, ctx(pub))),
      'bad_signature'
    );
  });

  it('accepts any of the built-in keys (rotation)', () => {
    const second = keyPair('next');
    const {body, sig} = signed(manifest(), second.privateKey);
    assert.equal(
      verifyManifest(body, sig, ctx(pub, {keys: [pub, second.pub]})).kind,
      'available'
    );
  });

  it('refuses to work without keys', () => {
    const {body, sig} = signed(manifest(), privateKey);
    assert.equal(
      code(() => verifyManifest(body, sig, ctx(pub, {keys: []}))),
      'no_keys'
    );
  });

  it('rejects replayed, expired and future-dated manifests', () => {
    const {body, sig} = signed(manifest(), privateKey);
    const issued = Date.parse('2026-11-30T12:00:00Z');
    assert.equal(
      code(() =>
        verifyManifest(body, sig, ctx(pub, {lastIssuedAt: issued + 1}))
      ),
      'replayed'
    );
    assert.equal(
      verifyManifest(body, sig, ctx(pub, {lastIssuedAt: issued})).kind,
      'available'
    );
    assert.equal(
      code(() =>
        verifyManifest(
          body,
          sig,
          ctx(pub, {now: Date.parse('2026-12-31T00:00:00Z')})
        )
      ),
      'expired'
    );
    const future = signed(
      manifest({issued_at: '2026-12-01T01:00:00Z'}),
      privateKey
    );
    assert.equal(
      code(() => verifyManifest(future.body, future.sig, ctx(pub))),
      'issued_in_future'
    );
  });

  it('rejects another app, channel or schema', () => {
    for (const [over, want] of [
      [{app: 'browser'}, 'wrong_app'],
      [{channel: 'stable'}, 'wrong_channel'],
      [{schema: 2}, 'bad_schema'],
      [{version: 'latest'}, 'bad_version'],
    ] as const) {
      const {body, sig} = signed(manifest(over), privateKey);
      assert.equal(
        code(() => verifyManifest(body, sig, ctx(pub))),
        want
      );
    }
  });

  it('never offers the same or an older version (no downgrade)', () => {
    for (const v of ['1.0.0-beta.3', '1.0.0-beta.2', '0.9.0']) {
      const {body, sig} = signed(manifest({version: v}), privateKey);
      assert.equal(verifyManifest(body, sig, ctx(pub)).kind, 'up_to_date');
    }
  });

  it('offers nothing to a platform the manifest does not list', () => {
    const {body, sig} = signed(manifest(), privateKey);
    assert.equal(
      verifyManifest(body, sig, ctx(pub, {platform: 'windows-aarch64'})).kind,
      'no_asset'
    );
    assert.equal(
      verifyManifest(body, sig, ctx(pub, {platform: null})).kind,
      'no_asset'
    );
  });

  it('rejects disallowed URLs, bad checksums and sizes', () => {
    for (const asset of [
      {url: 'https://evil.example/x.exe', sha256: SHA, size: 1},
      {url: 'http://127.0.0.1:8080/x.exe', sha256: SHA, size: 1},
      {url: URL_OK, sha256: 'xyz', size: 1},
      {url: URL_OK, sha256: SHA, size: 0},
      {url: URL_OK, sha256: SHA, size: 600 * 1024 * 1024},
    ]) {
      const {body, sig} = signed(
        manifest({platforms: {'windows-x86': asset}}),
        privateKey
      );
      assert.equal(
        code(() => verifyManifest(body, sig, ctx(pub))),
        'bad_asset'
      );
    }
  });

  it('allows loopback http only in test builds', () => {
    const asset = {url: 'http://127.0.0.1:8080/x.exe', sha256: SHA, size: 1};
    const {body, sig} = signed(
      manifest({platforms: {'windows-x86': asset}}),
      privateKey
    );
    assert.equal(
      verifyManifest(body, sig, ctx(pub, {allowLoopbackHttp: true})).kind,
      'available'
    );
  });

  it('marks the update required below minimum_supported_version', () => {
    const {body, sig} = signed(
      manifest({minimum_supported_version: '1.0.0-beta.4'}),
      privateKey
    );
    const r = verifyManifest(body, sig, ctx(pub));
    assert.equal(r.kind === 'available' && r.required, true);
  });
});

describe('semver and platforms', () => {
  it('orders prereleases per semver', () => {
    const order = [
      '0.9.9',
      '1.0.0-alpha',
      '1.0.0-beta.2',
      '1.0.0-beta.10',
      '1.0.0-rc.1',
      '1.0.0',
      '1.0.1',
      '1.1.0',
    ];
    for (let i = 1; i < order.length; i++) {
      assert.ok(
        compareSemver(order[i], order[i - 1]) > 0,
        `${order[i]} > ${order[i - 1]}`
      );
    }
    assert.equal(compareSemver('1.0.0-beta.3', '1.0.0-beta.3'), 0);
  });

  it('maps builds to platform keys', () => {
    assert.equal(platformKey('win32', 'ia32'), 'windows-x86');
    assert.equal(platformKey('win32', 'x64'), 'windows-x86_64');
    assert.equal(platformKey('win32', 'arm64'), 'windows-aarch64');
    assert.equal(platformKey('darwin', 'arm64'), 'darwin-aarch64');
    assert.equal(platformKey('linux', 'x64'), null);
  });

  it('defaults prerelease installs to the beta channel', () => {
    assert.equal(defaultChannel('1.0.0-beta.3'), 'beta');
    assert.equal(defaultChannel('1.0.0'), 'stable');
  });

  it('allow-lists download URLs', () => {
    assert.ok(isAllowedAssetUrl(URL_OK));
    assert.ok(isAllowedAssetUrl('https://proxygrid.net/dl/vpn/x.exe'));
    assert.ok(!isAllowedAssetUrl('https://proxygrid.net.evil/dl/x.exe'));
    assert.ok(
      !isAllowedAssetUrl(
        'https://github.com/someone/else/releases/download/x.exe'
      )
    );
  });
});
