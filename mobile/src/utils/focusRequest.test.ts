import { describe, expect, it } from 'vitest';
import { focusStep, type ChangesListState, type FocusRequest } from './focusRequest';

const list = (over: Partial<ChangesListState> = {}): ChangesListState => ({
  sessionId: 's1',
  listSessionId: 's1',
  paths: ['a.ts'],
  busy: false,
  loadCount: 1,
  error: null,
  ...over,
});
const req = (over: Partial<FocusRequest> = {}): FocusRequest => ({
  sessionId: 's1',
  path: 'a.ts',
  reloadedFrom: null,
  ...over,
});

describe('focusStep', () => {
  it('focuses a file the current list has', () => {
    expect(focusStep(req(), list())).toEqual({ action: 'focus', index: 0 });
  });

  it('reloads for a file the drawer saw after this list loaded, then focuses it', () => {
    const r = req({ path: 'new.ts' });
    expect(focusStep(r, list())).toEqual({ action: 'reload' });
    const asked = { ...r, reloadedFrom: 1 };
    // The reload has not started or not finished yet: keep the request.
    expect(focusStep(asked, list())).toEqual({ action: 'wait' });
    expect(focusStep(asked, list({ busy: true }))).toEqual({ action: 'wait' });
    expect(focusStep(asked, list({ loadCount: 2, paths: ['a.ts', 'new.ts'] }))).toEqual({
      action: 'focus',
      index: 1,
    });
  });

  it('drops a file a newer list still lacks, or when the reload failed', () => {
    const asked = req({ path: 'gone.ts', reloadedFrom: 1 });
    expect(focusStep(asked, list({ loadCount: 2 }))).toEqual({ action: 'drop' });
    expect(focusStep(asked, list({ error: 'offline' }))).toEqual({ action: 'drop' });
  });

  it("never answers from another session's list", () => {
    expect(focusStep(req({ sessionId: 's2' }), list({ sessionId: 's2' }))).toEqual({
      action: 'wait',
    });
    expect(focusStep(req(), list({ sessionId: 's2', listSessionId: 's2' }))).toEqual({
      action: 'drop',
    });
  });
});
