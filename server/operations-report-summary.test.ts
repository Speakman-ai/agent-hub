import { describe, expect, it } from 'vitest';
import { summaryFromAnswer, waitingFact, type ReportFact } from './operations-report-summary.js';

const waiting = [{ title: 'Approve the deploy' }, { title: 'Resume the project' }];
const facts: ReportFact[] = [
  waitingFact({ waiting, waitingUnknown: [] }),
  { id: 'shipped_1', text: 'Finished in this period: 5 cards and 0 epics.' },
  { id: 'deploys_1', text: 'Nothing was deployed in this period.' },
  ...[1, 2, 3].map((n) => ({ id: `costs_${n}`, text: `Cost ${n}.` })),
];
const summary = (answer: string) => summaryFromAnswer(answer, facts);

describe('what waits for the person', () => {
  it('is named, and the rest is counted', () => {
    expect(facts[0]!.text).toBe('Waiting for you: Approve the deploy; Resume the project.');
    const many = ['a', 'b', 'c', 'd', 'e'].map((title) => ({ title }));
    expect(waitingFact({ waiting: many, waitingUnknown: [] }).text).toBe(
      'Waiting for you: a; b; c; and 2 more.',
    );
  });

  it('is only said to be nothing when that is known', () => {
    expect(waitingFact({ waiting: [], waitingUnknown: [] }).text).toBe(
      'Nothing is waiting for you.',
    );
    expect(waitingFact({ waiting: [], waitingUnknown: ['Approvals'] }).text).toContain(
      'Something may also be waiting under: Approvals.',
    );
  });
});

describe('the summary', () => {
  it('has the chosen sentences in their order, after what waits', () => {
    const expected =
      'Waiting for you: Approve the deploy; Resume the project. Nothing was deployed in this period. Finished in this period: 5 cards and 0 epics.';
    expect(summary('["deploys_1","shipped_1"]')).toBe(expected);
    expect(summary('```json\n["deploys_1","waiting","shipped_1","shipped_1"]\n```')).toBe(expected);
  });

  it.each([
    // Each of these has only numbers that are in the figures, and is wrong.
    'Nothing is waiting for you.',
    '2 cards were finished.',
    'The bounce rate was 5%.',
    '["Nothing is waiting for you."]',
    '["shipped_1","2 cards were finished."]',
    '{"shipped_1":"2 cards were finished."}',
    '["app_email_1"]',
    '[1]',
    '[]',
    '',
    '["shipped_1","deploys_1","costs_1","costs_2","costs_3"]',
  ])('is left out for the answer %s', (answer) => {
    expect(summary(answer)).toBeNull();
  });
});
