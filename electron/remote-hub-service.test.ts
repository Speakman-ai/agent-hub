import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createRemoteHubKeystore, type KeyCipher } from './remote-hub-keystore.js';
import {
  REMOTE_HUB_BRIDGE_REQUEST,
  REMOTE_HUB_BRIDGE_RESPONSE,
  attachRemoteHubBridge,
  createRemoteHubService,
  handleRemoteHubBridgeMessage,
  listReuseCandidates,
  type ReuseSources,
} from './remote-hub-service.js';

const HUB = 'https://hub.example.com';
const PERSONAL = 'ahub_personalkey000000000000';
const MINTED = 'ahub_mintedkey00000000000000';

const cipher: KeyCipher = {
  isEncryptionAvailable: () => true,
  encryptString: (s) => Buffer.from(Buffer.from(s).toString('hex')),
  decryptString: (b) => Buffer.from(b.toString(), 'hex').toString(),
};

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

/** A fake Hub: health requires auth, the given keys are valid. */
function fakeHub(validKeys: Set<string>, opts: { mintStatus?: number } = {}) {
  return vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const key = headers['X-API-Key'];
    if (url.endsWith('/api/health')) return json({ authRequired: true });
    if (url.endsWith('/api/agents')) return json([], validKeys.has(key) ? 200 : 401);
    if (url.endsWith('/api/auth/me')) {
      if (!validKeys.has(key)) return json({ error: 'Invalid API key.' }, 401);
      return json({ user: { id: 'u1', email: 'dev@example.com' } });
    }
    if (url.endsWith('/api/auth/keys') && init?.method === 'POST') {
      if (headers.Authorization !== 'Bearer jwt-1') return json({ error: 'no' }, 401);
      if (opts.mintStatus) return json({ error: 'nope' }, opts.mintStatus);
      validKeys.add(MINTED);
      return json({ id: 'key-1', token: MINTED }, 201);
    }
    if (url.includes('/api/auth/keys/') && init?.method === 'DELETE') {
      return json({ ok: true }, validKeys.has(key) ? 200 : 401);
    }
    return json({ error: 'not found' }, 404);
  });
}

let dir: string;
let sources: ReuseSources;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'remote-hub-svc-'));
  sources = { connection: null, authRecord: null, savedServers: [] };
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function service(fetchImpl: ReturnType<typeof fakeHub>) {
  const keystore = createRemoteHubKeystore(dir, cipher);
  const svc = createRemoteHubService({
    keystore,
    reuseSources: () => sources,
    hostname: () => 'laptop',
    fetchImpl: fetchImpl as unknown as typeof fetch,
  });
  return { svc, keystore };
}

describe('listReuseCandidates', () => {
  it('offers a stamped JWT and personal keys, never the global key', () => {
    const candidates = listReuseCandidates({
      connection: { mode: 'remote', remoteUrl: `${HUB}/`, apiKey: 'global-break-glass' },
      authRecord: { token: 'jwt', origin: 'https://other.example.com' },
      savedServers: [
        { remote_url: 'https://keyed.example.com', api_key: PERSONAL },
        { remote_url: 'https://global.example.com', api_key: 'not-personal' },
      ],
    });
    expect(candidates).toEqual([
      { url: 'https://other.example.com', kind: 'session' },
      { url: 'https://keyed.example.com', kind: 'api_key' },
    ]);
  });

  it('skips expired JWTs', () => {
    const candidates = listReuseCandidates(
      {
        connection: null,
        authRecord: { token: 'jwt', origin: HUB, expiresAt: '2020-01-01T00:00:00Z' },
        savedServers: [],
      },
      Date.parse('2026-01-01'),
    );
    expect(candidates).toEqual([]);
  });
});

describe('remote hub service', () => {
  it('adds a Hub from a pasted personal key and records who it is', async () => {
    const { svc, keystore } = service(fakeHub(new Set([PERSONAL])));
    const hub = (await svc.addManual({ url: `${HUB}/`, apiKey: PERSONAL })).hub;
    expect(hub).toMatchObject({ url: HUB, status: 'ok', mintedByUs: false });
    expect(hub.user?.email).toBe('dev@example.com');
    expect(keystore.getKey(hub.id)).toBe(PERSONAL);
  });

  it('rejects a key that is not a personal ahub_ key without calling the Hub', async () => {
    const fetchImpl = fakeHub(new Set());
    const { svc } = service(fetchImpl);
    await expect(svc.addManual({ url: HUB, apiKey: 'global-key' })).rejects.toMatchObject({
      code: 'not_personal_key',
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('reports a revoked key as signed out', async () => {
    const { svc } = service(fakeHub(new Set()));
    await expect(svc.addManual({ url: HUB, apiKey: PERSONAL })).rejects.toMatchObject({
      code: 'signed_out',
    });
  });

  it('mints a dedicated key from the saved sign-in', async () => {
    sources.authRecord = { token: 'jwt-1', origin: HUB };
    const fetchImpl = fakeHub(new Set());
    const { svc, keystore } = service(fetchImpl);
    const hub = (await svc.addReuse({ url: HUB })).hub;
    expect(hub).toMatchObject({ keyId: 'key-1', mintedByUs: true, status: 'ok' });
    expect(keystore.getKey(hub.id)).toBe(MINTED);
    const mintCall = fetchImpl.mock.calls.find(
      ([u, i]) => String(u).endsWith('/api/auth/keys') && i?.method === 'POST',
    );
    expect(JSON.parse(String(mintCall?.[1]?.body))).toEqual({ name: 'Agent Hub desktop (laptop)' });
    expect(readFileSync(keystore.indexPath, 'utf8')).not.toContain(MINTED);
  });

  it('refuses reuse for a Hub this app holds no sign-in for', async () => {
    const { svc } = service(fakeHub(new Set()));
    await expect(svc.addReuse({ url: HUB })).rejects.toMatchObject({ code: 'no_reusable_sign_in' });
  });

  it('re-verify flips status to signed_out after revocation, and back', async () => {
    const valid = new Set([PERSONAL]);
    const { svc } = service(fakeHub(valid));
    const hub = (await svc.addManual({ url: HUB, apiKey: PERSONAL })).hub;
    valid.delete(PERSONAL);
    expect((await svc.verify({ id: hub.id })).status).toBe('signed_out');
    expect(() => svc.getKey({ url: HUB })).toThrow(/Signed out/);
    valid.add(PERSONAL);
    expect((await svc.verify({ id: hub.id })).status).toBe('ok');
    expect(svc.getKey({ url: HUB }).key).toBe(PERSONAL);
  });

  it('remove revokes a key this app minted, and skips pasted keys', async () => {
    sources.authRecord = { token: 'jwt-1', origin: HUB };
    const fetchImpl = fakeHub(new Set([PERSONAL]));
    const { svc } = service(fetchImpl);
    const minted = (await svc.addReuse({ url: HUB })).hub;
    const removed = await svc.remove({ id: minted.id });
    expect(removed.remoteRevoke).toEqual({ status: 'revoked' });
    expect(
      fetchImpl.mock.calls.some(
        ([u, i]) => String(u) === `${HUB}/api/auth/keys/key-1` && i?.method === 'DELETE',
      ),
    ).toBe(true);

    const pasted = (await svc.addManual({ url: HUB, apiKey: PERSONAL })).hub;
    expect((await svc.remove({ id: pasted.id })).remoteRevoke).toEqual({ status: 'skipped' });
    expect(svc.list()).toEqual([]);
  });

  it('pasting the stored minted key keeps it ours and does not revoke it', async () => {
    sources.authRecord = { token: 'jwt-1', origin: HUB };
    const fetchImpl = fakeHub(new Set());
    const { svc, keystore } = service(fetchImpl);
    await svc.addReuse({ url: HUB });
    const again = (await svc.addManual({ url: HUB, apiKey: MINTED })).hub;
    expect(again).toMatchObject({ keyId: 'key-1', mintedByUs: true, status: 'ok' });
    expect(keystore.getKey(again.id)).toBe(MINTED);
    expect(fetchImpl.mock.calls.some(([, i]) => i?.method === 'DELETE')).toBe(false);
  });

  it('revokes a freshly minted key when it cannot be stored locally', async () => {
    sources.authRecord = { token: 'jwt-1', origin: HUB };
    const fetchImpl = fakeHub(new Set());
    const keystore = createRemoteHubKeystore(dir, {
      ...cipher,
      isEncryptionAvailable: () => false,
    });
    const svc = createRemoteHubService({
      keystore,
      reuseSources: () => sources,
      hostname: () => 'laptop',
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    await expect(svc.addReuse({ url: HUB })).rejects.toMatchObject({
      code: 'keystore_unavailable',
    });
    expect(
      fetchImpl.mock.calls.some(
        ([u, i]) => String(u) === `${HUB}/api/auth/keys/key-1` && i?.method === 'DELETE',
      ),
    ).toBe(true);
    expect(keystore.list()).toEqual([]);
  });

  it('reports when the cleanup revoke of an unsaved minted key also fails', async () => {
    sources.authRecord = { token: 'jwt-1', origin: HUB };
    const hubFetch = fakeHub(new Set());
    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      if (init?.method === 'DELETE') throw new TypeError('fetch failed');
      return hubFetch(input, init);
    });
    const keystore = createRemoteHubKeystore(dir, {
      ...cipher,
      isEncryptionAvailable: () => false,
    });
    const svc = createRemoteHubService({
      keystore,
      reuseSources: () => sources,
      hostname: () => 'laptop',
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    await expect(svc.addReuse({ url: HUB })).rejects.toMatchObject({
      code: 'keystore_unavailable',
      message: expect.stringContaining('could not be revoked'),
    });
  });

  it('replacing a minted key revokes the old key with its own credential', async () => {
    sources.authRecord = { token: 'jwt-1', origin: HUB };
    const fetchImpl = fakeHub(new Set([PERSONAL]));
    const { svc, keystore } = service(fetchImpl);
    await svc.addReuse({ url: HUB });
    const replaced = await svc.addManual({ url: HUB, apiKey: PERSONAL });
    expect(replaced.replacedKeyRevoke).toEqual({ status: 'revoked' });
    expect(keystore.getKey(replaced.hub.id)).toBe(PERSONAL);
    const del = fetchImpl.mock.calls.find(([, i]) => i?.method === 'DELETE');
    expect(String(del?.[0])).toBe(`${HUB}/api/auth/keys/key-1`);
    expect((del?.[1]?.headers as Record<string, string>)['X-API-Key']).toBe(MINTED);
  });

  it('reports a failed revoke of the replaced minted key and keeps the new key', async () => {
    sources.authRecord = { token: 'jwt-1', origin: HUB };
    const hubFetch = fakeHub(new Set([PERSONAL]));
    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      if (init?.method === 'DELETE') throw new TypeError('fetch failed');
      return hubFetch(input, init);
    });
    const { svc, keystore } = service(fetchImpl as unknown as ReturnType<typeof fakeHub>);
    await svc.addReuse({ url: HUB });
    const replaced = await svc.addManual({ url: HUB, apiKey: PERSONAL });
    expect(replaced.replacedKeyRevoke).toEqual({ status: 'failed', message: 'fetch failed' });
    expect(keystore.getKey(replaced.hub.id)).toBe(PERSONAL);
  });

  it('markSignedOut flags the Hub by url', async () => {
    const { svc } = service(fakeHub(new Set([PERSONAL])));
    await svc.addManual({ url: HUB, apiKey: PERSONAL });
    expect(svc.markSignedOut({ url: `${HUB}/` }).status).toBe('signed_out');
  });
});

describe('overlapping operations on one Hub', () => {
  /** A fake Hub whose /api/auth/me waits until released. */
  function gatedHub(valid: Set<string>) {
    const inner = fakeHub(valid);
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => (release = r));
    let gated = false;
    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      if (gated && String(input).endsWith('/api/auth/me')) await gate;
      return inner(input, init);
    });
    return { fetchImpl, arm: () => (gated = true), release: () => release() };
  }

  it('refuses an add while a re-verify of the same Hub is in flight', async () => {
    const gate = gatedHub(new Set([PERSONAL, MINTED]));
    const { svc } = service(gate.fetchImpl as unknown as ReturnType<typeof fakeHub>);
    const { hub } = await svc.addManual({ url: HUB, apiKey: PERSONAL });
    gate.arm();
    const verifying = svc.verify({ id: hub.id });
    await expect(svc.addManual({ url: HUB, apiKey: MINTED })).rejects.toMatchObject({
      code: 'busy',
    });
    gate.release();
    expect(await verifying).toMatchObject({ id: hub.id, status: 'ok' });
  });

  it('refuses an add while a remove of the same Hub is revoking its key', async () => {
    sources.authRecord = { token: 'jwt-1', origin: HUB };
    const inner = fakeHub(new Set());
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => (release = r));
    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      if (init?.method === 'DELETE') await gate;
      return inner(input, init);
    });
    const { svc, keystore } = service(fetchImpl as unknown as ReturnType<typeof fakeHub>);
    const { hub } = await svc.addReuse({ url: HUB });
    const removing = svc.remove({ id: hub.id });
    await expect(svc.addManual({ url: HUB, apiKey: MINTED })).rejects.toMatchObject({
      code: 'busy',
    });
    release();
    await removing;
    expect(keystore.list()).toEqual([]);
  });

  it('lets a different Hub proceed while one is busy', async () => {
    const gate = gatedHub(new Set([PERSONAL]));
    const { svc } = service(gate.fetchImpl as unknown as ReturnType<typeof fakeHub>);
    const { hub } = await svc.addManual({ url: HUB, apiKey: PERSONAL });
    gate.arm();
    const verifying = svc.verify({ id: hub.id });
    gate.release();
    await expect(
      svc.addManual({ url: 'https://other.example.com', apiKey: PERSONAL }),
    ).resolves.toBeTruthy();
    await verifying;
  });

  it('re-verify of a replaced record reports unknown_hub, never a null hub', async () => {
    const { svc } = service(fakeHub(new Set([PERSONAL, MINTED])));
    const { hub } = await svc.addManual({ url: HUB, apiKey: PERSONAL });
    await svc.addManual({ url: HUB, apiKey: MINTED });
    await expect(svc.verify({ id: hub.id })).rejects.toMatchObject({ code: 'unknown_hub' });
  });

  it('ignores a signed-out report for a key from a record since replaced', async () => {
    const { svc } = service(fakeHub(new Set([PERSONAL, MINTED])));
    const { hub: old } = await svc.addManual({ url: HUB, apiKey: PERSONAL });
    const { hub: current } = await svc.addManual({ url: HUB, apiKey: MINTED });
    expect(svc.markSignedOut({ url: HUB, hubId: old.id })).toMatchObject({
      id: current.id,
      status: 'ok',
    });
    expect(svc.markSignedOut({ url: HUB, hubId: current.id }).status).toBe('signed_out');
  });
});

describe('IPC bridge', () => {
  it('ignores messages that are not bridge requests', async () => {
    const { svc } = service(fakeHub(new Set()));
    expect(await handleRemoteHubBridgeMessage({ type: 'tsx' }, svc)).toBeNull();
    expect(await handleRemoteHubBridgeMessage('hello', svc)).toBeNull();
  });

  it('answers an unknown origin with unknown_hub and never a key', async () => {
    const { svc } = service(fakeHub(new Set()));
    const res = await handleRemoteHubBridgeMessage(
      {
        type: REMOTE_HUB_BRIDGE_REQUEST,
        id: 'r1',
        op: 'getKey',
        args: { url: 'https://nope.example.com' },
      },
      svc,
    );
    expect(res).toEqual({
      type: REMOTE_HUB_BRIDGE_RESPONSE,
      id: 'r1',
      ok: false,
      error: { code: 'unknown_hub', message: 'No remote Hub with that URL.' },
    });
  });

  it('rejects unknown ops', async () => {
    const { svc } = service(fakeHub(new Set()));
    const res = await handleRemoteHubBridgeMessage(
      { type: REMOTE_HUB_BRIDGE_REQUEST, id: 'r2', op: 'constructor' },
      svc,
    );
    expect(res).toMatchObject({ ok: false, error: { code: 'invalid_request' } });
  });

  it('replies on the child channel with the matching id', async () => {
    const { svc } = service(fakeHub(new Set([PERSONAL])));
    await svc.addManual({ url: HUB, apiKey: PERSONAL });
    const child = Object.assign(new EventEmitter(), { send: vi.fn(() => true), connected: true });
    attachRemoteHubBridge(child, svc);
    child.emit('message', {
      type: REMOTE_HUB_BRIDGE_REQUEST,
      id: 'r3',
      op: 'getKey',
      args: { url: HUB },
    });
    await vi.waitFor(() => expect(child.send).toHaveBeenCalled());
    expect(child.send).toHaveBeenCalledWith({
      type: REMOTE_HUB_BRIDGE_RESPONSE,
      id: 'r3',
      ok: true,
      result: { url: HUB, hubId: expect.any(String), key: PERSONAL },
    });
  });
});
