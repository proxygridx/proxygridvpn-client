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

import {render} from 'lit';

import {flagIcon, flagKey} from './flags';

describe('flags', () => {
  it('maps the location country codes to their flags, in any case', () => {
    expect(flagKey('JP')).toEqual('JP');
    expect(flagKey('kr')).toEqual('KR');
    expect(flagKey(' us ')).toEqual('US');
  });

  it('falls back to the globe for unknown or missing codes', () => {
    for (const code of ['SG', 'EU', 'XX', '', null, undefined, 'toString']) {
      expect(flagKey(code)).toEqual('globe');
    }
  });

  it('renders a decorative SVG, hidden from screen readers', () => {
    const el = document.createElement('div');
    render(flagIcon('JP'), el);
    const span = el.querySelector('.flag')!;
    expect(span.getAttribute('aria-hidden')).toEqual('true');
    expect(span.getAttribute('data-flag')).toEqual('JP');
    expect(span.querySelector('svg')).not.toBeNull();

    render(flagIcon('SG'), el);
    const globe = el.querySelector('.flag')!;
    expect(globe.getAttribute('data-flag')).toEqual('globe');
    expect(globe.classList.contains('globe')).toBeTrue();
    expect(globe.getAttribute('aria-hidden')).toEqual('true');
  });
});
