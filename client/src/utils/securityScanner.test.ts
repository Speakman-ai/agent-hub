import { describe, it, expect } from 'vitest';
import { triageVerdict, scanNowControl } from './securityScanner';

describe('client securityScanner', () => {
  it('adds the web tint to a triage verdict', () => {
    expect(triageVerdict({ verdict: 'likely_real' })).toMatchObject({
      label: 'Likely real',
      tone: 'danger',
      className: expect.stringContaining('text-red-300'),
    });
    expect(triageVerdict({ verdict: 'odd' })?.className).toContain('text-gray-300');
    expect(triageVerdict(null)).toBeNull();
  });
  it('re-exports the shared rules', () => {
    expect(scanNowControl('code', null).label).toBe('Scan Code');
  });
});
