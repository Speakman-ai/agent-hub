import '../test/setup.js';
import { randomUUID } from 'crypto';
import { expect, it, vi } from 'vitest';
import {
  parseFinalizeQaRoundMetadata,
  finalizeQaRoundView,
} from '../../shared/utils/finalizeQaProgress.js';
import { launchBrowserSession } from '../browser.js';
import { getDb, getStmts } from '../db.js';
import { openVideoTestDb } from '../qa-run-video.testkit.js';

vi.mock('../browser.js', async (original) => ({
  ...(await original<object>()),
  launchBrowserSession: vi.fn(async () => ({ page: { setContent: vi.fn() } })),
  closeBrowserSession: vi.fn(),
}));

import { seedFixtureQaVideos } from './qa-videos.js';
import { fixtureAgentId } from './seed.js';

it('leaves a round that failed twice and one that passed, once', async () => {
  openVideoTestDb();
  const sessionId = randomUUID();
  const [agent, name] = [fixtureAgentId('proj', 'dev'), 'Keep card order after a drag'];
  getStmts().createSession.run(sessionId, agent, name, 'claude-code', 'sonnet', 0, 0, 1);

  // Interrupted at its first browser, the next start records everything again.
  vi.mocked(launchBrowserSession).mockRejectedValueOnce(new Error('no browser'));
  await expect(seedFixtureQaVideos({ projectId: 'proj', beatMs: 0 })).rejects.toThrow('no browser');
  expect(getStmts().getMessages.all(sessionId)).toHaveLength(0);
  expect(await seedFixtureQaVideos({ projectId: 'proj', beatMs: 0 })).toBe(true);
  expect(await seedFixtureQaVideos({ projectId: 'proj', beatMs: 0 })).toBe(false);

  const statuses = getDb().prepare('SELECT status FROM qa_runs ORDER BY iteration').pluck().all();
  expect(statuses).toEqual(['failed', 'failed', 'passed']);
  const messages = getStmts().getMessages.all(sessionId) as Array<{ metadata: string }>;
  const rounds = messages.map((m) => parseFinalizeQaRoundMetadata(m.metadata)).filter((p) => !!p);
  expect(rounds.map((p) => finalizeQaRoundView(p).headline)).toEqual([
    '1 of 2 cases failed',
    'All 2 cases passed',
  ]);
  expect(rounds[0]).toMatchObject({ recheckQaRunId: expect.any(String) });
  expect(messages).toHaveLength(3);
});
