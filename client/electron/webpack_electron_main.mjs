// Copyright 2021 The Outline Authors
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

import fs from 'fs';
import path from 'path';
import {fileURLToPath} from 'url';

import webpack from 'webpack';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/**
 * In-app update configuration baked into the main process. Release builds use the committed
 * public keys and the production manifest address. The CI upgrade test builds with its own
 * ephemeral test key and a loopback address (PROXYGRID_UPDATE_TEST=1); that flag is the only way
 * plain http (127.0.0.1 only) is accepted.
 */
function updateConfig() {
  const committed = JSON.parse(
    fs.readFileSync(path.join(__dirname, 'updates', 'public_keys.json'), 'utf8')
  ).keys;
  const keys = process.env.PROXYGRID_UPDATE_PUBLIC_KEYS
    ? JSON.parse(process.env.PROXYGRID_UPDATE_PUBLIC_KEYS)
    : committed;
  const test = process.env.PROXYGRID_UPDATE_TEST === '1';
  const baseUrl =
    process.env.PROXYGRID_UPDATE_BASE_URL ||
    'https://proxygrid.net/dl/updates/vpn';
  if (!test && !baseUrl.startsWith('https://')) {
    throw new Error(
      'PROXYGRID_UPDATE_BASE_URL must be https outside the update test.'
    );
  }
  if (
    !Array.isArray(keys) ||
    keys.some(k => typeof k?.id !== 'string' || typeof k?.spki !== 'string')
  ) {
    throw new Error('Update public keys must be a list of {id, spki}.');
  }
  return {keys, baseUrl, test};
}

export default ({sentryDsn, appVersion}) => [
  {
    entry: './client/electron/index.ts',
    target: 'electron-main',
    node: {
      __dirname: false,
      __filename: false,
    },
    module: {
      rules: [
        {
          test: /\.tsx?$/,
          use: 'ts-loader',
          exclude: /node_modules/,
        },
        {
          test: /\.node$/,
          use: 'node-loader',
        },
      ],
    },
    resolve: {
      extensions: ['.tsx', '.ts', '.js'],
    },
    plugins: [
      new webpack.DefinePlugin({
        SENTRY_DSN: JSON.stringify(sentryDsn),
        APP_VERSION: JSON.stringify(appVersion),
        UPDATE_CONFIG: JSON.stringify(updateConfig()),
      }),
    ],
    output: {
      filename: 'index.js',
      path: path.resolve(__dirname, '..', '..', 'output', 'client', 'electron'),
    },
  },
  {
    entry: './client/electron/preload.ts',
    target: 'electron-preload',
    module: {
      rules: [
        {
          test: /\.tsx?$/,
          use: 'ts-loader',
          exclude: /node_modules/,
        },
      ],
    },
    resolve: {
      extensions: ['.ts'],
    },
    output: {
      filename: 'preload.js',
      path: path.resolve(__dirname, '..', '..', 'output', 'client', 'electron'),
    },
  },
];
