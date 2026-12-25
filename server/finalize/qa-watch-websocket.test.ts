import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import WebSocket from 'ws';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ScreencastViewer } from '../browser-screencast.js';
import { attachQaWatchWebSocket, parseQaWatchWebSocketSessionId } from './qa-watch-websocket.js';

const cleanups: Array<() => void> = [];
afterEach(() => cleanups.splice(0).forEach((fn) => fn()));

async function harness(canRead = true) {
  const server = createServer();
  const viewers = new Map<string, ScreencastViewer>();
  const listeners = new Set<(id: string) => void>();
  const state = { qaSession: 'qa-1' as string | null };
  const handle = attachQaWatchWebSocket(server, {
    sessionExists: (id) => id === 'own',
    qaSessionOf: () => state.qaSession,
    authenticate: () => ({ ok: true, userId: 'u', role: 'User' }),
    canRead: () => canRead,
    attachViewer: (id, viewer) => {
      viewers.set(id, viewer);
      viewer.onState({
        status: 'live',
        url: 'http://10.0.0.4:3000/board?x=1',
        viewport: null,
        surface: 'preview',
      });
      return () => viewers.delete(id);
    },
    subscribe: (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  cleanups.push(() => {
    handle.close();
    server.close();
  });
  const base = `ws://127.0.0.1:${(server.address() as AddressInfo).port}/api/sessions`;
  return { base, viewers, state, changed: (id = 'own') => listeners.forEach((fn) => fn(id)) };
}

async function open(url: string) {
  const ws = new WebSocket(url);
  const frames: any[] = [];
  ws.on('message', (raw) => frames.push(JSON.parse(raw.toString())));
  await once(ws, 'open');
  cleanups.push(() => ws.terminate());
  return { ws, frames, send: (f: object) => ws.send(JSON.stringify(f)) };
}

const status = (url: string) =>
  new Promise<number>((resolve) => {
    const ws = new WebSocket(url);
    ws.on('unexpected-response', (_req, res) => resolve(res.statusCode!));
    ws.on('error', () => {});
  });

describe('the QA watch socket', () => {
  it('has its own path', () => {
    expect(parseQaWatchWebSocketSessionId('/api/sessions/a/finalize-qa/browser/ws?token=x')).toBe(
      'a',
    );
    expect(parseQaWatchWebSocketSessionId('/api/sessions/a/browser/ws')).toBeNull();
  });

  it('hides sessions the caller may not read, and unknown ones', async () => {
    const refused = await harness(false);
    expect(await status(`${refused.base}/own/finalize-qa/browser/ws`)).toBe(404);
    const h = await harness();
    // The hidden QA session itself is not a way in.
    expect(await status(`${h.base}/qa-1/finalize-qa/browser/ws`)).toBe(404);
  });

  it('refuses every kind of input', async () => {
    const h = await harness();
    const c = await open(`${h.base}/own/finalize-qa/browser/ws`);
    c.send({ type: 'attach' });
    c.send({ type: 'input', input: { kind: 'text', text: 'x' } });
    c.send({ type: 'navigate', url: 'https://example.com' });
    c.send({ type: 'record_start' });
    await vi.waitFor(() => expect(c.frames).toHaveLength(4));
    // The runner's address stays on the server.
    expect(c.frames[0]).toMatchObject({ type: 'state', status: 'live', url: '/board?x=1' });
    expect(c.frames.slice(1).map((f) => f.code)).toEqual(['view_only', 'view_only', 'view_only']);
  });

  it('follows the second attempt and lets go of the first', async () => {
    const h = await harness();
    const c = await open(`${h.base}/own/finalize-qa/browser/ws`);
    c.send({ type: 'attach' });
    await vi.waitFor(() => expect([...h.viewers.keys()]).toEqual(['qa-1']));
    h.state.qaSession = null;
    h.changed('another-session');
    expect([...h.viewers.keys()]).toEqual(['qa-1']);
    h.changed();
    expect(h.viewers.size).toBe(0);
    h.state.qaSession = 'qa-2';
    h.changed();
    expect([...h.viewers.keys()]).toEqual(['qa-2']);
    await vi.waitFor(() =>
      expect(c.frames.map((f) => f.status)).toEqual(['live', 'closed', 'live']),
    );
    c.ws.close();
    await vi.waitFor(() => expect(h.viewers.size).toBe(0));
  });
});
