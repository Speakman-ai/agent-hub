import { expect, it } from 'vitest';
import { deployHealthLines, type DeploymentHealthWire } from './deployHealth.js';

it('says how long an app a person started had been up, and otherwise the watch window', () => {
  const health = { state: 'verified', expectedStatus: 200, windowSeconds: 300 };
  const lines = (over: Partial<DeploymentHealthWire>) =>
    deployHealthLines({ health: { ...health, ...over } as DeploymentHealthWire });
  expect(lines({ observedSeconds: 7200 })).toEqual(['Answered 200 for 120 minutes.']);
  expect(lines({ observedSeconds: null })).toEqual(['Answered 200 for 5 minutes.']);
  expect(lines({})).toEqual(['Answered 200 for 5 minutes.']);
});
