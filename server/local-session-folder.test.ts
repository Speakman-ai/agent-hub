import { describe, expect, it } from 'vitest';
import { localSessionFolderRefusal, PROJECT_FOLDER_REQUIRED } from './local-session-folder.js';
import type { Project } from './types.js';

const link = {
  hubId: 'h1',
  hubUrl: 'https://hub.test',
  projectId: 'remote',
  projectName: 'Remote',
  gitRemoteName: 'hub',
  linkedAt: '2026-01-01T00:00:00Z',
  gateway: true,
};

function project(over: Partial<Project>): Project {
  return { id: 'p', name: 'Proj', cwd: '', ...over } as Project;
}

describe('localSessionFolderRefusal', () => {
  it('refuses a Hub-linked project with no folder', () => {
    const r = localSessionFolderRefusal(project({ remoteLink: link }));
    expect(r?.code).toBe(PROJECT_FOLDER_REQUIRED);
    expect(r?.error).toMatch(/Proj has no folder on this computer/);
  });

  it('allows a linked project that has a folder', () => {
    expect(localSessionFolderRefusal(project({ remoteLink: link, cwd: '/src/p' }))).toBeNull();
  });

  it('ignores projects that are not served from a Hub', () => {
    expect(localSessionFolderRefusal(project({}))).toBeNull();
    expect(
      localSessionFolderRefusal(project({ remoteLink: { ...link, gateway: undefined } })),
    ).toBeNull();
    expect(localSessionFolderRefusal(null)).toBeNull();
  });

  it('allows workflow projects, which have no code folder', () => {
    expect(
      localSessionFolderRefusal(
        project({ remoteLink: link, mode: 'workflow' } as Partial<Project>),
      ),
    ).toBeNull();
  });
});
