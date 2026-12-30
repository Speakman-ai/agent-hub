import { describe, expect, it } from 'vitest';
import type { AcceptanceCase } from './acceptanceCases.js';
import {
  acceptanceCaseBadge,
  acceptanceCasesPath,
  sessionHasCaseApproval,
  withMovedCase,
  withSavedCase,
  withoutCase,
} from './acceptanceCaseReview.js';

const item = (id: string): AcceptanceCase => ({
  id,
  title: `Title ${id}`,
  steps: 'Do it',
  expected: 'It works',
  screenSize: 'phone',
  featureId: null,
  covers: 'A criterion',
});
const list = [item('a'), item('b')];
const fields = { ...item('x'), title: ' New ', featureId: '  ' };

describe('list edits', () => {
  it('replaces the edited case in place, and leaves `covers` to the server', () => {
    const next = withSavedCase(list, 'a', fields);
    expect(next.map((c) => c.id)).toEqual(['a', 'b']);
    expect(next[0]).toEqual({
      id: 'a',
      title: 'New',
      steps: 'Do it',
      expected: 'It works',
      screenSize: 'phone',
      featureId: null,
    });
    expect(next[1]).not.toHaveProperty('covers');
  });

  it('adds a new case, or one that was removed meanwhile, at the end without an id', () => {
    for (const id of [null, 'gone']) {
      const next = withSavedCase(list, id, fields);
      expect(next.map((c) => c.id)).toEqual(['a', 'b', undefined]);
    }
  });

  it('removes and moves cases, and stops at the ends', () => {
    expect(withoutCase(list, 'a').map((c) => c.id)).toEqual(['b']);
    expect(withMovedCase(list, 'b', -1).map((c) => c.id)).toEqual(['b', 'a']);
    expect(withMovedCase(list, 'b', 1).map((c) => c.id)).toEqual(['a', 'b']);
  });
});

it('builds the path of a card and of a session', () => {
  expect(acceptanceCasesPath({ projectId: 'p', cardId: 'c' })).toBe(
    '/projects/p/board/cards/c/acceptance-cases',
  );
  expect(acceptanceCasesPath({ sessionId: 's' })).toBe('/sessions/s/acceptance-cases');
});

it('has a badge for draft, approved and stale only', () => {
  expect(['draft', 'approved', 'stale'].map((s) => acceptanceCaseBadge(s)?.tone)).toEqual([
    'draft',
    'approved',
    'stale',
  ]);
  for (const s of ['none', 'drafting', 'not_needed', undefined]) {
    expect(acceptanceCaseBadge(s)).toBeNull();
  }
});

it('offers case approval only in sessions that write code', () => {
  expect(sessionHasCaseApproval({ session_mode: null })).toBe(true);
  expect(sessionHasCaseApproval({ session_mode: 'no-guardrails' })).toBe(true);
  expect(sessionHasCaseApproval({ session_mode: 'consult' })).toBe(false);
  expect(sessionHasCaseApproval({ session_mode: 'chat', ask_mode: 1 })).toBe(false);
  expect(sessionHasCaseApproval(null)).toBe(false);
});
