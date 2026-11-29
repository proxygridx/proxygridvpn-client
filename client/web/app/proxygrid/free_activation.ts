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
 * Free-plan activation (contract 3.2-3.5). The website does the verification; the app only
 * shows the state from GET /vpn/status, links to the activation page and re-reads the status.
 * Nothing here enforces anything: the server decides.
 */

import {FreeState, VpnStatus} from './api';

export const ACTIVATE_PAGE = 'https://proxygrid.net/dashboard/vpn/activate';

/** The website activation page, in Vietnamese when the app runs in Vietnamese. */
export function activateUrl(language: string | null | undefined): string {
  const vi = /^vi(\b|[-_])/i.test(language ?? '');
  return `https://proxygrid.net/${vi ? 'vi/' : ''}dashboard/vpn/activate?src=app`;
}

export interface FreeNotice {
  state: FreeState;
  /** Localization key and English fallback. */
  messageKey: string;
  message: string;
  buttonKey: string;
  button: string;
}

const NOTICES: Partial<Record<FreeState, Omit<FreeNotice, 'state'>>> = {
  email_required: {
    messageKey: 'proxygridvpn-free-verify',
    message: 'Verify your account to use the Free plan.',
    buttonKey: 'proxygridvpn-free-verify-button',
    button: 'Verify account',
  },
  phone_required: {
    messageKey: 'proxygridvpn-free-verify',
    message: 'Verify your account to use the Free plan.',
    buttonKey: 'proxygridvpn-free-verify-button',
    button: 'Verify account',
  },
  claimed_elsewhere: {
    messageKey: 'proxygridvpn-free-claimed',
    message:
      'This phone number is already linked to another ProxyGrid Free plan.',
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

/**
 * What to show for the Free plan, or null when there is nothing to do: a paid plan
 * (not_needed), an active Free plan, an unknown state, or a backend without the `free` field.
 */
export function freeNotice(
  status: VpnStatus | null | undefined
): FreeNotice | null {
  const state = status?.free?.state as FreeState | undefined;
  if (!state) return null;
  const n = NOTICES[state];
  return n ? {state, ...n} : null;
}

/** True while the user has a verification step to finish on the website. */
export function awaitingVerification(
  status: VpnStatus | null | undefined
): boolean {
  const state = status?.free?.state;
  return state === 'email_required' || state === 'phone_required';
}
