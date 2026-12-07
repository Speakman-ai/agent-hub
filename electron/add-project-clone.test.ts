import { describe, expect, it, vi } from 'vitest';
import { cloneHubProject, parseCloneHubProjectRequest } from './add-project-clone.js';

const HUB = { id: 'h1', url: 'https://hub.example.com', status: 'ok' };

function deps(over: Partial<Parameters<typeof cloneHubProject>[0]> = {}) {
  return {
    hubs: vi.fn(() => [HUB]),
    repoSource: vi.fn(async () => ({
      remoteProject: { id: 'acme', name: 'Acme' },
      source: 'hub' as const,
    })),
    pickFolder: vi.fn(async () => '/work' as string | null),
    cloneRepo: vi.fn(async () => ({ ok: true as const, path: '/work/acme' })),
    ...over,
  };
}

const REQ = { hubId: 'h1', remoteProjectId: 'acme', projectName: 'Acme' };

describe('cloneHubProject', () => {
  it('clones a Hub-hosted project into the picked folder', async () => {
    const d = deps();
    expect(await cloneHubProject(d, REQ)).toEqual({ ok: true, path: '/work/acme' });
    expect(d.cloneRepo).toHaveBeenCalledWith({
      hubUrl: HUB.url,
      projectId: 'acme',
      projectName: 'Acme',
      repo: { source: 'hub' },
      parent: '/work',
    });
  });

  it('stops before the picker when there is nothing to clone', async () => {
    const d = deps({
      repoSource: vi.fn(async () => ({
        remoteProject: { id: 'acme', name: 'Acme' },
        source: null,
      })),
    });
    const res = await cloneHubProject(d, REQ);
    expect(res.ok).toBe(false);
    expect(d.pickFolder).not.toHaveBeenCalled();
  });

  it('reports a cancelled picker', async () => {
    const d = deps({ pickFolder: vi.fn(async () => null) });
    expect(await cloneHubProject(d, REQ)).toMatchObject({ ok: false, cancelled: true });
    expect(d.cloneRepo).not.toHaveBeenCalled();
  });

  it('refuses an unknown or signed-out Hub', async () => {
    expect((await cloneHubProject(deps(), { ...REQ, hubId: 'nope' })).ok).toBe(false);
    const signedOut = deps({ hubs: vi.fn(() => [{ ...HUB, status: 'signed_out' }]) });
    const res = await cloneHubProject(signedOut, REQ);
    expect(res).toMatchObject({ ok: false, error: expect.stringContaining('signed out') });
    expect(signedOut.repoSource).not.toHaveBeenCalled();
  });

  it('validates the request', () => {
    expect(parseCloneHubProjectRequest(null)).toBeNull();
    expect(parseCloneHubProjectRequest({ hubId: 'h1' })).toBeNull();
    expect(parseCloneHubProjectRequest({ hubId: 'h1', remoteProjectId: 'a' })).toEqual({
      hubId: 'h1',
      remoteProjectId: 'a',
      projectName: 'a',
    });
  });
});
