import { describe, expect, it, vi } from 'vitest';
import {
  HANDOFF_IMPORTED_KEY,
  buildHandoffBanner,
  buildHandoffDigest,
  importedTimestamps,
  isHandoffImportedMessage,
} from './session-handoff.js';
import { historyForBootstrap } from './session-handoff-messages.js';

describe('handoff transcript import', () => {
  it('keeps imported rows out of the CLI history but replays the banner', () => {
    const rows = [
      { id: 'a', metadata: JSON.stringify({ [HANDOFF_IMPORTED_KEY]: true }) },
      { id: 'b', metadata: JSON.stringify({ [HANDOFF_IMPORTED_KEY]: true }) },
      { id: 'banner', metadata: JSON.stringify({ handoffBanner: true }) },
      { id: 'later', metadata: null },
      { id: 'mention', metadata: JSON.stringify({ note: HANDOFF_IMPORTED_KEY }) },
    ];
    expect(historyForBootstrap(rows).map((r) => r.id)).toEqual(['banner', 'later', 'mention']);
    expect(isHandoffImportedMessage({ metadata: '{not json handoffImported' })).toBe(false);
  });

  it('orders timestamps monotonically and never in the future', () => {
    const now = Date.parse('2026-12-02T12:00:00Z');
    const stamps = importedTimestamps(
      [
        { role: 'user', content: 'a', created_at: '2026-12-02T10:00:00Z' },
        { role: 'assistant', content: 'b', created_at: '2026-12-02T09:00:00Z' },
        { role: 'user', content: 'c', created_at: 'garbage' },
        { role: 'user', content: 'd', created_at: '2027-01-01T00:00:00Z' },
      ],
      now,
    );
    expect(stamps).toEqual([
      '2026-12-02 10:00:00',
      '2026-12-02 10:00:00',
      '2026-12-02 12:00:00',
      '2026-12-02 12:00:00',
    ]);
  });

  it('builds a digest from the asks and the last reply when no summary is sent', () => {
    const digest = buildHandoffDigest([
      { role: 'user', content: 'Add a retry to the uploader' },
      { role: 'assistant', content: 'Working on it' },
      { role: 'user', content: 'Also cover the timeout' },
      { role: 'assistant', content: 'Done: retries three times and handles timeouts.' },
    ]);
    expect(digest).toContain('- Add a retry to the uploader');
    expect(digest).toContain('- Also cover the timeout');
    expect(digest).toContain('Done: retries three times');
    expect(buildHandoffDigest([])).toBe('');
  });

  it('names the source host, branch and summary in the banner', () => {
    const banner = buildHandoffBanner({
      sourceHost: 'ryans-mbp',
      branch: 'feat/x',
      headSha: 'a'.repeat(40),
      baseBranch: 'main',
      summary: 'Adds X.',
      importedCount: 3,
    });
    expect(banner).toContain('Handed off from a local session on ryans-mbp');
    expect(banner).toContain('`feat/x`');
    expect(banner).toContain('The 3 messages above');
    expect(banner).toContain('Adds X.');
  });
});

describe('handoff setup', () => {
  it('refuses to start Finalize when the checkout is not the accepted commit', async () => {
    const { execSync } = await import('child_process');
    const { mkdtempSync } = await import('fs');
    const os = await import('os');
    const path = await import('path');
    const { startHandoffSetup } = await import('./session-handoff.js');
    const repo = mkdtempSync(path.join(os.tmpdir(), 'handoff-moved-'));
    const git = (cmd: string) => execSync(`git ${cmd}`, { cwd: repo, stdio: 'pipe' }).toString();
    git('init --initial-branch=feat');
    git('-c user.email=t@e -c user.name=T commit --allow-empty -m one');
    const accepted = git('rev-parse HEAD').trim();
    // The branch moved on after the handoff was accepted.
    git('-c user.email=t@e -c user.name=T commit --allow-empty -m two');

    const session = {
      id: 'sess-moved',
      agent_id: 'dev',
      worktree_path: repo,
      worktree_branch: 'feat',
    };
    const addMessage = vi.fn();
    const startFinalize = vi.fn();
    const deps = {
      stmts: {
        getSession: { get: () => session },
        addMessage: { run: addMessage },
        touchSession: { run: vi.fn() },
        getMessageById: { get: () => undefined },
      },
      broadcast: vi.fn(),
      findAgent: () => ({ project: { id: 'p' }, agent: { id: 'dev' } }),
      provisionSessionWorkspace: vi.fn(async () => repo),
    };
    await startHandoffSetup(
      deps as never,
      {
        handoffId: 'h-moved',
        sessionId: session.id,
        branch: 'feat',
        headSha: accepted,
        userId: 'u',
      },
      startFinalize,
    );
    expect(startFinalize).not.toHaveBeenCalled();
    expect(String(addMessage.mock.calls[0][3])).toContain('The branch moved after the handoff');
  });
});
