import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import ReflectorEvidence from './ReflectorEvidence';

const evidence = {
  triggerKind: 'repeated_review_finding',
  triggerRef: 'run-1',
  summary: 'Off by one in pager.ts',
  fixRoundCount: 2,
  injectedLessonIds: ['lesson-1a2b3c4d'],
  traceExcerpt: '<b>loop ran one extra time</b>',
  traceExcerptFound: false,
  enforceable: true,
  checkSuggestion: 'A unit test for the last page.',
  reflectorRunId: 'r1',
};

describe('ReflectorEvidence', () => {
  it('shows the trigger, the trace excerpt as plain text, and the check hint', () => {
    render(<ReflectorEvidence id="i1" evidence={evidence} />);
    const box = screen.getByTestId('reflector-evidence-i1');
    expect(box.textContent).toContain('A review finding came back in a later round');
    expect(box.textContent).toContain('2 fix rounds');
    expect(box.textContent).toContain('lesson-1a2b3c4d');
    expect(box.textContent).toContain('not found in the trace');
    // Untrusted text renders literally, never as markup.
    expect(box.textContent).toContain('<b>loop ran one extra time</b>');
    expect(box.querySelector('b')).toBeNull();
    expect(screen.getByTestId('reflector-enforceable-i1').textContent).toContain(
      'A unit test for the last page.',
    );
  });

  it('omits the check hint when the failure is not enforceable', () => {
    render(<ReflectorEvidence id="i2" evidence={{ ...evidence, enforceable: false }} />);
    expect(screen.queryByTestId('reflector-enforceable-i2')).toBeNull();
  });
});
