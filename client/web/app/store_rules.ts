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
 * Store builds must not steer users to purchases of digital goods made outside the store:
 * Apple App Store builds (iOS, and the Mac Catalyst app; App Review guideline 3.1.1) and Google
 * Play builds (the Android app; Payments policy). Plans bought on proxygrid.net still work in the
 * app after sign-in (Apple 3.1.3(b) multiplatform services; Play consumption-only apps); the app
 * only hides links that lead to buying or upgrading.
 */
export function isStoreBuild(): boolean {
  const id = (globalThis as {cordova?: {platformId?: string}}).cordova
    ?.platformId;
  return id === 'ios' || id === 'osx' || id === 'android';
}

/** A link the app may show: on store builds, pricing/checkout links go to the VPN page. */
export function storeSafeUrl(url: string, fallback: string): string {
  if (!isStoreBuild()) return url;
  try {
    const p = new URL(url).pathname;
    return /(^|\/)(pricing|checkout|billing|upgrade)(\/|$)/.test(p)
      ? fallback
      : url;
  } catch {
    return fallback;
  }
}
