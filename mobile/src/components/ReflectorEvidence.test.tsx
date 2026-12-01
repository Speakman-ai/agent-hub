import type { ReactTestRenderer } from 'react-test-renderer';
import { describe, expect, it, vi } from 'vitest';

process.env.NODE_ENV = 'development';
const React = (await import('react')).default;
const { default: TestRenderer, act } = await import('react-test-renderer');

vi.mock('react-native', () => ({
  View: 'View',
  Text: 'Text',
  StyleSheet: { create: (styles: unknown) => styles },
}));

const { default: ReflectorEvidence } = await import('./ReflectorEvidence');

const evidence = {
  triggerKind: 'fix_no_progress',
  summary: 'Fix rounds made no progress.',
  fixRoundCount: 1,
  injectedLessonIds: [],
  traceExcerpt: 'tests still failing',
  traceExcerptFound: true,
  enforceable: true,
  checkSuggestion: 'A failing test first.',
};

function text(r: ReactTestRenderer): string {
  return r.root
    .findAll((n) => (n.type as unknown) === 'Text')
    .map((n) => [n.props.children].flat().join(''))
    .join('\n');
}

describe('ReflectorEvidence (mobile)', () => {
  it('shows the trigger, excerpt and check hint', async () => {
    let r!: ReactTestRenderer;
    await act(async () => {
      r = TestRenderer.create(<ReflectorEvidence id="i1" evidence={evidence} />);
    });
    const all = text(r);
    expect(all).toContain('Finalize fix rounds made no progress · 1 fix round');
    expect(all).toContain('tests still failing');
    expect(all).toContain('Suggested check: A failing test first.');
  });

  it('omits the check hint when not enforceable', async () => {
    let r!: ReactTestRenderer;
    await act(async () => {
      r = TestRenderer.create(
        <ReflectorEvidence id="i2" evidence={{ ...evidence, enforceable: false }} />,
      );
    });
    expect(r.root.findAll((n) => n.props.testID === 'reflector-enforceable-i2')).toHaveLength(0);
  });
});
