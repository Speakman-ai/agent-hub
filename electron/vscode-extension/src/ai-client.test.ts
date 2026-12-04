import http from 'http';
import type { AddressInfo } from 'net';
import { streamAi } from './ai-client.js';
import { EDITOR_BRIDGE_AI_PATH } from '../../code-mode-ai-protocol.js';

let servers: http.Server[] = [];
afterEach(async () => {
  await Promise.all(servers.map((s) => new Promise((r) => s.close(r))));
  servers = [];
});

/** A stand-in for main's end: `respond` writes the raw response. */
async function serve(
  respond: (req: http.IncomingMessage, res: http.ServerResponse, body: string) => void,
) {
  const requests: Array<{ path?: string; auth?: string; body: string }> = [];
  const closed: boolean[] = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      requests.push({ path: req.url, auth: req.headers.authorization, body });
      res.on('close', () => closed.push(!res.writableFinished));
      respond(req, res, body);
    });
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;
  return { config: { port, token: 'tok', sessionId: 's' }, requests, closed };
}

describe('streamAi', () => {
  it('consumes a stream split at odd points and returns the result', async () => {
    const raw =
      'data: {"type":"delta","text":"Hel"}\n\n' +
      ': keepalive\n\n' +
      'data: {"type":"delta","text":"lo"}\r\n\r\n' +
      'data: {"type":"done","finishReason":"stop","usage":{"inputTokens":1,"outputTokens":2,"cachedInputTokens":null},"provider":"gemini","model":"g"}\n\n';
    const { config, requests } = await serve((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      let i = 0;
      const tick = () => {
        if (i >= raw.length) return res.end();
        res.write(raw.slice(i, i + 9));
        i += 9;
        setTimeout(tick, 1);
      };
      tick();
    });
    const deltas: string[] = [];
    const result = await streamAi(
      config,
      { purpose: 'completion', prompt: 'p' },
      { onDelta: (t) => deltas.push(t) },
    );
    expect(deltas).toEqual(['Hel', 'lo']);
    expect(result).toEqual({
      ok: true,
      text: 'Hello',
      finishReason: 'stop',
      usage: { inputTokens: 1, outputTokens: 2, cachedInputTokens: null },
      provider: 'gemini',
      model: 'g',
    });
    expect(requests[0]).toEqual({
      path: EDITOR_BRIDGE_AI_PATH,
      auth: 'Bearer tok',
      body: JSON.stringify({ purpose: 'completion', prompt: 'p' }),
    });
  });

  it('returns a typed error event with the text so far', async () => {
    const { config } = await serve((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write('data: {"type":"delta","text":"x"}\n\n');
      res.end(
        'data: {"type":"error","error":{"kind":"context_too_long","message":"Too long."}}\n\n',
      );
    });
    expect(await streamAi(config, { purpose: 'edit', prompt: 'p' })).toEqual({
      ok: false,
      text: 'x',
      error: { kind: 'context_too_long', message: 'Too long.' },
    });
  });

  it('reports a stream that ends without a result', async () => {
    const { config } = await serve((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end('data: {"type":"delta","text":"x"}\n\n');
    });
    expect(await streamAi(config, { purpose: 'edit', prompt: 'p' })).toMatchObject({
      ok: false,
      text: 'x',
      error: { kind: 'unavailable' },
    });
  });

  it('maps a refused request to a typed error', async () => {
    const { config } = await serve((_req, res) => {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'unauthorized', message: 'Missing token.' }));
    });
    expect(await streamAi(config, { purpose: 'edit', prompt: 'p' })).toEqual({
      ok: false,
      text: '',
      error: { kind: 'unavailable', message: 'Missing token.' },
    });
  });

  it('settles when a refused response is cut off mid-body', async () => {
    const { config } = await serve((_req, res) => {
      res.writeHead(502, { 'Content-Type': 'application/json', 'Content-Length': '500' });
      res.write('{"ok":false,"mess');
      setTimeout(() => res.destroy(), 5);
    });
    expect(await streamAi(config, { purpose: 'edit', prompt: 'p' })).toMatchObject({
      ok: false,
      error: { kind: 'unavailable' },
    });
  });

  it('settles when a stream is cut off mid-body', async () => {
    const { config } = await serve((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write('data: {"type":"delta","text":"x"}\n\n');
      setTimeout(() => res.destroy(), 5);
    });
    expect(await streamAi(config, { purpose: 'edit', prompt: 'p' })).toMatchObject({
      ok: false,
      text: 'x',
      error: { kind: 'unavailable' },
    });
  });

  it('closes the connection when cancelled', async () => {
    const { config, closed } = await serve((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write('data: {"type":"delta","text":"a"}\n\n');
    });
    const controller = new AbortController();
    const pending = streamAi(
      config,
      { purpose: 'completion', prompt: 'p' },
      { signal: controller.signal, onDelta: () => controller.abort() },
    );
    expect(await pending).toEqual({
      ok: false,
      text: 'a',
      error: { kind: 'cancelled', message: 'Cancelled.' },
    });
    await vi.waitFor(() => expect(closed).toEqual([true]));
  });

  it('opens a new connection for every request', async () => {
    const sockets = new Set<unknown>();
    const { config } = await serve((req, res) => {
      sockets.add(req.socket);
      res.writeHead(200, { 'Content-Type': 'text/event-stream', Connection: 'keep-alive' });
      res.end(
        'data: {"type":"done","finishReason":"stop","usage":{"inputTokens":null,"outputTokens":null,"cachedInputTokens":null},"provider":"openai","model":"m"}\n\n',
      );
    });
    for (let i = 0; i < 3; i += 1) {
      expect((await streamAi(config, { purpose: 'edit', prompt: 'p' })).ok).toBe(true);
    }
    expect(sockets.size).toBe(3);
  });

  it('does not connect when already cancelled', async () => {
    const { config, requests } = await serve((_req, res) => res.end());
    const controller = new AbortController();
    controller.abort();
    expect(
      await streamAi(config, { purpose: 'edit', prompt: 'p' }, { signal: controller.signal }),
    ).toMatchObject({ ok: false, error: { kind: 'cancelled' } });
    expect(requests).toEqual([]);
  });

  it('reports an unreachable bridge', async () => {
    expect(
      await streamAi({ port: 1, token: 't', sessionId: 's' }, { purpose: 'edit', prompt: 'p' }),
    ).toMatchObject({ ok: false, error: { kind: 'unavailable' } });
  });
});
