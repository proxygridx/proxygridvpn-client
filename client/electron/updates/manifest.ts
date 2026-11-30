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
 * Signed update manifest: verification and checks, with no Electron dependency (unit-tested in
 * Node). The manifest is trusted only after its detached Ed25519 signature verifies against a
 * public key built into the app; HTTPS and checksums alone are not enough, because the installers
 * are not code-signed.
 */

import * as crypto from 'node:crypto';

export const MANIFEST_SCHEMA = 1;
export const MAX_MANIFEST_BYTES = 64 * 1024;
export const MAX_INSTALLER_BYTES = 500 * 1024 * 1024;
/** How far issued_at may be in the future (clock skew). */
export const MAX_CLOCK_SKEW_MS = 10 * 60 * 1000;

export type Channel = 'stable' | 'beta';
export const CHANNELS: readonly Channel[] = ['stable', 'beta'];

export type PlatformKey =
  | 'windows-x86'
  | 'windows-x86_64'
  | 'windows-aarch64'
  | 'darwin-aarch64'
  | 'darwin-x86_64';

export interface PlatformAsset {
  url: string;
  sha256: string;
  size: number;
}

export interface UpdateManifest {
  schema: number;
  app: string;
  channel: Channel;
  version: string;
  published_at?: string;
  issued_at: string;
  expires_at: string;
  minimum_supported_version?: string;
  critical: boolean;
  notes_url?: string;
  notes_markdown?: string;
  platforms: Partial<Record<PlatformKey, PlatformAsset>>;
}

export interface PublicKey {
  id: string;
  /** Ed25519 public key, SPKI DER, base64. */
  spki: string;
}

export type ManifestErrorCode =
  | 'no_keys'
  | 'not_a_manifest'
  | 'too_large'
  | 'bad_signature'
  | 'bad_schema'
  | 'wrong_app'
  | 'wrong_channel'
  | 'expired'
  | 'issued_in_future'
  | 'replayed'
  | 'bad_version'
  | 'bad_asset';

export class ManifestError extends Error {
  constructor(
    readonly code: ManifestErrorCode,
    message: string
  ) {
    super(message);
    this.name = 'ManifestError';
  }
}

export interface VerifyContext {
  keys: readonly PublicKey[];
  channel: Channel;
  installedVersion: string;
  platform: PlatformKey | null;
  now: number;
  /** issued_at (ms) of the last manifest accepted on this channel, or 0. */
  lastIssuedAt: number;
  /** Test builds only: also accept http://127.0.0.1 asset URLs. */
  allowLoopbackHttp?: boolean;
}

export type VerifyResult =
  | {kind: 'up_to_date'; manifest: UpdateManifest; issuedAt: number}
  | {kind: 'no_asset'; manifest: UpdateManifest; issuedAt: number}
  | {
      kind: 'available';
      manifest: UpdateManifest;
      issuedAt: number;
      asset: PlatformAsset;
      required: boolean;
    };

/** Verifies the detached signature over the exact bytes. Nothing else is read before this. */
export function verifySignature(
  body: Buffer,
  signatureText: string,
  keys: readonly PublicKey[]
): boolean {
  let sig: Buffer;
  try {
    sig = Buffer.from(signatureText.trim(), 'base64');
  } catch {
    return false;
  }
  if (sig.length !== 64) return false;
  for (const k of keys) {
    try {
      const key = crypto.createPublicKey({
        key: Buffer.from(k.spki, 'base64'),
        format: 'der',
        type: 'spki',
      });
      if (key.asymmetricKeyType !== 'ed25519') continue;
      if (crypto.verify(null, body, key, sig)) return true;
    } catch {
      // malformed key: try the next one
    }
  }
  return false;
}

/**
 * Verifies and checks a fetched manifest. Throws ManifestError on anything that must not be
 * trusted; returns whether an update applies to this installation.
 */
export function verifyManifest(
  body: Buffer,
  signatureText: string,
  ctx: VerifyContext
): VerifyResult {
  if (!ctx.keys.length) {
    throw new ManifestError('no_keys', 'This build has no update signing key.');
  }
  if (body.length > MAX_MANIFEST_BYTES) {
    throw new ManifestError(
      'too_large',
      'The update information is too large.'
    );
  }
  if (!verifySignature(body, signatureText, ctx.keys)) {
    throw new ManifestError(
      'bad_signature',
      'The update information is not signed by ProxyGrid. It was ignored.'
    );
  }
  let m: UpdateManifest;
  try {
    m = JSON.parse(body.toString('utf8')) as UpdateManifest;
  } catch {
    throw new ManifestError(
      'not_a_manifest',
      'The update information is not valid.'
    );
  }
  if (!m || typeof m !== 'object' || m.schema !== MANIFEST_SCHEMA) {
    throw new ManifestError(
      'bad_schema',
      'Unsupported update information format.'
    );
  }
  if (m.app !== 'vpn') {
    throw new ManifestError(
      'wrong_app',
      'The update information is for another app.'
    );
  }
  if (m.channel !== ctx.channel) {
    throw new ManifestError(
      'wrong_channel',
      'The update information is for another channel.'
    );
  }
  const issuedAt = Date.parse(m.issued_at);
  const expiresAt = Date.parse(m.expires_at);
  if (!Number.isFinite(issuedAt) || !Number.isFinite(expiresAt)) {
    throw new ManifestError(
      'bad_schema',
      'The update information has no valid dates.'
    );
  }
  if (expiresAt <= ctx.now) {
    throw new ManifestError('expired', 'The update information has expired.');
  }
  if (issuedAt > ctx.now + MAX_CLOCK_SKEW_MS) {
    throw new ManifestError(
      'issued_in_future',
      'The update information is dated in the future. Check the computer clock.'
    );
  }
  if (issuedAt < ctx.lastIssuedAt) {
    throw new ManifestError(
      'replayed',
      'Older update information than already seen was ignored.'
    );
  }
  if (!parseSemver(m.version)) {
    throw new ManifestError(
      'bad_version',
      'The update has an invalid version.'
    );
  }
  if (compareSemver(m.version, ctx.installedVersion) <= 0) {
    return {kind: 'up_to_date', manifest: m, issuedAt};
  }
  const asset = ctx.platform ? m.platforms?.[ctx.platform] : undefined;
  if (!asset) return {kind: 'no_asset', manifest: m, issuedAt};
  checkAsset(asset, ctx.allowLoopbackHttp === true);
  const min = m.minimum_supported_version;
  const required =
    !!min && !!parseSemver(min) && compareSemver(ctx.installedVersion, min) < 0;
  return {kind: 'available', manifest: m, issuedAt, asset, required};
}

const ALLOWED_PREFIXES = [
  'https://github.com/proxygridx/proxygridvpn-client/releases/download/',
  'https://proxygrid.net/dl/',
];

export function isAllowedAssetUrl(
  url: string,
  allowLoopbackHttp = false
): boolean {
  if (ALLOWED_PREFIXES.some(p => url.startsWith(p))) {
    try {
      const u = new URL(url);
      return !u.username && !u.password && !u.pathname.includes('/../');
    } catch {
      return false;
    }
  }
  if (allowLoopbackHttp) {
    try {
      const u = new URL(url);
      return u.protocol === 'http:' && u.hostname === '127.0.0.1';
    } catch {
      return false;
    }
  }
  return false;
}

function checkAsset(a: PlatformAsset, allowLoopbackHttp: boolean) {
  if (
    typeof a.url !== 'string' ||
    !isAllowedAssetUrl(a.url, allowLoopbackHttp)
  ) {
    throw new ManifestError(
      'bad_asset',
      'The update download address is not allowed.'
    );
  }
  if (typeof a.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(a.sha256)) {
    throw new ManifestError('bad_asset', 'The update has no valid checksum.');
  }
  if (
    !Number.isSafeInteger(a.size) ||
    a.size <= 0 ||
    a.size > MAX_INSTALLER_BYTES
  ) {
    throw new ManifestError('bad_asset', 'The update has an invalid size.');
  }
}

/** The manifest platform key for this build, or null where updates aren't offered (Linux). */
export function platformKey(
  platform: string,
  arch: string
): PlatformKey | null {
  if (platform === 'win32') {
    if (arch === 'ia32') return 'windows-x86';
    if (arch === 'x64') return 'windows-x86_64';
    if (arch === 'arm64') return 'windows-aarch64';
  }
  if (platform === 'darwin') {
    if (arch === 'arm64') return 'darwin-aarch64';
    if (arch === 'x64') return 'darwin-x86_64';
  }
  return null;
}

/** Default channel: beta for prerelease installs, stable otherwise. */
export function defaultChannel(installedVersion: string): Channel {
  return parseSemver(installedVersion)?.pre.length ? 'beta' : 'stable';
}

// --- semver (MAJOR.MINOR.PATCH[-pre][+build]) with spec precedence for prereleases.

interface Semver {
  major: number;
  minor: number;
  patch: number;
  pre: Array<string | number>;
}

export function parseSemver(v: string): Semver | null {
  const m =
    /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(
      String(v ?? '').trim()
    );
  if (!m) return null;
  const pre = m[4]
    ? m[4].split('.').map(p => (/^(0|[1-9]\d*)$/.test(p) ? Number(p) : p))
    : [];
  if (pre.some(p => p === '')) return null;
  return {major: +m[1], minor: +m[2], patch: +m[3], pre};
}

/** Negative if a < b, 0 if equal, positive if a > b. Invalid versions sort lowest. */
export function compareSemver(a: string, b: string): number {
  const x = parseSemver(a);
  const y = parseSemver(b);
  if (!x || !y) return x ? 1 : y ? -1 : 0;
  for (const k of ['major', 'minor', 'patch'] as const) {
    if (x[k] !== y[k]) return x[k] - y[k];
  }
  if (!x.pre.length && !y.pre.length) return 0;
  if (!x.pre.length) return 1; // a release is newer than its prereleases
  if (!y.pre.length) return -1;
  for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i++) {
    const p = x.pre[i];
    const q = y.pre[i];
    if (p === undefined) return -1;
    if (q === undefined) return 1;
    if (p === q) continue;
    if (typeof p === 'number' && typeof q === 'number') return p - q;
    if (typeof p === 'number') return -1;
    if (typeof q === 'number') return 1;
    return p < q ? -1 : 1;
  }
  return 0;
}
