import net from 'node:net';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { installFetchDispatcher } from './fetch-dispatcher.js';

const GLOBAL_DISPATCHER = Symbol.for('undici.globalDispatcher.1');
const BODY_SIZE = 64 * 1024;

type Globals = Record<symbol, unknown>;

/**
 * A raw TCP server that writes `chunks` and then closes, so the client sees
 * FIN while its response body is still unread and the parser is paused.
 */
async function serveThenClose(
  chunks: Buffer[],
): Promise<{ url: string; closed: Promise<void>; stop: () => void }> {
  let resolveClosed!: () => void;
  const closed = new Promise<void>((r) => (resolveClosed = r));
  const server = net.createServer((socket) => {
    socket.once('data', () => {
      for (const c of chunks) socket.write(c);
      socket.end();
      socket.on('close', () => resolveClosed());
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}/`, closed, stop: () => server.close() };
}

async function fetchAfterPeerClose(chunks: Buffer[]): Promise<string> {
  const srv = await serveThenClose(chunks);
  try {
    const res = await fetch(srv.url);
    // Leave the body unread until the peer has closed, so EOF lands on a
    // paused parser.
    await srv.closed;
    await new Promise((r) => setTimeout(r, 50));
    return await res.text();
  } finally {
    srv.stop();
  }
}

function withTimeout<T>(p: Promise<T>, ms = 2000): Promise<T> {
  return Promise.race([
    p,
    new Promise<T>((_, reject) =>
      setTimeout(() => reject(new Error(`still pending after ${ms}ms`)), ms),
    ),
  ]);
}

describe('installFetchDispatcher', () => {
  let saved: unknown;
  beforeEach(() => {
    saved = (globalThis as Globals)[GLOBAL_DISPATCHER];
    installFetchDispatcher();
  });
  afterEach(async () => {
    const current = (globalThis as Globals)[GLOBAL_DISPATCHER] as { close?: () => Promise<void> };
    (globalThis as Globals)[GLOBAL_DISPATCHER] = saved;
    await current?.close?.();
  });

  it('completes a body that ends with the connection after the parser paused', async () => {
    const body = 'x'.repeat(BODY_SIZE);
    const text = await withTimeout(
      fetchAfterPeerClose([
        Buffer.from('HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\n'),
        Buffer.from(body),
      ]),
    );
    expect(text.length).toBe(BODY_SIZE);
  });

  it('completes a full Content-Length body when the peer closes first', async () => {
    const body = 'y'.repeat(BODY_SIZE);
    const text = await withTimeout(
      fetchAfterPeerClose([
        Buffer.from(`HTTP/1.1 200 OK\r\nContent-Length: ${BODY_SIZE}\r\nConnection: close\r\n\r\n`),
        Buffer.from(body),
      ]),
    );
    expect(text).toBe(body);
  });

  it('fails a truncated Content-Length body instead of hanging', async () => {
    await expect(
      withTimeout(
        fetchAfterPeerClose([
          Buffer.from(`HTTP/1.1 200 OK\r\nContent-Length: ${BODY_SIZE * 2}\r\n\r\n`),
          Buffer.from('z'.repeat(BODY_SIZE)),
        ]),
      ),
    ).rejects.not.toThrow(/still pending/);
  });

  it('fails a truncated chunked body instead of hanging', async () => {
    await expect(
      withTimeout(
        fetchAfterPeerClose([
          Buffer.from('HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n'),
          Buffer.from(`${(BODY_SIZE * 2).toString(16)}\r\n`),
          Buffer.from('c'.repeat(BODY_SIZE)),
        ]),
      ),
    ).rejects.not.toThrow(/still pending/);
  });
});
