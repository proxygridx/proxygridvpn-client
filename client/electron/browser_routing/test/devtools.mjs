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

// Minimal remote-control clients for the live Browser Routing test: Chrome DevTools Protocol for
// the Chromium family and WebDriver BiDi for Firefox. The test connects directly to the browser on
// 127.0.0.1 (not through the route); pages the browser loads still go through its route.
//
// Both expose: open(), navigate(url) -> {ok, error}, evaluate(expression) -> JSON-decoded value
// (the expression must evaluate to a string, usually JSON.stringify(...)), close().

import {setTimeout as sleep} from 'node:timers/promises';

class Rpc {
  constructor(url) {
    this.url = url;
    this.nextId = 1;
    this.pending = new Map();
  }

  async connect() {
    this.ws = new WebSocket(this.url);
    await new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve, {once: true});
      this.ws.addEventListener('error', () => reject(new Error(`cannot connect to ${this.url}`)), {once: true});
    });
    this.ws.addEventListener('message', ev => {
      let msg;
      try {
        msg = JSON.parse(typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString());
      } catch {
        return;
      }
      const p = msg.id !== undefined && this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      if (msg.error) p.reject(new Error(typeof msg.error === 'string' ? `${msg.error}: ${msg.message ?? ''}` : msg.error.message ?? JSON.stringify(msg.error)));
      else p.resolve(msg.result);
    });
  }

  send(method, params = {}, extra = {}, timeoutMs = 60000) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} timed out`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: v => (clearTimeout(timer), resolve(v)),
        reject: e => (clearTimeout(timer), reject(e)),
      });
      this.ws.send(JSON.stringify({id, method, params, ...extra}));
    });
  }

  close() {
    try {
      this.ws?.close();
    } catch {
      // already closed
    }
  }
}

/** Chromium family (Chrome, Edge, Cốc Cốc) over CDP, started with --remote-debugging-port. */
export class CdpBrowser {
  constructor(port) {
    this.port = port;
  }

  async open(timeoutMs = 30000) {
    const deadline = Date.now() + timeoutMs;
    let wsUrl;
    while (!wsUrl) {
      try {
        const r = await fetch(`http://127.0.0.1:${this.port}/json/version`);
        wsUrl = (await r.json()).webSocketDebuggerUrl;
      } catch {
        if (Date.now() > deadline) throw new Error(`DevTools not available on port ${this.port}`);
        await sleep(500);
      }
    }
    this.rpc = new Rpc(wsUrl);
    await this.rpc.connect();
    const {targetId} = await this.rpc.send('Target.createTarget', {url: 'about:blank'});
    const {sessionId} = await this.rpc.send('Target.attachToTarget', {targetId, flatten: true});
    this.sessionId = sessionId;
    await this.cmd('Page.enable');
    await this.cmd('Network.enable');
    await this.cmd('Network.setCacheDisabled', {cacheDisabled: true});
  }

  cmd(method, params = {}, timeoutMs) {
    return this.rpc.send(method, params, {sessionId: this.sessionId}, timeoutMs);
  }

  async navigate(url, timeoutMs = 45000) {
    try {
      const r = await this.cmd('Page.navigate', {url}, timeoutMs);
      if (r.errorText) return {ok: false, error: r.errorText};
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const s = await this.cmd('Runtime.evaluate', {expression: 'document.readyState', returnByValue: true});
        if (s.result?.value === 'complete') return {ok: true};
        if (Date.now() > deadline) return {ok: false, error: 'load timed out'};
        await sleep(300);
      }
    } catch (e) {
      return {ok: false, error: e.message};
    }
  }

  async evaluate(expression, timeoutMs = 45000) {
    const r = await this.cmd('Runtime.evaluate', {expression, awaitPromise: true, returnByValue: true}, timeoutMs);
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return JSON.parse(r.result.value);
  }

  close() {
    this.rpc?.close();
  }
}

/** Firefox over WebDriver BiDi, started with --remote-debugging-port. */
export class BidiBrowser {
  constructor(port) {
    this.port = port;
  }

  async open(timeoutMs = 30000) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      try {
        this.rpc = new Rpc(`ws://127.0.0.1:${this.port}/session`);
        await this.rpc.connect();
        break;
      } catch (e) {
        if (Date.now() > deadline) throw e;
        await sleep(500);
      }
    }
    await this.rpc.send('session.new', {capabilities: {}});
    const tree = await this.rpc.send('browsingContext.getTree', {});
    this.context = tree.contexts[0].context;
  }

  async navigate(url, timeoutMs = 45000) {
    try {
      await this.rpc.send('browsingContext.navigate', {context: this.context, url, wait: 'complete'}, {}, timeoutMs);
      // Firefox shows its own error page for failed loads; treat it as a failure.
      const href = await this.evaluate('JSON.stringify(document.documentURI)');
      if (String(href).startsWith('about:neterror') || String(href).startsWith('about:certerror')) {
        return {ok: false, error: href.split('&')[0]};
      }
      return {ok: true};
    } catch (e) {
      return {ok: false, error: e.message};
    }
  }

  async evaluate(expression, timeoutMs = 45000) {
    const r = await this.rpc.send(
      'script.evaluate',
      {expression, target: {context: this.context}, awaitPromise: true, resultOwnership: 'none'},
      {},
      timeoutMs
    );
    if (r.type === 'exception') throw new Error(r.exceptionDetails?.text ?? 'script exception');
    return JSON.parse(r.result.value);
  }

  close() {
    this.rpc?.close();
  }
}
