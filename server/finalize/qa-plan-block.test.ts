import { describe, expect, it } from 'vitest';
import { parseQaCasesAnswer } from './qa-plan-block.js';

const block = (body: unknown) =>
  `Done.\n<agenthub:qa-cases>${typeof body === 'string' ? body : JSON.stringify(body)}</agenthub:qa-cases>`;
const c = { title: 'T', steps: '1. Open /', expected: 'Shown', covers: 'AC 1' };

describe('parseQaCasesAnswer', () => {
  it('reads cases, joining steps given as a list', () => {
    expect(parseQaCasesAnswer(block({ cases: [{ ...c, steps: ['1. a', '2. b'] }] }))).toEqual({
      kind: 'cases',
      cases: [{ ...c, steps: '1. a\n2. b', screenSize: 'desktop' }],
    });
  });

  it('reads the screen size of a case, and names the sizes when it is unknown', () => {
    expect(parseQaCasesAnswer(block({ cases: [{ ...c, screenSize: 'tablet' }] }))).toMatchObject({
      cases: [{ screenSize: 'tablet' }],
    });
    expect(parseQaCasesAnswer(block({ cases: [c, { ...c, screenSize: 'watch' }] }))).toEqual({
      kind: 'invalid',
      problem: 'case 2 has an unknown screenSize; use desktop, tablet, phone, or leave it out',
    });
  });

  it('reads an explicit nothing-to-test reason', () => {
    expect(parseQaCasesAnswer(block({ nothingToTest: ' Only a refactor. ' }))).toEqual({
      kind: 'nothing_to_test',
      reason: 'Only a refactor.',
    });
  });

  it('is null without a block, and uses the last of several', () => {
    expect(parseQaCasesAnswer('No cases needed.')).toBeNull();
    expect(
      parseQaCasesAnswer(`${block({ cases: [c] })}\n${block({ nothingToTest: 'x' })}`),
    ).toMatchObject({ kind: 'nothing_to_test' });
  });

  it.each([
    ['an empty list', { cases: [] }],
    ['an empty reason', { nothingToTest: '  ' }],
    ['both answers', { cases: [c], nothingToTest: 'x' }],
    ['a case that covers nothing named', { cases: [{ ...c, covers: '' }] }],
    ['broken JSON', '{"cases": ['],
    ['a bare list', [c]],
  ])('refuses %s', (_name, body) => {
    expect(parseQaCasesAnswer(block(body))).toMatchObject({ kind: 'invalid' });
  });

  it('passes on a feature id only when the case names one', () => {
    const answer = parseQaCasesAnswer(block({ cases: [{ ...c, featureId: ' board ' }, c] }));
    if (answer?.kind !== 'cases') throw new Error(JSON.stringify(answer));
    expect(answer.cases[0]!.featureId).toBe('board');
    expect(answer.cases[1]).not.toHaveProperty('featureId');
  });

  it('refuses a block that was cut off', () => {
    expect(parseQaCasesAnswer('<agenthub:qa-cases>{"cases":[]}')).toMatchObject({
      kind: 'invalid',
    });
  });
});
