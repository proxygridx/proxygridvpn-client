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

import {spawn} from 'child_process';
import * as path from 'path';

import {shell} from 'electron';

/**
 * Starts the official installer (already verified against the signed manifest).
 *
 * Windows: through ShellExecute (PowerShell Start-Process), so the installer's own UAC prompt
 * appears; `spawn` cannot start an executable that requires elevation. "silent" runs the official
 * NSIS installer without its wizard, as an update of the installed app ("/S --updated"), and
 * restarts the app when done ("--force-run"). "interactive" opens the normal wizard. Resolves once
 * the installer has started; rejects if it did not (for example UAC declined: "canceled").
 *
 * macOS (not shipped yet): opens the verified disk image for the user to replace the app.
 */
export async function launchInstaller(
  file: string,
  mode: 'silent' | 'interactive'
): Promise<void> {
  if (process.platform === 'win32') {
    const args =
      mode === 'silent' ? "-ArgumentList '/S','--updated','--force-run' " : '';
    await new Promise<void>((resolve, reject) => {
      const ps = spawn(
        path.join(
          process.env.SystemRoot ?? 'C:\\Windows',
          'System32',
          'WindowsPowerShell',
          'v1.0',
          'powershell.exe'
        ),
        [
          '-NoProfile',
          '-NonInteractive',
          '-ExecutionPolicy',
          'Bypass',
          '-Command',
          // The path comes from the environment, never from the command text.
          `$ErrorActionPreference = 'Stop'; Start-Process -FilePath $env:PG_UPDATE_INSTALLER ${args}`,
        ],
        {
          env: {...process.env, PG_UPDATE_INSTALLER: file},
          windowsHide: true,
          stdio: ['ignore', 'ignore', 'pipe'],
        }
      );
      let err = '';
      ps.stderr.on('data', d => (err = (err + d).slice(-2000)));
      ps.on('error', reject);
      ps.on('exit', code => {
        if (code === 0) resolve();
        else
          reject(
            new Error(
              /cancel/i.test(err)
                ? 'Installation canceled'
                : err.trim().split('\n')[0] ||
                  `installer did not start (${code})`
            )
          );
      });
    });
    return;
  }
  if (process.platform === 'darwin') {
    const error = await shell.openPath(file);
    if (error) throw new Error(error);
    return;
  }
  throw new Error('In-app installation is not supported on this platform.');
}
