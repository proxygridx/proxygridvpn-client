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
 * Free-plan protection (server contract: docs/vpn-free-activation.md in the ProxyGrid backend).
 * The app only shows the state from GET /vpn/status, links to the server's action_url or the
 * website's VPN page, and re-reads the status.
 * Nothing here enforces anything: the server decides.
 */

import {FreeState, isProxyGridPage, VpnStatus} from './api';

/**
 * The website's VPN page, which shows the Free-plan notices (verify email, claimed, restricted),
 * in Vietnamese when the app runs in Vietnamese. Used when the server sends no action_url.
 */
export function vpnPageUrl(language: string | null | undefined): string {
  const vi = /^vi(\b|[-_])/i.test(language ?? '');
  return `https://proxygrid.net/${vi ? 'vi/' : ''}dashboard/vpn`;
}

/**
 * The website page where a signed-in user deletes their ProxyGrid account (App Review 5.1.1(v)
 * requires a way to start account deletion from the app). Signed-out users sign in first and come
 * back to it.
 */
export function accountDeletionUrl(
  language: string | null | undefined
): string {
  const vi = /^vi(\b|[-_])/i.test(language ?? '');
  return `https://proxygrid.net/${vi ? 'vi/' : ''}dashboard/account#delete`;
}

export interface FreeNotice {
  state: string;
  /** Localization key for `message`, or null when `message` is the server's own text. */
  messageKey: string | null;
  message: string;
  buttonKey: string;
  button: string;
  /** A ProxyGrid page the server named for this state, or null for the website's VPN page. */
  url: string | null;
}

type KnownNotice = Omit<FreeNotice, 'state' | 'url'>;

const VERIFY: KnownNotice = {
  messageKey: 'proxygridvpn-free-verify',
  message: 'Verify your account to use the Free plan.',
  buttonKey: 'proxygridvpn-free-verify-button',
  button: 'Verify account',
};

const NOTICES: Partial<Record<FreeState, KnownNotice>> = {
  email_required: VERIFY,
  // Not used while phone verification is off; kept so the app needs no update when it returns.
  phone_required: VERIFY,
  claimed_elsewhere: {
    messageKey: 'proxygridvpn-free-claimed',
    message: 'The Free plan for this account is already claimed elsewhere.',
    buttonKey: 'proxygridvpn-free-claimed-button',
    button: 'See options',
  },
  restricted: {
    messageKey: 'proxygridvpn-free-restricted',
    message: 'Your Free plan is temporarily restricted. You can appeal.',
    buttonKey: 'proxygridvpn-free-restricted-button',
    button: 'Appeal',
  },
};

const NOTHING_TO_DO = new Set(['active', 'not_needed']);

/**
 * What to show for the Free plan, or null when there is nothing to do: a paid plan
 * (not_needed), an active Free plan, or a backend without the `free` field. A state this build
 * doesn't know is shown generically: the server's message when it sends one, and its link.
 */
export function freeNotice(
  status: VpnStatus | null | undefined
): FreeNotice | null {
  const free = status?.free;
  const state = typeof free?.state === 'string' ? free.state : '';
  if (!state || NOTHING_TO_DO.has(state)) return null;
  const serverMessage =
    typeof free?.message === 'string' && free.message.trim()
      ? free.message.trim()
      : null;
  const serverUrl =
    typeof free?.action_url === 'string' && isProxyGridPage(free.action_url)
      ? free.action_url
      : null;
  const known = NOTICES[state as FreeState];
  if (known) return {state, ...known, url: serverUrl};
  return {
    state,
    messageKey: serverMessage ? null : 'proxygridvpn-free-attention',
    message: serverMessage ?? 'Your Free plan needs attention.',
    buttonKey: 'proxygridvpn-free-open',
    button: 'Open ProxyGrid',
    url: serverUrl,
  };
}

/** True while the user has a verification step to finish on the website. */
export function awaitingVerification(
  status: VpnStatus | null | undefined
): boolean {
  const state = status?.free?.state;
  return state === 'email_required' || state === 'phone_required';
}
