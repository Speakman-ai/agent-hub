import { describe, expect, it, vi } from 'vitest';
import { createFindingCheckSuggestionStore } from './findingCheckSuggestionStore';
import type { FindingCheckSuggestion } from './correctionCheck';

const sug = (key: string, latestRoundInRun: number): FindingCheckSuggestion => ({
  findingKey: key,
  filePath: 'a.ts',
  category: 'correctness',
  sessionCount: 3,
  lastRaisedAt: 1,
  sourceFindingId: `f-${key}`,
  sourceBody: 'x',
  examples: [],
  latestRoundInRun,
});

const flush = () => new Promise((r) => setTimeout(r, 0));

function setup(responses: FindingCheckSuggestion[][]) {
  let i = 0;
  const api = {
    getRunCheckSuggestions: vi.fn(async () => ({
      projectId: 'p',
      suggestions: responses[Math.min(i++, responses.length - 1)]!,
    })),
    dismissCheckSuggestion: vi.fn(async () => ({})),
    undoDismissCheckSuggestion: vi.fn(async () => ({})),
  };
  return { api, store: createFindingCheckSuggestionStore(api) };
}

describe('finding check suggestion store', () => {
  it('shares one request between blocks mounted together', async () => {
    const { api, store } = setup([[sug('k', 2)]]);
    store.subscribe('run', 1, () => {});
    store.subscribe('run', 2, () => {});
    await flush();
    expect(api.getRunCheckSuggestions).toHaveBeenCalledTimes(1);
    expect(store.getSnapshot('run').suggestions[0]!.latestRoundInRun).toBe(2);
  });

  it('refetches when a newer round mounts, updating existing subscribers', async () => {
    const { api, store } = setup([[sug('k', 1)], [sug('k', 2)]]);
    const older = vi.fn();
    store.subscribe('run', 1, older);
    await flush();
    expect(store.getSnapshot('run').suggestions[0]!.latestRoundInRun).toBe(1);

    store.subscribe('run', 2, () => {});
    await flush();
    expect(api.getRunCheckSuggestions).toHaveBeenCalledTimes(2);
    expect(store.getSnapshot('run').suggestions[0]!.latestRoundInRun).toBe(2);
    expect(older).toHaveBeenCalledTimes(2);

    // Re-rendering an older round does not refetch.
    store.subscribe('run', 1, () => {});
    await flush();
    expect(api.getRunCheckSuggestions).toHaveBeenCalledTimes(2);
  });

  it('drops a pattern after refreshAll once a check exists', async () => {
    const { store } = setup([[sug('k', 1)], []]);
    store.subscribe('run', 1, () => {});
    await flush();
    store.refreshAll();
    await flush();
    expect(store.getSnapshot('run').suggestions).toEqual([]);
  });

  it('shares dismissals across runs of the project and keeps them undoable', async () => {
    const { api, store } = setup([[sug('k', 1)], [sug('k', 1)], []]);
    const a = vi.fn();
    const b = vi.fn();
    store.subscribe('run-a', 1, a);
    store.subscribe('run-b', 1, b);
    await flush();
    await store.setDismissed('p', 'k', true);
    expect(api.dismissCheckSuggestion).toHaveBeenCalledWith('p', 'k');
    expect(store.getSnapshot('run-a').dismissed.has('k')).toBe(true);
    expect(store.getSnapshot('run-b').dismissed.has('k')).toBe(true);

    // The server now omits it, but the Undo row stays.
    store.refreshAll();
    await flush();
    expect(store.getSnapshot('run-a').suggestions.map((s) => s.findingKey)).toContain('k');

    // Undo while the server still lists it brings it back.
    await store.setDismissed('p', 'k', false);
    expect(store.getSnapshot('run-a').dismissed.has('k')).toBe(false);
  });

  it('does not restore a dismissed card on undo once a check exists for it', async () => {
    // Initial load lists it; after the check starts the server never does again.
    const { store } = setup([[sug('k', 1)], []]);
    store.subscribe('run', 1, () => {});
    await flush();
    await store.setDismissed('p', 'k', true);
    store.refreshAll(); // a correction check started
    await flush();
    expect(store.getSnapshot('run').suggestions.map((s) => s.findingKey)).toEqual(['k']);

    await store.setDismissed('p', 'k', false);
    expect(store.getSnapshot('run').suggestions).toEqual([]);
    await flush();
    expect(store.getSnapshot('run').suggestions).toEqual([]);
  });

  it('restores the card on undo when the server still lists it', async () => {
    const { store } = setup([[sug('k', 1)], [], [sug('k', 1)]]);
    store.subscribe('run', 1, () => {});
    await flush();
    await store.setDismissed('p', 'k', true);
    store.refreshAll();
    await flush();
    await store.setDismissed('p', 'k', false);
    await flush();
    expect(store.getSnapshot('run').suggestions.map((s) => s.findingKey)).toEqual(['k']);
    expect(store.getSnapshot('run').dismissed.has('k')).toBe(false);
  });
});
