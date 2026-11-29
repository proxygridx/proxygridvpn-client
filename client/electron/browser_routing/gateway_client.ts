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
 * Talks to the pg-gateway helper over its stdin/stdout JSON-lines protocol (see
 * client/go/outline/browserrouting/manager.go). Access keys are only ever written to the pipe,
 * never passed on the command line or logged.
 */

import {ChildProcessWithoutNullStreams, spawn} from 'node:child_process';
import {EventEmitter} from 'node:events';
import * as readline from 'node:readline';

export type GatewayStatus =
  | 'starting'
  | 'connected'
  | 'upstream_down'
  | 'stopped';

export interface GatewayStats {
  session: string;
  status: GatewayStatus;
  port: number;
  bytesUp: number;
  bytesDown: number;
  conns: number;
  activeConns: number;
  refused: number;
  dialErrors: number;
}

interface Pending {
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * Events: 'status' (session: string, status: GatewayStatus), 'exit' (code: number | null).
 */
export class GatewayClient extends EventEmitter {
  private proc: ChildProcessWithoutNullStreams | null = null;
  private nextId = 1;
  private pending = new Map<number, Pending>();

  constructor(private readonly binaryPath: string) {
    super();
  }

  get running(): boolean {
    return this.proc !== null;
  }

  /** The helper's process id, while it runs. */
  get pid(): number | undefined {
    return this.proc?.pid;
  }

  /** Starts the helper if it is not running. */
  ensureStarted(): void {
    if (this.proc) return;
    const proc = spawn(this.binaryPath, [], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.proc = proc;
    const rl = readline.createInterface({input: proc.stdout});
    rl.on('line', line => this.onLine(line));
    proc.stderr.on('data', (d: Buffer) => {
      // Diagnostics only; the helper never writes access keys.
      console.warn(`[pg-gateway] ${d.toString().trimEnd()}`);
    });
    proc.on('exit', code => {
      this.proc = null;
      for (const [, p] of this.pending) {
        clearTimeout(p.timer);
        p.reject(new Error('the gateway helper exited'));
      }
      this.pending.clear();
      this.emit('exit', code);
    });
    proc.on('error', err => {
      console.error('[pg-gateway] failed to start', err);
    });
  }

  private onLine(line: string) {
    let msg: {
      id?: number;
      ok?: boolean;
      error?: string;
      result?: unknown;
      event?: string;
      session?: string;
      status?: GatewayStatus;
    };
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (msg.event === 'status' && msg.session && msg.status) {
      this.emit('status', msg.session, msg.status);
      return;
    }
    if (typeof msg.id !== 'number') return;
    const p = this.pending.get(msg.id);
    if (!p) return;
    this.pending.delete(msg.id);
    clearTimeout(p.timer);
    if (msg.ok) p.resolve(msg.result);
    else p.reject(new Error(msg.error || 'gateway request failed'));
  }

  private call<T>(
    req: Record<string, unknown>,
    timeoutMs = 40_000
  ): Promise<T> {
    this.ensureStarted();
    const proc = this.proc;
    if (!proc)
      return Promise.reject(new Error('the gateway helper is not running'));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error('the gateway helper did not answer'));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: v => resolve(v as T),
        reject,
        timer,
      });
      proc.stdin.write(JSON.stringify({id, ...req}) + '\n');
    });
  }

  hello(): Promise<{
    version: string;
    physicalInterface: string;
    networkError?: string;
  }> {
    return this.call({op: 'hello'});
  }

  /** Starts a gateway for a session; resolves with its port on 127.0.0.1. */
  async start(
    session: string,
    accessKey: string,
    expectServer?: string
  ): Promise<number> {
    const r = await this.call<{port: number}>({
      op: 'start',
      session,
      accessKey,
      expectServer,
    });
    return r.port;
  }

  /** Trusts the process tree of the browser launched for the session. */
  async allow(session: string, pid: number): Promise<void> {
    await this.call({op: 'allow', session, pid});
  }

  /** Measures the session's public exit IP through its own upstream. */
  async exitIp(session: string, url?: string): Promise<string> {
    const r = await this.call<{ip: string}>({op: 'exitip', session, url});
    return r.ip;
  }

  async stop(session: string): Promise<void> {
    await this.call({op: 'stop', session});
  }

  stats(): Promise<GatewayStats[]> {
    return this.call({op: 'stats'});
  }

  /** Stops the helper; every gateway closes with it. */
  shutdown(): void {
    if (!this.proc) return;
    this.proc.stdin.end();
    const proc = this.proc;
    const t = setTimeout(() => {
      if (proc.exitCode === null) proc.kill();
    }, 3000) as unknown as {unref?: () => void};
    t.unref?.();
  }
}
