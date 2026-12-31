import './test/setup.js';
import { describe, expect, it } from 'vitest';
import { answerMessage } from './always-ask-agent.js';
import { buildAssignedCardSessionContext } from './assign-card-context.js';
import {
  buildBackgroundShellCheckinPrompt,
  buildBackgroundShellWakePrompt,
} from './background-shells/background-shell-watch.js';
import { formatEpicManagerMessage } from './epic-manager-worker-message.js';
import { buildReviewerRulingMessage } from './finalize/dispute-ruling.js';
import { composeHubRelayWake } from './hub-relay.js';
import { HUB_WRITTEN_HEAD_CHARS, isHubWrittenMessage } from './hub-written-messages.js';
import { readinessWakeMessage } from './qa-readiness-wake.js';
import { buildRestartResumePrompt } from './restart-resume-notice.js';
import { buildPollerRunPrompt } from './session-pollers/session-poller-scheduler.js';
import type { KanbanCardRow } from './types.js';

type Arg<F extends (...args: never[]) => unknown, N extends number = 0> = Parameters<F>[N];

const poller = {
  ...{ task: 'Check dev', intervalMinutes: 30, durationMinutes: 0, runCount: 3, endsAt: null },
} as Arg<typeof buildPollerRunPrompt>;
const shell = { id: 's1', label: 'tests', command: 'npm test', status: 'exited', exitCode: 0 };
const wake = (n: number) =>
  buildBackgroundShellWakePrompt(
    Array.from({ length: n }, () => ({ ...shell, logTail: [] })) as unknown as Arg<
      typeof buildBackgroundShellWakePrompt
    >,
  );
const card = { id: 'c1', title: 'Add a page', description: 'x'.repeat(5000) } as KanbanCardRow;

const WRITTEN: Record<string, string> = {
  'a poller run': buildPollerRunPrompt(poller, new Date()),
  'a finished background command': wake(1),
  'several of them': wake(2),
  'a progress check': buildBackgroundShellCheckinPrompt([
    { ...shell, logTail: [], elapsedMs: 60_000 },
  ] as unknown as Arg<typeof buildBackgroundShellCheckinPrompt>),
  'a readiness check that ended': readinessWakeMessage(
    { head_sha: 'a'.repeat(40), session_id: 's', status: 'cancelled' } as Arg<
      typeof readinessWakeMessage
    >,
    's',
    [],
  ),
  'a resume after a restart': buildRestartResumePrompt({ hasEngineSession: true }),
  'a message of the epic manager': formatEpicManagerMessage({ name: 'Shop' }, 'Go on.'),
  'a ruling of the epic manager': buildReviewerRulingMessage([], 'Fix it.'),
  'a relayed report': composeHubRelayWake([]),
  'a card brief': buildAssignedCardSessionContext({ card, projectId: 'p' }),
};

describe('isHubWrittenMessage', () => {
  it.each(Object.entries(WRITTEN))('knows %s', (name, content) => {
    const head = name === 'a card brief' ? content : content.slice(0, HUB_WRITTEN_HEAD_CHARS);
    expect(isHubWrittenMessage(head)).toBe(true);
  });

  it.each([
    'Please add a test.',
    'Scheduled poller check-in failed again, can you look?',
    '# Task: write the page\nIt needs a title.',
    'The server restarted, go on',
    // A person pressed the button for this one.
    buildReviewerRulingMessage([], 'Fix it.', 'person'),
  ])('leaves %j to the person', (content) => {
    expect(isHubWrittenMessage(content)).toBe(false);
  });

  it('knows the other texts of the Hub', () => {
    const asked = { action: 'send', target: 'https://mail.example.com' };
    for (const text of [
      ...[
        { status: 'allowed' },
        { status: 'denied', resolution: 'deny' },
        { status: 'denied', resolution: 'timeout' },
      ].map((end) => answerMessage({ ...asked, ...end } as Arg<typeof answerMessage>)),
      '## Epic manager wake-up: Shop\n\nSent by the server; no person wrote this turn.',
      '# Epic brief: Shop\n\nEpic `e1`. You are its manager thread.',
      'New review on PR #7: **Reviewer** requested changes.\n\nFix it.',
    ]) {
      expect(isHubWrittenMessage(text)).toBe(true);
    }
  });
});
