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
 * A random installation ID for Free-plan abuse prevention (contract: X-PG-Installation-Id).
 * It is a UUID v4 made from random bytes on first launch, kept in the OS protected storage,
 * sent only on POST /vpn/keys and POST /vpn/free/activate, and replaced when the user resets
 * it. It is not derived from the hardware, the network or any other identifier.
 */

/** Storage name of the installation ID (kept in the OS keychain/keystore). */
export const INSTALLATION_ID_STORAGE_NAME = 'proxygrid_installation_id';

export const INSTALLATION_ID_HEADER = 'X-PG-Installation-Id';

const UUID_V4 =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export function isUuidV4(s: unknown): s is string {
  return typeof s === 'string' && UUID_V4.test(s);
}

/** A UUID v4 from the platform's cryptographic random source. */
export function randomUuidV4(
  getRandomValues: (a: Uint8Array) => Uint8Array = a =>
    crypto.getRandomValues(a)
): string {
  const b = getRandomValues(new Uint8Array(16));
  b[6] = (b[6] & 0x0f) | 0x40; // version 4
  b[8] = (b[8] & 0x3f) | 0x80; // RFC 4122 variant
  const h = Array.from(b, x => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

export class InstallationId {
  private value: string | null = null;

  constructor(
    private readonly storage: Storage,
    private readonly newId: () => string = randomUuidV4
  ) {}

  /** The current ID, created and stored on first use (or if the stored value is malformed). */
  get(): string {
    if (this.value) return this.value;
    let stored: string | null = null;
    try {
      stored = this.storage.getItem(INSTALLATION_ID_STORAGE_NAME);
    } catch {
      stored = null;
    }
    this.value = isUuidV4(stored) ? stored : this.store(this.newId());
    return this.value;
  }

  /** Replaces the ID with a new random one. The old one is not kept anywhere on the device. */
  reset(): string {
    this.value = this.store(this.newId());
    return this.value;
  }

  private store(id: string): string {
    try {
      this.storage.setItem(INSTALLATION_ID_STORAGE_NAME, id);
    } catch (e) {
      // Still usable for this run; the server treats a changing ID as a weak signal only.
      console.warn('Could not store the installation ID', e);
    }
    return id;
  }
}
