import { describe, expect, it } from 'vitest';
import {
  cardsWaitingForPerson,
  findSetupRecordBlock,
  hostRequestsToPerson,
  parseSetupRecordBlock,
} from './setup-record-block.js';

const tag = (body: string) => `<agenthub:setup-record>${body}</agenthub:setup-record>`;
const DONE = {
  kind: 'qa',
  outcome: 'complete',
  decisions: [{ question: 'q', decision: 'd', why: 'w', evidence: ['e'] }],
  verified: [{ what: 'w', how: 'h', result: 'r' }],
};

describe('findSetupRecordBlock', () => {
  it('takes the last block and ignores a quoted example', () => {
    const text = `${tag('1')}\n\`\`\`xml\n${tag('2')}\n\`\`\`\n${tag('3')}\nThat is all.`;
    expect(findSetupRecordBlock(text)).toBe('3');
    expect(findSetupRecordBlock(`\`\`\`\n${tag('2')}\n\`\`\`\nEnd it like that.`)).toBeNull();
    expect(findSetupRecordBlock('nothing')).toBeNull();
  });

  it('accepts a block an agent fenced by mistake at the end, or closed without the prefix', () => {
    expect(findSetupRecordBlock(`Done.\n\`\`\`xml\n${tag('{}')}\n\`\`\``)).toBe('{}');
    expect(findSetupRecordBlock('<agenthub:setup-record>{}</setup-record>')).toBe('{}');
  });
});

describe('parseSetupRecordBlock', () => {
  it('fills what may be left out and cuts what is too long', () => {
    const long = { ...DONE.decisions[0], decision: 'x'.repeat(5000) };
    const parsed = parseSetupRecordBlock(JSON.stringify({ ...DONE, decisions: [long] }), 'qa');
    expect(parsed).toMatchObject({
      ok: true,
      record: { undecided: [], decisions: [{ alternative: null }] },
    });
    expect(parsed.ok && parsed.record.decisions[0]!.decision).toHaveLength(2000);
  });

  it('refuses a decision without evidence, and a success nothing was run for', () => {
    const bad = (over: object) => parseSetupRecordBlock(JSON.stringify({ ...DONE, ...over }), 'qa');
    expect(bad({ decisions: [{ ...DONE.decisions[0], evidence: [] }] })).toMatchObject({
      ok: false,
      error: expect.stringContaining('decisions.0.evidence'),
    });
    expect(bad({ verified: [] })).toMatchObject({ ok: false });
    expect(bad({ decisions: [] })).toMatchObject({ ok: false });
  });

  it('refuses a reason only the Hub gives', () => {
    const body = { kind: 'qa', outcome: 'stopped', reason: 'finalize_failed', detail: 'x' };
    expect(parseSetupRecordBlock(JSON.stringify(body), 'qa')).toMatchObject({ ok: false });
  });
});

describe('requests to a person', () => {
  it('are found among host actions, and other actions are not', () => {
    expect(
      hostRequestsToPerson([
        { tool: 'browser', op: 'navigate' },
        { tool: 'preview', op: 'start' },
        { tool: 'chrome', chrome: { op: 'tabs' } },
        { tool: 'chrome', chrome: { op: 'connect' }, reason: 'Read your mail' },
      ]),
    ).toEqual(['chrome connect (Read your mail)']);
  });

  it('are found among cards, while a question is recorded by its own text', () => {
    expect(cardsWaitingForPerson('', ['ask', 'forward'])).toEqual(['A forward card.']);
    expect(cardsWaitingForPerson('Never emit `agenthub:poller`.', [])).toEqual([]);
  });
});
