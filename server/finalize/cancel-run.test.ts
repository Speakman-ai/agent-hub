import '../test/setup.js';
import { randomUUID } from 'crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { currentDbHandle, getDb, getStmts } from '../db.js';
import type { Project } from '../types.js';
import { cancelFinalizeRun, closeUnshippedPr } from './cancel-run.js';

describe('cancelFinalizeRun', () => {
  it('halts the session and cancels the row even when halting fails', () => {
    vi.spyOn(console, 'warn').mockImplementationOnce(() => {});
    const run = vi.fn();
    const broadcast = vi.fn();
    cancelFinalizeRun(
      { stmts: { failFinalizeRun: { run } } as never, broadcast },
      { id: 'r', session_id: 's' },
      () => {
        throw new Error('gone');
      },
    );
    expect(run).toHaveBeenCalledWith('cancelled', 'cancelled', 'r');
    expect(broadcast.mock.calls.map(([m]) => m.type)).toEqual([
      'finalize_run_phase_changed',
      'finalize_run_completed',
      'interrupted',
    ]);
  });
});

describe('closeUnshippedPr', () => {
  let project: Project;
  let sessionId: string;
  const close = vi.fn();
  const gh = vi.fn();
  const branch = 'setup';

  beforeEach(() => {
    close.mockReset();
    gh.mockReset().mockResolvedValue('[]');
    project = { id: `p-${randomUUID()}`, gitHost: 'agenthub' } as Project;
    sessionId = randomUUID();
  });

  function pushed(sha: string | null) {
    getDb().pragma('foreign_keys = OFF');
    getDb()
      .prepare(
        `INSERT INTO finalize_runs (id, card_id, session_id, project_id, branch, head_sha, idempotency_key,
           status, trigger_source, triggered_by_user_id, author_name, author_email, started_at, pushed_head_sha)
         VALUES (?, 'c', ?, ?, ?, 'h', ?, 'infra_error', 'agent_block', 'automation', 'a', 'a@example.com', 1, ?)`,
      )
      .run(randomUUID(), sessionId, project.id, branch, randomUUID(), sha);
    getDb().pragma('foreign_keys = ON');
  }
  const run = () =>
    closeUnshippedPr(
      { nativePr: { close } as never, config: {} as never },
      currentDbHandle(),
      { project, sessionId, branch },
      gh,
    );
  const openPr = (headSha: string) =>
    vi
      .spyOn(getStmts().getOpenPullRequestByHeadBranch, 'get')
      .mockReturnValueOnce({ number: 7, head_sha: headSha });

  it('closes a pull request on the Hub whose head this session pushed', async () => {
    pushed('abc');
    openPr('abc');
    await run();
    expect(close).toHaveBeenCalledWith({ project, number: 7 });
  });

  it("leaves somebody else's head alone", async () => {
    pushed('abc');
    openPr('def');
    await run();
    expect(close).not.toHaveBeenCalled();
  });

  it('does nothing when the session never pushed', async () => {
    pushed(null);
    project = { ...project, gitHost: undefined, githubRepo: 'acme/shop' } as Project;
    await run();
    expect(gh).not.toHaveBeenCalled();
  });

  describe('on GitHub', () => {
    const closed = () => gh.mock.calls.map(([args]) => args).filter((args) => args[1] === 'close');
    beforeEach(() => {
      project = { ...project, gitHost: undefined, githubRepo: 'acme/shop' } as Project;
      pushed('abc');
    });

    it('closes the one whose head this session pushed, by number', async () => {
      gh.mockResolvedValueOnce(JSON.stringify([{ number: 7, headRefOid: 'abc' }]));
      await run();
      expect(gh.mock.calls[0]![0]).toEqual(expect.arrayContaining(['list', '--head', branch]));
      expect(closed()).toEqual([['pr', 'close', '7', '--repo', 'acme/shop']]);
    });

    it('leaves one with another head open', async () => {
      gh.mockResolvedValueOnce(JSON.stringify([{ number: 7, headRefOid: 'def' }]));
      await run();
      expect(closed()).toEqual([]);
    });

    it('accepts that there is none, and reports a failed call', async () => {
      await run();
      expect(closed()).toEqual([]);
      gh.mockRejectedValueOnce(new Error('HTTP 502'));
      await expect(run()).rejects.toThrow('502');
    });
  });
});
