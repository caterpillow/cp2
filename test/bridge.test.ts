import assert from 'node:assert/strict';
import * as net from 'node:net';
import { describe, it } from 'node:test';
import { WebSocket } from 'ws';
import { Bridge } from '../bridge/src/extension';
import type { BridgeEvent } from '../shared/protocol';
import { Uri } from './fakeVscode';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const log = { appendLine: () => undefined };
const ctx = { subscriptions: [], globalStorageUri: Uri.file('/tmp/cp2-test-gs/User/globalStorage/x') } as any;

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const p = (s.address() as net.AddressInfo).port;
      s.close(() => resolve(p));
    });
  });
}

class FakeBrowser {
  ws!: WebSocket;
  got: any[] = [];
  constructor(
    private port: number,
    private origin = 'chrome-extension://abcdef',
    /** v2 hello: { browser, instance }; omitted: a v1 extension. */
    private who?: { browser: string; instance: string },
  ) {}
  open(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.ws = new WebSocket(`ws://127.0.0.1:${this.port}/`, { origin: this.origin });
      this.ws.on('open', () => {
        this.send(this.who ? { type: 'hello', role: 'browser', version: 2, ...this.who } : { type: 'hello', role: 'browser', version: 1 });
        resolve();
      });
      this.ws.on('message', (d) => {
        const m = JSON.parse(String(d));
        this.got.push(m);
        if (m.type === 'request') {
          if (m.op === 'scrape') this.send({ type: 'response', id: m.id, ok: true, result: { name: 'A. X', from: this.who?.browser ?? 'browser' } });
          else this.send({ type: 'response', id: m.id, ok: false, error: 'nope' });
        }
      });
      this.ws.on('error', reject);
    });
  }
  send(m: unknown) {
    this.ws.send(JSON.stringify(m));
  }
  close() {
    this.ws.close();
  }
  closed(): Promise<void> {
    return this.ws.readyState === WebSocket.CLOSED ? Promise.resolve() : new Promise((r) => this.ws.once('close', () => r()));
  }
}

const focusOf = (name: string) => ({ problem: { ref: { site: 'codeforces', contestId: '1', taskId: name, url: '' }, name, tests: [], scrapedAt: 1 }, contest: null });
const lastFocus = (evs: BridgeEvent[]) => [...evs].reverse().find((e) => e.type === 'focus') as Extract<BridgeEvent, { type: 'focus' }> | undefined;

describe('bridge', () => {
  it('relays between the browser and VS Code windows', async () => {
    const port = await freePort();
    const evA: BridgeEvent[] = [];
    const evB: BridgeEvent[] = [];
    const a = new Bridge(ctx, log, (e) => evA.push(e), port);
    await a.start();
    assert.equal(a.isLeader, true);
    const b = new Bridge(ctx, log, (e) => evB.push(e), port);
    await b.start();
    await sleep(200);
    assert.equal(b.isLeader, false, 'second window becomes a peer');

    const br = new FakeBrowser(port);
    await br.open();
    await sleep(100);
    assert.ok(evA.some((e) => e.type === 'connection' && e.connected));
    assert.ok(evB.some((e) => e.type === 'connection' && e.connected));

    // focus updates reach both windows
    br.send({ type: 'focus', focus: { problem: null, contest: { ref: { site: 'atcoder', contestId: 'abc400', url: '' }, name: 'ABC400', tasks: null, seenAt: 1 } } });
    await sleep(100);
    assert.ok(evA.some((e) => e.type === 'focus'));
    assert.ok(evB.some((e) => e.type === 'focus'));
    assert.equal(b.state().focus.contest?.name, 'ABC400');

    // requests from either window reach the browser
    assert.deepEqual(await a.request('scrape', {}), { name: 'A. X', from: 'browser' });
    assert.deepEqual(await b.request('scrape', {}), { name: 'A. X', from: 'browser' });
    await assert.rejects(b.request('tasks', { site: 'atcoder', contestId: 'x' }), /nope/);

    // icon imports go to the window focused last
    b.onWindowFocus(true);
    await sleep(50);
    br.send({ type: 'icon', requestId: 'r1', problem: null, error: 'x' });
    await sleep(100);
    assert.ok(evB.some((e) => e.type === 'icon' && e.requestId === 'r1'));
    assert.ok(!evA.some((e) => e.type === 'icon'));
    b.ack('r1', true, 'imported into a.cpp');
    await sleep(100);
    assert.ok(br.got.some((m) => m.type === 'ack' && m.requestId === 'r1' && m.ok && /a\.cpp/.test(m.message)));

    // web pages can't connect
    const evil = new WebSocket(`ws://127.0.0.1:${port}/`, { origin: 'https://evil.example' });
    const closed = await new Promise<number>((r) => evil.on('close', (code) => r(code)));
    assert.equal(closed, 1008);

    // leader window closes: the peer takes over
    br.close();
    a.dispose();
    await sleep(1500);
    assert.equal(b.isLeader, true, 'peer became leader');
    const br2 = new FakeBrowser(port);
    await br2.open();
    await sleep(100);
    assert.deepEqual(await b.request('scrape', {}), { name: 'A. X', from: 'browser' });
    br2.close();
    b.dispose();
  });

  it('with two browsers, follows the one used last; popup actions and their acks', async () => {
    const port = await freePort();
    const evA: BridgeEvent[] = [];
    const evB: BridgeEvent[] = [];
    const a = new Bridge(ctx, log, (e) => evA.push(e), port);
    await a.start();
    const b = new Bridge(ctx, log, (e) => evB.push(e), port);
    await b.start();
    await sleep(200);

    // Same unpacked extension in both browsers: same origin, different instance ids.
    const chrome = new FakeBrowser(port, 'chrome-extension://same', { browser: 'Chrome', instance: 'c1' });
    const brave = new FakeBrowser(port, 'chrome-extension://same', { browser: 'Brave', instance: 'b1' });
    await chrome.open();
    await brave.open();
    await sleep(100);
    assert.ok(chrome.got.some((m) => m.type === 'welcome' && m.version >= 2), 'v2 bridges say hello back');

    const t = Date.now();
    chrome.send({ type: 'focus', focus: focusOf('chrome-problem'), at: t - 1000 });
    await sleep(50);
    // Brave reconnecting re-sends an older focus: it doesn't take over.
    brave.send({ type: 'focus', focus: focusOf('brave-problem'), at: t - 5000 });
    await sleep(100);
    assert.equal(a.state().focus.problem?.name, 'chrome-problem');
    assert.equal(lastFocus(evB)?.focus.problem?.name, 'chrome-problem');
    assert.deepEqual(await b.request('scrape', {}), { name: 'A. X', from: 'Chrome' });
    assert.deepEqual(a.state().browsers, ['Chrome', 'Brave']);

    // Using Brave makes it the current browser: its focus, its scrapes.
    brave.send({ type: 'focus', focus: focusOf('brave-problem'), at: Date.now() });
    await sleep(100);
    assert.equal(lastFocus(evA)?.focus.problem?.name, 'brave-problem');
    assert.equal(b.state().focus.problem?.name, 'brave-problem');
    assert.deepEqual(await a.request('scrape', {}), { name: 'A. X', from: 'Brave' });
    assert.match(await b.describe(), /browsers connected: Brave, Chrome \(Brave used last\)/);

    // Chrome used again on the same page: the same focus, re-sent with a newer time, switches back.
    await sleep(5);
    chrome.send({ type: 'focus', focus: focusOf('chrome-problem'), at: Date.now() });
    await sleep(100);
    assert.equal(lastFocus(evA)?.focus.problem?.name, 'chrome-problem');
    const n = evA.filter((e) => e.type === 'focus').length;
    chrome.send({ type: 'focus', focus: focusOf('chrome-problem'), at: Date.now() });
    await sleep(100);
    assert.equal(evA.filter((e) => e.type === 'focus').length, n, 'nothing new for VS Code');

    // Popup actions: to the window focused last; the ack (with its result) back to the browser that asked.
    b.onWindowFocus(true);
    await sleep(50);
    brave.send({ type: 'action', requestId: 's1', action: { kind: 'status' } });
    await sleep(100);
    assert.ok(evB.some((e) => e.type === 'action' && e.requestId === 's1' && e.action.kind === 'status'));
    assert.ok(!evA.some((e) => e.type === 'action'));
    assert.deepEqual(await a.request('scrape', {}), { name: 'A. X', from: 'Chrome' }, 'opening the popup is not using the browser');
    b.ack('s1', true, '', { file: 'a.cpp', problem: '1 A', canSubmit: true });
    await sleep(100);
    const ack = brave.got.find((m) => m.type === 'ack' && m.requestId === 's1');
    assert.deepEqual(ack?.result, { file: 'a.cpp', problem: '1 A', canSubmit: true });
    assert.ok(!chrome.got.some((m) => m.type === 'ack' && m.requestId === 's1'));

    // Other actions count as using the browser; imports travel as `icon` events (which older cp2s answer).
    brave.send({ type: 'action', requestId: 'w1', action: { kind: 'writeContest', contest: null } });
    brave.send({ type: 'action', requestId: 'i1', action: { kind: 'import', problem: null, error: 'none' } });
    await sleep(100);
    assert.ok(evB.some((e) => e.type === 'action' && e.requestId === 'w1' && e.action.kind === 'writeContest'));
    assert.ok(evB.some((e) => e.type === 'icon' && e.requestId === 'i1' && e.error === 'none'));
    assert.equal(lastFocus(evA)?.focus.problem?.name, 'brave-problem');
    assert.deepEqual(await a.request('scrape', {}), { name: 'A. X', from: 'Brave' });
    a.ack('w1', true, 'pick a folder');
    await sleep(100);
    assert.ok(brave.got.some((m) => m.type === 'ack' && m.requestId === 'w1' && m.ok && m.result === undefined));

    // A v1 extension's icon click still works.
    const v1 = new FakeBrowser(port);
    await v1.open();
    await sleep(50);
    v1.send({ type: 'icon', requestId: 'old', problem: null, error: 'x' });
    await sleep(100);
    assert.ok(evB.some((e) => e.type === 'icon' && e.requestId === 'old'));
    b.ack('old', false, 'x');
    await sleep(100);
    assert.ok(v1.got.some((m) => m.type === 'ack' && m.requestId === 'old'));
    v1.close();
    await v1.closed();

    // Brave's service worker restarts: the new socket replaces the old one, which the bridge drops.
    const brave2 = new FakeBrowser(port, 'chrome-extension://same', { browser: 'Brave', instance: 'b1' });
    await brave2.open();
    await brave.closed();
    await sleep(100);
    assert.deepEqual(a.state().browsers, ['Brave', 'Chrome']);
    brave2.send({ type: 'focus', focus: focusOf('brave-problem'), at: Date.now() - 60000 });
    await sleep(50);
    assert.deepEqual(await a.request('scrape', {}), { name: 'A. X', from: 'Brave' }, 'keeps the old connection\'s last use');

    // The current browser closes: VS Code gets the other browser's focus, and requests go there.
    brave2.close();
    await brave2.closed();
    await sleep(100);
    assert.equal(lastFocus(evA)?.focus.problem?.name, 'chrome-problem');
    assert.deepEqual(await b.request('scrape', {}), { name: 'A. X', from: 'Chrome' });
    assert.ok(!evA.some((e) => e.type === 'connection' && !e.connected), 'still connected');

    chrome.close();
    await chrome.closed();
    await sleep(100);
    assert.ok(evA.some((e) => e.type === 'connection' && !e.connected));
    b.dispose();
    a.dispose();
  });
});
