import { describe, expect, it } from 'vitest';
import { buildQaRunSeed } from './qa-run-kickoff.js';

describe('buildQaRunSeed', () => {
  const project = { id: 'proj', name: 'Proj' };
  const plan = { id: 'plan-1', title: 'Checkout', goal: 'Buy a thing' };
  const cases = [
    { id: 'c-1', title: 'Login', steps: '1. Open /login', expected: 'Dashboard' },
    { id: 'c-2', title: 'Pay', steps: '', expected: '' },
  ];

  it('carries ids, the commit, every case, and only the preview tool', () => {
    const seed = buildQaRunSeed({
      project,
      plan,
      run: { id: 'run-1', iteration: 3 },
      cases,
      headSha: 'abc123',
    });
    expect(seed).toContain('[QA run #3] Checkout');
    expect(seed).toContain('`run-1`');
    expect(seed).toContain('`plan-1`');
    expect(seed).toContain('`abc123`');
    expect(seed).toContain('the 2 case(s) below');
    expect(seed).toContain('`c-1`');
    expect(seed).toContain('1. Open /login');
    expect(seed).toContain('#### 2. Pay');
    expect(seed).toContain('the `preview` ReAct tool');
    expect(seed).not.toContain('`browser`');
    expect(seed).toContain('qa.sh result post plan-1 run-1');
  });

  it('names the screens and their order only when a case has one', () => {
    const args = {
      project,
      plan,
      run: { id: 'run-1', iteration: 1 },
      headSha: 'abc',
    };
    const plain = buildQaRunSeed({
      ...args,
      cases: cases.map((c) => ({ ...c, screen_size: 'desktop' })),
    });
    expect(plain).toBe(buildQaRunSeed({ ...args, cases }));
    expect(plain).not.toMatch(/Screen sizes|\*\*Screen:/);
    const sized = [cases[0]!, { ...cases[1]!, screen_size: 'tablet' }];
    const seed = buildQaRunSeed({ ...args, cases: sized });
    expect(seed.match(/\*\*Screen:\*\* .*/g)).toEqual(['**Screen:** Tablet, portrait (744x1133)']);
    expect(seed).toContain('`wrong_screen_size`');
  });
});
