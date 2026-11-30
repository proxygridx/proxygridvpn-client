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

// Switches the iOS targets to manual App Store signing for a CI archive (the project keeps
// automatic signing for development). Each Release build configuration whose
// PRODUCT_BUNDLE_IDENTIFIER is one of the given bundle IDs gets CODE_SIGN_STYLE = Manual, the Apple
// Distribution identity, the team and that bundle ID's provisioning profile.
//
//   node set_manual_signing.mjs --team 797NU6L392 \
//     --profile net.proxygrid.vpn.ios="ProxyGridVPN iOS App Store" \
//     --profile net.proxygrid.vpn.ios.VpnExtension="ProxyGridVPN VpnExtension App Store" \
//     path/to/A.xcodeproj/project.pbxproj path/to/B.xcodeproj/project.pbxproj

import fs from 'node:fs';
import {parseArgs} from 'node:util';

const {values, positionals} = parseArgs({
  allowPositionals: true,
  options: {team: {type: 'string'}, profile: {type: 'string', multiple: true}},
});
if (!values.team || !/^[A-Z0-9]{10}$/.test(values.team)) throw new Error('--team <10-character team ID>');
const profiles = new Map(
  (values.profile ?? []).map(p => {
    const i = p.indexOf('=');
    if (i < 1) throw new Error(`--profile bundleId=name: ${p}`);
    return [p.slice(0, i), p.slice(i + 1)];
  })
);
if (!profiles.size || !positionals.length) throw new Error('need --profile and project.pbxproj paths');

const done = new Set();
for (const file of positionals) {
  let text = fs.readFileSync(file, 'utf8');
  // XCBuildConfiguration blocks: `<id> /* Release */ = { isa = XCBuildConfiguration;
  // [baseConfigurationReference = ...;] buildSettings = { ... }; name = Release; };`
  text = text.replace(
    /(\/\* Release \*\/ = \{\s*isa = XCBuildConfiguration;(?:\s*baseConfigurationReference = [^;]+;)?\s*buildSettings = \{)([\s\S]*?)(\n\t\t\t\};\s*name = Release;)/g,
    (whole, head, settings, tail) => {
      const m = /\n\s*PRODUCT_BUNDLE_IDENTIFIER = "?([^";\n]+)"?;/.exec(settings);
      if (!m || !profiles.has(m[1])) return whole;
      let s = settings
        .replace(/\n\s*CODE_SIGN_STYLE = [^;]+;/g, '')
        .replace(/\n\s*"?CODE_SIGN_IDENTITY(\[sdk=[^\]]+\])?"? = [^;]+;/g, '')
        .replace(/\n\s*PROVISIONING_PROFILE_SPECIFIER = [^;]*;/g, '')
        .replace(/\n\s*PROVISIONING_PROFILE = [^;]*;/g, '')
        .replace(/\n\s*DEVELOPMENT_TEAM = [^;]+;/g, '');
      s +=
        `\n\t\t\t\tCODE_SIGN_STYLE = Manual;` +
        `\n\t\t\t\t"CODE_SIGN_IDENTITY[sdk=iphoneos*]" = "Apple Distribution";` +
        `\n\t\t\t\tDEVELOPMENT_TEAM = ${values.team};` +
        `\n\t\t\t\t"PROVISIONING_PROFILE_SPECIFIER[sdk=iphoneos*]" = "${profiles.get(m[1]).replace(/"/g, '\\"')}";`;
      done.add(m[1]);
      return head + s + tail;
    }
  );
  fs.writeFileSync(file, text);
}
for (const id of profiles.keys()) {
  if (!done.has(id)) throw new Error(`no Release configuration found for ${id}`);
}
console.log(`manual App Store signing set for: ${[...done].join(', ')}`);
