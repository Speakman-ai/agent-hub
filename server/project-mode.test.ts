import { afterEach, describe, it, expect, vi } from 'vitest';
import {
  getProjectMode,
  defaultSessionUseWorktreeFlag,
  sessionUsesWorktree,
  getWorkflowWorkspaceDir,
  isPlaceholderWorkflowCwd,
  projectWorksInPlace,
  sessionWorksInPlace,
  workInPlaceForNewProject,
} from './project-mode.js';
import type { Project } from './types.js';

describe('project-mode', () => {
  it('getProjectMode defaults to dev', () => {
    expect(getProjectMode(undefined)).toBe('dev');
    expect(getProjectMode(null)).toBe('dev');
    expect(getProjectMode({} as Project)).toBe('dev');
    expect(getProjectMode({ mode: 'dev' } as Project)).toBe('dev');
  });

  it('getProjectMode recognizes workflow', () => {
    expect(getProjectMode({ mode: 'workflow' } as Project)).toBe('workflow');
  });

  it('sessionUsesWorktree is true only for explicit 1', () => {
    expect(sessionUsesWorktree({ use_worktree: 1 })).toBe(true);
    expect(sessionUsesWorktree({ use_worktree: 0 })).toBe(false);
  });

  it('getWorkflowWorkspaceDir nests a workspace dir under the data dir', () => {
    expect(getWorkflowWorkspaceDir('/data/projects/foo')).toBe('/data/projects/foo/workspace');
  });

  it('isPlaceholderWorkflowCwd flags /tmp, empty, and the default cwd only', () => {
    const defaultCwd = '/home/agent';
    expect(isPlaceholderWorkflowCwd('/tmp', defaultCwd)).toBe(true);
    expect(isPlaceholderWorkflowCwd('/tmp/', defaultCwd)).toBe(true);
    expect(isPlaceholderWorkflowCwd('', defaultCwd)).toBe(true);
    expect(isPlaceholderWorkflowCwd(null, defaultCwd)).toBe(true);
    expect(isPlaceholderWorkflowCwd(undefined, defaultCwd)).toBe(true);
    expect(isPlaceholderWorkflowCwd('/home/agent', defaultCwd)).toBe(true);
    expect(isPlaceholderWorkflowCwd('/home/agent/', defaultCwd)).toBe(true);
    // A deliberately-set path is left untouched.
    expect(isPlaceholderWorkflowCwd('/var/data/mine', defaultCwd)).toBe(false);
    expect(isPlaceholderWorkflowCwd('/data/projects/foo/workspace', defaultCwd)).toBe(false);
  });

  it('defaultSessionUseWorktreeFlag is 1 for every project (worktree-only)', () => {
    // Agent Hub is now worktree-only for user-facing session flows. The
    // project-mode coupling was removed; internal callers that need a
    // shared-checkout session (preview-wizard) bypass this helper and
    // write directly to `stmts.createSession`.
    expect(defaultSessionUseWorktreeFlag({ mode: 'workflow' } as Project)).toBe(1);
    expect(defaultSessionUseWorktreeFlag({ mode: 'dev' } as Project)).toBe(1);
    expect(defaultSessionUseWorktreeFlag({} as Project)).toBe(1);
    expect(defaultSessionUseWorktreeFlag(undefined)).toBe(1);
    expect(defaultSessionUseWorktreeFlag(null)).toBe(1);
  });
});

describe('work-in-place local projects', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  const folder = { id: 'notes', workInPlace: true } as Project;

  it('hosted Hub ignores workInPlace and keeps worktree sessions', () => {
    vi.stubEnv('AGENT_HUB_MODE', '');
    expect(projectWorksInPlace(folder)).toBe(false);
    expect(defaultSessionUseWorktreeFlag(folder)).toBe(1);
    expect(workInPlaceForNewProject(true)).toBeUndefined();
    expect(sessionWorksInPlace(folder, { use_worktree: 0 })).toBe(false);
  });

  it('local mode: a folder project defaults sessions to no worktree', () => {
    vi.stubEnv('AGENT_HUB_MODE', 'local');
    expect(projectWorksInPlace(folder)).toBe(true);
    expect(defaultSessionUseWorktreeFlag(folder)).toBe(0);
    expect(defaultSessionUseWorktreeFlag({ id: 'repo' } as Project)).toBe(1);
    expect(sessionWorksInPlace(folder, { use_worktree: 0 })).toBe(true);
    expect(sessionWorksInPlace(folder, { use_worktree: 1 })).toBe(false);
  });

  it('local mode: an in-place session stays in place after the project toggle is turned off', () => {
    vi.stubEnv('AGENT_HUB_MODE', 'local');
    const session = { use_worktree: defaultSessionUseWorktreeFlag(folder) };
    const toggledOff = { ...folder, workInPlace: false } as Project;
    expect(defaultSessionUseWorktreeFlag(toggledOff)).toBe(1);
    expect(sessionWorksInPlace(toggledOff, session)).toBe(true);
  });

  it('local mode: sidebar and worktree-backed sessions are not in place', () => {
    vi.stubEnv('AGENT_HUB_MODE', 'local');
    expect(sessionWorksInPlace(folder, { use_worktree: 0, sidebar_parent_id: 'p' })).toBe(false);
    expect(sessionWorksInPlace(folder, { use_worktree: 0, worktree_path: '/wt' })).toBe(false);
  });

  it('local mode: new projects work in place unless the caller opts out', () => {
    vi.stubEnv('AGENT_HUB_MODE', 'local');
    expect(workInPlaceForNewProject(undefined)).toBe(true);
    expect(workInPlaceForNewProject(false)).toBe(false);
  });

  it('local mode: workflow projects are never in-place dev folders', () => {
    vi.stubEnv('AGENT_HUB_MODE', 'local');
    expect(projectWorksInPlace({ ...folder, mode: 'workflow' } as Project)).toBe(false);
  });
});
