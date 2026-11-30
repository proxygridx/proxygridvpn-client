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
 * Country flags for the location list, drawn as small inline SVGs (bundled with the app; flag
 * emoji show as letters such as "JP" on Windows). Flags are decorative: the country name stays in
 * the text next to them, so every flag is aria-hidden. Unknown codes get a neutral globe.
 */

import {css, html, svg, TemplateResult} from 'lit';

export type FlagKey = 'JP' | 'KR' | 'US' | 'globe';

const FLAGS: Record<Exclude<FlagKey, 'globe'>, TemplateResult> = {
  JP: svg`<svg viewBox="0 0 30 20"><rect width="30" height="20" fill="#fff"/><circle cx="15" cy="10" r="6" fill="#bc002d"/></svg>`,
  KR: svg`<svg viewBox="-36 -24 72 48"><rect x="-36" y="-24" width="72" height="48" fill="#fff"/><g transform="rotate(33.69)"><circle r="12" fill="#0047a0"/><path d="M-12 0A12 12 0 0 1 12 0A6 6 0 0 1 0 0A6 6 0 0 0 -12 0Z" fill="#cd2e3a"/></g><g fill="#000"><g transform="rotate(33.69) translate(-25 0) rotate(90)"><g transform="translate(0 -4)"><rect x="-6" width="12" height="2"/></g><g transform="translate(0 -1)"><rect x="-6" width="12" height="2"/></g><g transform="translate(0 2)"><rect x="-6" width="12" height="2"/></g></g><g transform="rotate(33.69) translate(25 0) rotate(90)"><g transform="translate(0 -4)"><rect x="-6" width="5.4" height="2"/><rect x="0.6" width="5.4" height="2"/></g><g transform="translate(0 -1)"><rect x="-6" width="5.4" height="2"/><rect x="0.6" width="5.4" height="2"/></g><g transform="translate(0 2)"><rect x="-6" width="5.4" height="2"/><rect x="0.6" width="5.4" height="2"/></g></g><g transform="rotate(-33.69) translate(25 0) rotate(90)"><g transform="translate(0 -4)"><rect x="-6" width="5.4" height="2"/><rect x="0.6" width="5.4" height="2"/></g><g transform="translate(0 -1)"><rect x="-6" width="12" height="2"/></g><g transform="translate(0 2)"><rect x="-6" width="5.4" height="2"/><rect x="0.6" width="5.4" height="2"/></g></g><g transform="rotate(-33.69) translate(-25 0) rotate(90)"><g transform="translate(0 -4)"><rect x="-6" width="12" height="2"/></g><g transform="translate(0 -1)"><rect x="-6" width="5.4" height="2"/><rect x="0.6" width="5.4" height="2"/></g><g transform="translate(0 2)"><rect x="-6" width="12" height="2"/></g></g></g></svg>`,
  US: svg`<svg viewBox="0 0 150 100"><rect width="150" height="100" fill="#fff"/><g fill="#b22234"><rect y="0.000" width="150" height="7.692"/><rect y="15.385" width="150" height="7.692"/><rect y="30.769" width="150" height="7.692"/><rect y="46.154" width="150" height="7.692"/><rect y="61.538" width="150" height="7.692"/><rect y="76.923" width="150" height="7.692"/><rect y="92.308" width="150" height="7.692"/></g><rect width="60" height="53.846" fill="#3c3b6e"/><path d="M5.00 5.38h0M15.00 5.38h0M25.00 5.38h0M35.00 5.38h0M45.00 5.38h0M55.00 5.38h0M10.00 10.77h0M20.00 10.77h0M30.00 10.77h0M40.00 10.77h0M50.00 10.77h0M5.00 16.15h0M15.00 16.15h0M25.00 16.15h0M35.00 16.15h0M45.00 16.15h0M55.00 16.15h0M10.00 21.54h0M20.00 21.54h0M30.00 21.54h0M40.00 21.54h0M50.00 21.54h0M5.00 26.92h0M15.00 26.92h0M25.00 26.92h0M35.00 26.92h0M45.00 26.92h0M55.00 26.92h0M10.00 32.31h0M20.00 32.31h0M30.00 32.31h0M40.00 32.31h0M50.00 32.31h0M5.00 37.69h0M15.00 37.69h0M25.00 37.69h0M35.00 37.69h0M45.00 37.69h0M55.00 37.69h0M10.00 43.08h0M20.00 43.08h0M30.00 43.08h0M40.00 43.08h0M50.00 43.08h0M5.00 48.46h0M15.00 48.46h0M25.00 48.46h0M35.00 48.46h0M45.00 48.46h0M55.00 48.46h0" stroke="#fff" stroke-width="3.2" stroke-linecap="round"/></svg>`,
};

const GLOBE = svg`<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18"/></svg>`;

/** The flag drawn for an ISO 3166-1 alpha-2 country code (any case); 'globe' when unknown. */
export function flagKey(code: string | null | undefined): FlagKey {
  const c = (code ?? '').trim().toUpperCase();
  return Object.prototype.hasOwnProperty.call(FLAGS, c)
    ? (c as FlagKey)
    : 'globe';
}

/** The flag for a country code, as a decorative (aria-hidden) element with class "flag". */
export function flagIcon(code: string | null | undefined): TemplateResult {
  const key = flagKey(code);
  return html`<span
    class="flag ${key === 'globe' ? 'globe' : ''}"
    data-flag=${key}
    aria-hidden="true"
    >${key === 'globe' ? GLOBE : FLAGS[key]}</span
  >`;
}

/** Styles for flagIcon: a 3:2 box at the text size, outlined so white flags show on light cards. */
export const flagStyles = css`
  .flag {
    display: inline-flex;
    flex: none;
    width: 1.5em;
    height: 1em;
    border-radius: 2px;
    overflow: hidden;
    vertical-align: -0.125em;
    box-shadow: 0 0 0 1px color-mix(in srgb, currentColor 22%, transparent);
  }
  .flag svg {
    width: 100%;
    height: 100%;
    display: block;
  }
  .flag.globe {
    box-shadow: none;
    opacity: 0.7;
  }
`;
