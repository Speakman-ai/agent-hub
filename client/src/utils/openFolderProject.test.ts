import { describe, it, expect, vi } from 'vitest';
import {
  isOpenFolderAvailable,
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
