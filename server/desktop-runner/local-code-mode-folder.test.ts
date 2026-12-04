import { describe, expect, it } from 'vitest';
import { localCodeModeFolder } from './local-code-mode-folder.js';
import { createLocalRunnerHost, type LocalRunnerHostDeps } from './local-host.js';
import {
  DESKTOP_RUNNER_IPC_CODE_MODE_FOLDER_RESULT,
  DESKTOP_RUNNER_IPC_LOCAL_CODE_MODE_FOLDER,
} from '../../shared/utils/desktopRunnerProtocol.js';

const onDisk = (dirs: string[]) => (dir: string) => dirs.includes(dir);

describe('localCodeModeFolder', () => {
  it('answers with the worktree of a known session', () => {
    expect(
      localCodeModeFolder(
        { worktree_path: '/ws/session-1' },
        { isDirectory: onDisk(['/ws/session-1']) },
      ),
    ).toEqual({ ok: true, folder: '/ws/session-1' });
  });

  it('refuses an unknown or deleted session', () => {
    expect(localCodeModeFolder(undefined).ok).toBe(false);
    expect(
      localCodeModeFolder(
        { worktree_path: '/ws/session-1', deleted_at: '2026-12-01' },
        { isDirectory: () => true },
      ).ok,
    ).toBe(false);
  });

  it('refuses a session with no worktree, or one missing from disk', () => {
    const none = localCodeModeFolder({ worktree_path: null }, { isDirectory: () => true });
    expect(none).toEqual({ ok: false, error: 'This session has no worktree on this computer.' });
    const gone = localCodeModeFolder({ worktree_path: '/ws/gone' }, { isDirectory: () => false });
    expect(gone.ok).toBe(false);
  });
});

describe('local Code mode folder over the runner IPC channel', () => {
  function host(sessions: Record<string, { worktree_path: string | null }>) {
    const sent: Array<Record<string, unknown>> = [];
    const deps = {
      getProjects: () => [],
      getSession: (id: string) =>
        sessions[id] ? { id, agent_id: 'a', ...sessions[id] } : undefined,
      isDirectory: onDisk(['/ws/s1']),
      send: (msg: unknown) => sent.push(msg as Record<string, unknown>),
      logger: { warn: () => {} },
    } as unknown as LocalRunnerHostDeps;
    return { host: createLocalRunnerHost(deps), sent };
  }

  it('replies with the folder for a known session and refuses the rest', () => {
    const t = host({ s1: { worktree_path: '/ws/s1' }, s2: { worktree_path: null } });
    for (const [id, sessionId] of [
      ['q1', 's1'],
      ['q2', 's2'],
      ['q3', 'nope'],
    ]) {
      expect(
        t.host.handleMessage({ type: DESKTOP_RUNNER_IPC_LOCAL_CODE_MODE_FOLDER, id, sessionId }),
      ).toBe(true);
    }
    expect(t.sent).toEqual([
      { type: DESKTOP_RUNNER_IPC_CODE_MODE_FOLDER_RESULT, id: 'q1', ok: true, folder: '/ws/s1' },
      expect.objectContaining({ id: 'q2', ok: false }),
      expect.objectContaining({ id: 'q3', ok: false }),
    ]);
  });
});
