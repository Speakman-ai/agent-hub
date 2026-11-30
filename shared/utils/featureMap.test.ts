import { describe, expect, it } from 'vitest';
import { featureToQaCase, type FeatureEntry } from './featureMap';

const base: FeatureEntry = {
  id: 'kanban-board',
  name: 'Kanban board',
  aliases: [],
  description: null,
  route: '/projects/agent-hub/board',
  steps: ['Click New card', ' Type a title and press Enter '],
  proof: ['The card appears in To Do', ''],
  paths: [],
};

describe('featureToQaCase', () => {
  it('numbers the route and steps and bullets the proof', () => {
    expect(featureToQaCase(base)).toEqual({
      title: 'Kanban board',
      steps:
        '1. Open /projects/agent-hub/board\n2. Click New card\n3. Type a title and press Enter',
      expected: '- The card appears in To Do',
    });
  });

  it('skips the open step when the feature has no route', () => {
    expect(featureToQaCase({ ...base, route: null }).steps).toBe(
      '1. Click New card\n2. Type a title and press Enter',
    );
  });
});
