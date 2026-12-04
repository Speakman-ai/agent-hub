import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createAiProviderGateway } from './ai-provider-auth.js';
import {
  AI_PROVIDER_CHANNELS,
  registerAiProviderIpc,
  type IpcSenderEvent,
} from './ai-provider-ipc.js';
import { createAiProviderStore } from './ai-provider-store.js';
import { createAiUsageStore } from './ai-usage-store.js';
import { isCodeModeLocalUiSender } from './code-mode-bridge.js';
import { fakeCipher } from './test/fake-key-cipher.js';

const KEY = 'sk-proj-ipcsecretvalue0123456789abcdef';
const LOCAL = ['http://localhost:3051', 'http://127.0.0.1:3051'];

type Handler = (event: IpcSenderEvent, ...args: unknown[]) => unknown;

function setup(opts: { available?: boolean; fetch?: (url: string) => Promise<Response> } = {}) {
  const handlers = new Map<string, Handler>();
  const store = createAiProviderStore(dir, fakeCipher({ available: opts.available }));
  const gateway = createAiProviderGateway({
    store,
    fetch: opts.fetch ?? (async () => new Response(JSON.stringify({ data: [{ id: 'm1' }] }))),
  });
  const panels = new Set<number>();
  const usage = createAiUsageStore(dir, { writeDelayMs: 0 });
  registerAiProviderIpc({
    ipcMain: { handle: (channel, listener) => handlers.set(channel, listener) },
    isAllowedSender: (event) =>
      isCodeModeLocalUiSender({
        senderOrigin: event.senderFrame?.origin,
        isPanel: panels.has(event.sender.id),
        localOrigins: LOCAL,
      }),
    store,
    gateway,
    usage,
  });
  const call = (origin: string, channel: string, payload?: unknown, senderId = 1) =>
    handlers.get(channel)!({ sender: { id: senderId }, senderFrame: { origin } }, payload);
  return { call, store, panels, handlers, usage };
}

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'ai-ipc-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('AI provider IPC', () => {
  it('registers every channel', () => {
    const { handlers } = setup();
    expect([...handlers.keys()].sort()).toEqual(Object.values(AI_PROVIDER_CHANNELS).sort());
  });

  it('refuses remote Hub pages and Code mode panels', async () => {
    const { call, store, panels } = setup();
    for (const channel of Object.values(AI_PROVIDER_CHANNELS)) {
      expect(
        await call('https://hub.example.com', channel, { provider: 'openai', key: KEY }),
      ).toMatchObject({ ok: false });
    }
    panels.add(7);
    expect(
      await call(
        'http://localhost:3051',
        AI_PROVIDER_CHANNELS.save,
        { provider: 'openai', key: KEY },
        7,
      ),
    ).toMatchObject({ ok: false });
    expect(store.get('openai').configured).toBe(false);
  });

  it('never returns the key from any channel', async () => {
    const { call } = setup();
    const local = 'http://localhost:3051';
    const responses = [
      await call(local, AI_PROVIDER_CHANNELS.save, { provider: 'openai', key: KEY }),
      await call(local, AI_PROVIDER_CHANNELS.list),
      await call(local, AI_PROVIDER_CHANNELS.test, { provider: 'openai' }),
      await call(local, AI_PROVIDER_CHANNELS.test, { provider: 'openai', key: KEY }),
      await call(local, AI_PROVIDER_CHANNELS.models, { provider: 'openai' }),
      await call(local, AI_PROVIDER_CHANNELS.setModels, { provider: 'openai', completion: 'm1' }),
      await call(local, AI_PROVIDER_CHANNELS.setDefaults, { edit: 'openai' }),
      await call(local, AI_PROVIDER_CHANNELS.remove, { provider: 'openai' }),
    ];
    expect(responses[0]).toMatchObject({ ok: true, provider: { keyPrefix: KEY.slice(0, 9) } });
    for (const r of responses) {
      expect(r).toMatchObject({ ok: true });
      expect(JSON.stringify(r)).not.toContain(KEY);
    }
  });

  it('scrubs the key from unexpected errors', async () => {
    const { call } = setup({
      fetch: async () => {
        throw Object.assign(new Error(`boom ${KEY}`), { name: 'Weird' });
      },
    });
    const res = await call('http://localhost:3051', AI_PROVIDER_CHANNELS.test, {
      provider: 'openai',
      key: KEY,
    });
    expect(res).toMatchObject({ ok: false });
    expect(JSON.stringify(res)).not.toContain(KEY);
  });

  it('refuses to save when secure storage is unavailable', async () => {
    const { call } = setup({ available: false });
    const list = await call('http://localhost:3051', AI_PROVIDER_CHANNELS.list);
    expect(list).toMatchObject({ ok: true, available: false });
    expect(
      await call('http://localhost:3051', AI_PROVIDER_CHANNELS.save, {
        provider: 'openai',
        key: KEY,
      }),
    ).toMatchObject({ ok: false, errorKind: 'storage_unavailable' });
  });

  it('rejects unknown providers and invalid custom URLs', async () => {
    const { call } = setup();
    const local = 'http://localhost:3051';
    expect(
      await call(local, AI_PROVIDER_CHANNELS.save, { provider: 'evil', key: KEY }),
    ).toMatchObject({
      ok: false,
      errorKind: 'invalid_input',
    });
    expect(
      await call(local, AI_PROVIDER_CHANNELS.save, {
        provider: 'custom',
        baseUrl: 'https://u:p@models.example.com/v1',
      }),
    ).toMatchObject({ ok: false, errorKind: 'invalid_input' });
  });

  it('stores and returns defaults', async () => {
    const { call } = setup();
    const local = 'http://localhost:3051';
    await call(local, AI_PROVIDER_CHANNELS.save, { provider: 'openai', key: KEY });
    await call(local, AI_PROVIDER_CHANNELS.save, {
      provider: 'gemini',
      key: 'AIzaSyExample0123456',
    });
    expect(
      await call(local, AI_PROVIDER_CHANNELS.setDefaults, { completion: 'gemini', edit: null }),
    ).toEqual({ ok: true, defaults: { completion: 'gemini', edit: null } });
    expect(await call(local, AI_PROVIDER_CHANNELS.list)).toMatchObject({
      defaults: { completion: 'gemini', edit: null },
    });
  });

  it('returns usage counts and resets them for one provider or all', async () => {
    const { call, usage } = setup();
    usage.record({ provider: 'openai', purpose: 'completion', model: 'm', inputTokens: 10 });
    usage.record({ provider: 'gemini', purpose: 'edit', model: 'g', outputTokens: 5 });
    const local = LOCAL[0];
    const before = (await call(local, AI_PROVIDER_CHANNELS.usage)) as any;
    expect(before.ok).toBe(true);
    expect(before.usage.providers.map((p: any) => p.provider)).toEqual(['openai', 'gemini']);
    const after = (await call(local, AI_PROVIDER_CHANNELS.resetUsage, {
      provider: 'openai',
    })) as any;
    expect(after.usage.providers.map((p: any) => p.provider)).toEqual(['gemini']);
    const cleared = (await call(local, AI_PROVIDER_CHANNELS.resetUsage, {})) as any;
    expect(cleared.usage.providers).toEqual([]);
    expect(await call(local, AI_PROVIDER_CHANNELS.resetUsage, { provider: 'nope' })).toMatchObject({
      ok: false,
      errorKind: 'invalid_input',
    });
  });
});
