import { describe, expect, it, vi } from 'vitest';
import { createLocalServerApi, isAllowedBridgeOrigin } from './local-session-bridge.js';

const HUB = 'https://hub.example.com';
const gate = {
  remoteBases: [HUB, 'https://other.example.com/prefix'],
  localOrigins: ['http://localhost:3051', 'http://127.0.0.1:3051'],
};

describe('origin gating', () => {
  it('allows a configured remote Hub', () => {
    expect(isAllowedBridgeOrigin(HUB, gate)).toBe(true);
    expect(isAllowedBridgeOrigin('https://other.example.com', gate)).toBe(true);
  });

  it('rejects the local UI, unknown origins and non-http pages', () => {
    expect(isAllowedBridgeOrigin('http://localhost:3051', gate)).toBe(false);
    expect(
      isAllowedBridgeOrigin('http://localhost:3051', {
        ...gate,
        remoteBases: ['http://localhost:3051'],
      }),
    ).toBe(false);
    expect(isAllowedBridgeOrigin('https://evil.example.com', gate)).toBe(false);
    expect(isAllowedBridgeOrigin('file://', gate)).toBe(false);
    expect(isAllowedBridgeOrigin('null', gate)).toBe(false);
    expect(isAllowedBridgeOrigin(undefined, gate)).toBe(false);
  });
});

describe('local server API', () => {
  it('lists projects and surfaces server errors', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(new Response(JSON.stringify([{ id: 'app', cwd: '', agents: [] }])))
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: 'boom' }), { status: 500 }));
    const api = createLocalServerApi(
      'http://127.0.0.1:3051/api/',
      fetchImpl as unknown as typeof fetch,
    );
    expect((await api.listProjects()).map((p) => p.id)).toEqual(['app']);
    await expect(api.listProjects()).rejects.toThrow('boom');
    expect(fetchImpl.mock.calls[0][0]).toBe('http://127.0.0.1:3051/api/projects');
  });

  it('asks the repo-source route where a remote project lives', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ remoteProject: { id: 'a b', name: 'A' }, source: 'hub' })),
      );
    const api = createLocalServerApi(
      'http://127.0.0.1:3051/api',
      fetchImpl as unknown as typeof fetch,
    );
    expect((await api.repoSource('hub-1', 'a b')).source).toBe('hub');
    expect(fetchImpl.mock.calls[0][0]).toBe(
      'http://127.0.0.1:3051/api/local/remote-hubs/hub-1/projects/a%20b/repo-source',
    );
  });
});
