import { describe, expect, it } from 'vitest';
import { epicStartedByLabel } from './epicStartedBy';

const agent = { id: 'a', name: 'Dev' };
const person = { id: 'u', name: 'ana' };

describe('epicStartedByLabel', () => {
  it.each([
    [{ agent: null, person }, 'Started by ana'],
    [{ agent, person: null }, 'Started by Dev (agent)'],
    [{ agent, person }, 'Started by Dev (agent), approved by ana'],
    [{ agent: { id: null, name: null }, person: null }, 'Started by an agent'],
    [{ agent: null, person: { id: 'gone', name: null } }, 'Started by a person'],
  ])('%j reads %s', (started_by, label) => {
    expect(epicStartedByLabel({ started_by })).toBe(label);
  });

  it('is null when nothing is recorded, as on a project without the option', () => {
    expect(epicStartedByLabel({})).toBeNull();
    expect(epicStartedByLabel({ started_by: { agent: null, person: null } })).toBeNull();
  });
});
