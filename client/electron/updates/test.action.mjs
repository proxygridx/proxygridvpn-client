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

import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import url from 'node:url';

/**
 * @description Runs the updater unit tests (pure Node, no Electron): compiles the *.test.ts files
 * in client/electron/updates with tsc and runs them with node:test.
 */
export async function main() {
  const dir = path.dirname(url.fileURLToPath(import.meta.url));
  const root = path.resolve(dir, '..', '..', '..');
  const out = fs.mkdtempSync(
    path.join(process.env.RUNNER_TEMP || os.tmpdir(), 'pg-updates-test-')
  );
  const tests = fs.readdirSync(dir).filter(f => f.endsWith('.test.ts'));
  const tsc = spawnSync(
    process.execPath,
    [
      path.join(root, 'node_modules', 'typescript', 'bin', 'tsc'),
      '--outDir',
      out,
      '--rootDir',
      dir,
      '--module',
      'commonjs',
      '--moduleResolution',
      'node',
      '--target',
      'es2022',
      '--lib',
      'es2022',
      '--types',
      'node',
      '--strict',
      '--skipLibCheck',
      '--esModuleInterop',
      ...tests.map(t => path.join(dir, t)),
    ],
    {stdio: 'inherit'}
  );
  if (tsc.status !== 0) throw new Error('tsc failed');
  const run = spawnSync(
    process.execPath,
    ['--test', ...tests.map(t => path.join(out, t.replace(/\.ts$/, '.js')))],
    {stdio: 'inherit'}
  );
  fs.rmSync(out, {recursive: true, force: true});
  if (run.status !== 0) throw new Error('updater tests failed');
}

if (import.meta.url === url.pathToFileURL(process.argv[1]).href) {
  await main(...process.argv.slice(2));
}
