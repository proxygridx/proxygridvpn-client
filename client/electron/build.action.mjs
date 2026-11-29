// Copyright 2022 The Outline Authors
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

import fs from 'fs/promises';
import path from 'path';
import url from 'url';

import {getRootDir} from '@outline/infrastructure/build/get_root_dir.mjs';
import {runAction} from '@outline/infrastructure/build/run_action.mjs';
import electron, {Platform} from 'electron-builder';
import minimist from 'minimist';

import {getBuildParameters} from '../build/get_build_parameters.mjs';

const ELECTRON_BUILD_DIR = 'output';

// Per-platform packaging config keyed by `platform`. Arch validation /
// translation lives upstream in getBuildParameters (SUPPORTED_BUILDS).
// electron-builder.json holds only the arch-independent config; everything
// that depends on the requested architecture is filled in from this table
// at build time.
const ELECTRON_PLATFORM_PACKAGING = {
  linux: {
    builderKey: 'linux',
    targetFormat: 'deb',
    // Binary files to keep outside the asar archive so they can be loaded at runtime.
    binaryFiles: ['libbackend.so', 'tun2socks', 'pg-gateway'],
    // Non-binary files to include in the package alongside the Go output.
    extraPackageFiles: ['client/electron/icons/png'],
  },
  // macOS desktop: Browser Routing only (no system VPN in Electron on macOS), so only the
  // gateway helper is shipped. Unsigned until a Developer ID Application certificate exists.
  mac: {
    builderKey: 'mac',
    targetFormat: 'dmg',
    binaryFiles: ['pg-gateway'],
    extraPackageFiles: [],
  },
  windows: {
    builderKey: 'win',
    targetFormat: 'nsis',
    // Binary files to keep outside the asar archive so they can be loaded at runtime.
    binaryFiles: ['backend.dll', 'tun2socks.exe', 'pg-gateway.exe'],
    extraPackageFiles: [],
  },
};

export async function main(...parameters) {
  const {platform, buildMode, versionName, arch, goArch} =
    getBuildParameters(parameters);
  // --prepackaged=<dir>: package an already built (and possibly signed) app directory into the
  // installer without rebuilding or editing its executables. Used by the two-stage release
  // signing workflow (.github/workflows/windows-release.yml).
  const {
    autoUpdateProvider = 'generic',
    autoUpdateUrl,
    prepackaged,
  } = minimist(parameters);

  const packaging = ELECTRON_PLATFORM_PACKAGING[platform];
  if (!packaging) {
    throw new TypeError(
      `The platform "${platform}" is not a valid Electron platform. It must be one of: ${Object.keys(
        ELECTRON_PLATFORM_PACKAGING
      ).join(', ')}.`
    );
  }

  if (buildMode === 'debug') {
    console.warn(
      `WARNING: building "${platform}" in [DEBUG] mode. Do not publish this build!!`
    );
  }

  if (buildMode === 'release' && !autoUpdateUrl) {
    throw new TypeError(
      "You need to add an electron-builder compliant auto-update url via an 'autoUpdateUrl' flag." +
        'See here: https://www.electron.build/configuration/publish#publishers'
    );
  }

  if (!prepackaged) {
    await runAction('client/web/build', ...parameters);
    await runAction('client/go/build', ...parameters);
  }
  // Also needed when prepackaged: it writes env.nsh, which the NSIS installer script includes.
  await runAction('client/electron/build_main', ...parameters);

  await fs.mkdir(
    path.join(getRootDir(), ELECTRON_BUILD_DIR, 'client', 'electron'),
    {recursive: true}
  );

  const electronConfig = JSON.parse(
    await fs.readFile(
      path.resolve(getRootDir(), 'client', 'electron', 'electron-builder.json')
    )
  );

  electronConfig[packaging.builderKey] ??= {};
  const binaryDir = `output/client/${platform}-${goArch}`;

  // Keep the Go-built binaries outside the asar archive so they're loadable
  // at runtime (CGo .so / .dll can't be loaded from inside asar).
  electronConfig.asarUnpack = packaging.binaryFiles.map(
    f => `${binaryDir}/${f}`
  );
  electronConfig[packaging.builderKey].files = [
    ...packaging.extraPackageFiles,
    binaryDir,
    `!${binaryDir}/*.h`,
  ];
  electronConfig[packaging.builderKey].target = [
    {arch, target: packaging.targetFormat},
  ];
  // Experimental MSI next to the NSIS installer (PROXYGRIDVPN_WINDOWS_MSI=1). It does NOT run
  // custom_install_steps.nsh, so the TAP driver is not installed and the VPN cannot connect
  // until an MSI custom action for add_tap_device.bat exists. Do not ship it yet.
  if (platform === 'windows' && process.env.PROXYGRIDVPN_WINDOWS_MSI) {
    electronConfig[packaging.builderKey].target.push({arch, target: 'msi'});
    electronConfig.msi = {perMachine: true, oneClick: false};
  }

  if (platform === 'mac') {
    Object.assign(electronConfig.mac, {
      category: 'public.app-category.utilities',
      icon: 'client/electron/icons/mac/icon.icns',
      // Not signed or notarized: no Developer ID Application certificate yet. Do not ship.
      identity: null,
      hardenedRuntime: false,
    });
  }

  if (prepackaged && platform === 'windows') {
    // Keep the executables byte-for-byte as signed.
    electronConfig.win.signAndEditExecutable = false;
  }

  // build electron binary
  await electron.build({
    prepackaged: prepackaged ? path.resolve(prepackaged) : undefined,
    publish: buildMode === 'release' ? 'always' : 'never',
    targets: Platform[platform.toLocaleUpperCase()].createTarget(),
    config: {
      ...electronConfig,
      publish: autoUpdateUrl
        ? {
            provider: autoUpdateProvider,
            url: autoUpdateUrl,
          }
        : undefined,
      generateUpdatesFilesForAllChannels: buildMode === 'release',
      extraMetadata: {
        ...electronConfig.extraMetadata,
        version: versionName,
      },
    },
  });
}

if (import.meta.url === url.pathToFileURL(process.argv[1]).href) {
  await main(...process.argv.slice(2));
}
