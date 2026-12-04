import { describe, it, expect, vi } from 'vitest';
import {
  isOpenFolderAvailable,
  lastOpenFolderSession,
  openFolderAsProject,
  openFolderDevAgentId,
  pickFolder,
} from './openFolderProject';

describe('isOpenFolderAvailable', () => {
  const desktop = { selectDirectory: vi.fn() };

  it('shows on a local server inside the desktop app', () => {
    expect(isOpenFolderAvailable(true, desktop)).toBe(true);
  });

  it('hides on a hosted Hub even inside the desktop app', () => {
    expect(isOpenFolderAvailable(false, desktop)).toBe(false);
  });

  it('hides without a native folder picker', () => {
    expect(isOpenFolderAvailable(true, undefined)).toBe(false);
    expect(isOpenFolderAvailable(true, {})).toBe(false);
  });
});

describe('pickFolder', () => {
  it('returns the picked folder, or null on cancel', async () => {
    expect(await pickFolder({ selectDirectory: async () => '/Users/me/app' })).toBe(
      '/Users/me/app',
    );
    expect(await pickFolder({ selectDirectory: async () => null })).toBeNull();
  });
});

describe('openFolderAsProject', () => {
  it('posts the folder and reports whether the project is new', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValue(new Response(JSON.stringify({ id: 'app' }), { status: 201 }));
    const out = await openFolderAsProject({
      path: ' /Users/me/app ',
      name: ' ',
      engine: 'codex',
      fetchImpl,
    });
    expect(out).toEqual({ project: { id: 'app' }, created: true });
    const [url, init] = fetchImpl.mock.calls[0];
    expect(String(url)).toMatch(/\/projects\/open-folder$/);
    expect(JSON.parse(init.body)).toEqual({ path: '/Users/me/app', engine: 'codex' });
  });

  it('treats 200 as an existing project and surfaces server errors', async () => {
    const ok = vi.fn().mockResolvedValue(new Response('{"id":"app"}', { status: 200 }));
    expect((await openFolderAsProject({ path: '/a', fetchImpl: ok })).created).toBe(false);
    const bad = vi
      .fn()
      .mockResolvedValue(new Response('{"error":"Not a folder: /a"}', { status: 400 }));
    await expect(openFolderAsProject({ path: '/a', fetchImpl: bad })).rejects.toThrow(
      'Not a folder: /a',
    );
  });
});

describe('openFolderDevAgentId', () => {
  it('prefers the <project>-dev agent', () => {
    expect(
      openFolderDevAgentId({
        id: 'app',
        agents: [
          { id: 'app-qa', role: 'qa' },
          { id: 'app-dev', role: 'dev' },
        ],
      }),
    ).toBe('app-dev');
    expect(openFolderDevAgentId({ id: 'x', agents: [{ id: 'y', role: 'dev' }] })).toBe('y');
    expect(openFolderDevAgentId({ id: 'x', agents: [] })).toBeNull();
  });
});

describe('lastOpenFolderSession', () => {
  const project = {
    id: 'notes',
    agents: [
      { id: 'notes-reviewer', role: 'reviewer' },
      { id: 'notes-dev', role: 'dev' },
    ],
  };

  it("picks the project's most recently updated live session across agents", async () => {
    const getSessions = vi.fn(async (agentId: string) =>
      agentId === 'notes-dev'
        ? [
            { id: 'a', updated_at: '2026-12-01T10:00:00Z' },
            { id: 'b', updated_at: '2026-12-03T10:00:00Z' },
            { id: 'c', updated_at: '2026-12-06T10:00:00Z', deleted_at: '2026-12-06' },
          ]
        : [{ id: 'r', updated_at: '2026-12-05T10:00:00Z' }],
    );
    expect((await lastOpenFolderSession(project, getSessions))?.id).toBe('r');
    expect(getSessions).toHaveBeenCalledTimes(2);
  });

  it('prefers a newer dev session over an older one on another agent', async () => {
    const getSessions = async (agentId: string) =>
      agentId === 'notes-dev'
        ? [{ id: 'd', updated_at: '2026-12-07T10:00:00Z' }]
        : [{ id: 'r', updated_at: '2026-12-05T10:00:00Z' }];
    expect((await lastOpenFolderSession(project, getSessions))?.id).toBe('d');
  });

  it('skips agents whose list fails, and is null when there is no session', async () => {
    const partial = async (agentId: string) => {
      if (agentId === 'notes-dev') throw new Error('offline');
      return [{ id: 'r', updated_at: '2026-12-05T10:00:00Z' }];
    };
    expect((await lastOpenFolderSession(project, partial))?.id).toBe('r');
    expect(await lastOpenFolderSession(project, async () => [])).toBeNull();
  });
});
