import { describe, expect, it, vi } from 'vitest';
import {
  UNSAVED_SAVE_TIMEOUT_MS,
  createCodeModeCloseGuard,
  createUnsavedFilesQuery,
  createUnsavedQuitGuard,
  type UnsavedChoice,
} from './code-mode-unsaved-files.js';
import type { UnsavedCheck } from './update-restart.js';
import { closeUnsavedDialog } from './app-update-dialogs.js';
import { parseUnsavedQuery } from './code-mode-editor-protocol.js';

function guard(opts: {
  files: Record<string, UnsavedCheck>;
  afterSave?: Record<string, UnsavedCheck>;
  choice?: UnsavedChoice;
  unreachable?: 'continue' | 'cancel';
  /** Runs while the person answers the unsaved dialog or a Save As. */
  meanwhile?: (state: Record<string, UnsavedCheck>) => void;
}) {
  // What each editor reports now; saving changes it.
  const state: Record<string, UnsavedCheck> = { ...opts.files };
  const unsavedFiles = vi.fn(async (sessionId: string, save: boolean): Promise<UnsavedCheck> => {
    if (save) {
      opts.meanwhile?.(state);
      state[sessionId] = opts.afterSave?.[sessionId] ?? { ok: true, files: [] };
    }
    return state[sessionId];
  });
  const ask = {
    unsaved: vi.fn(async () => opts.choice ?? 'save'),
    unreachable: vi.fn(async () => opts.unreachable ?? 'cancel'),
    saveFailed: vi.fn(async () => {}),
  };
  const run = createCodeModeCloseGuard({ unsavedFiles, ask });
  return {
    confirm: (sessions: string[] | (() => string[])) =>
      run(typeof sessions === 'function' ? sessions : () => sessions),
    unsavedFiles,
    ask,
    state,
  };
}

describe('closing a Code mode window with unsaved files', () => {
  it('closes without asking when nothing is unsaved', async () => {
    const g = guard({ files: { s1: { ok: true, files: [] } } });
    expect(await g.confirm(['s1'])).toBe(true);
    expect(g.ask.unsaved).not.toHaveBeenCalled();
  });

  it('Save All saves, then closes', async () => {
    const g = guard({ files: { s1: { ok: true, files: ['a.ts'] } }, choice: 'save' });
    expect(await g.confirm(['s1'])).toBe(true);
    expect(g.unsavedFiles).toHaveBeenCalledWith('s1', true);
  });

  it("Don't Save closes without saving", async () => {
    const g = guard({ files: { s1: { ok: true, files: ['a.ts'] } }, choice: 'discard' });
    expect(await g.confirm(['s1'])).toBe(true);
    expect(g.unsavedFiles).not.toHaveBeenCalledWith('s1', true);
  });

  it('Cancel keeps the window open', async () => {
    const g = guard({ files: { s1: { ok: true, files: ['a.ts'] } }, choice: 'cancel' });
    expect(await g.confirm(['s1'])).toBe(false);
  });

  it('keeps the window open when saving left a file unsaved', async () => {
    const g = guard({
      files: { s1: { ok: true, files: ['a.ts', 'Untitled-1'] } },
      afterSave: { s1: { ok: true, files: ['Untitled-1'] } },
    });
    expect(await g.confirm(['s1'])).toBe(false);
    expect(g.ask.saveFailed).toHaveBeenCalledWith([{ sessionId: 's1', files: ['Untitled-1'] }]);
  });

  it('asks before closing an editor that did not answer', async () => {
    const quiet = { s1: { ok: false as const, error: 'The editor did not answer.' } };
    expect(await guard({ files: quiet, unreachable: 'cancel' }).confirm(['s1'])).toBe(false);
    expect(await guard({ files: quiet, unreachable: 'continue' }).confirm(['s1'])).toBe(true);
  });

  it('asks once for every window on quit', async () => {
    const g = guard({
      files: { s1: { ok: true, files: ['a.ts'] }, s2: { ok: true, files: ['b.ts'] } },
      choice: 'discard',
    });
    expect(await g.confirm(['s1', 's2'])).toBe(true);
    expect(g.ask.unsaved).toHaveBeenCalledTimes(1);
    expect(g.ask.unsaved).toHaveBeenCalledWith([
      { sessionId: 's1', files: ['a.ts'] },
      { sessionId: 's2', files: ['b.ts'] },
    ]);
  });

  it('checks every window again after a Save As wait, so edits made meanwhile are asked about', async () => {
    const g = guard({
      files: { a: { ok: true, files: ['Untitled-1'] }, b: { ok: true, files: [] } },
      // While A's Save As dialog is open, the person edits a file in window B.
      meanwhile: (state) => {
        state.b = { ok: true, files: ['b.ts'] };
      },
    });
    g.ask.unsaved.mockResolvedValueOnce('save').mockResolvedValueOnce('cancel');
    expect(await g.confirm(['a', 'b'])).toBe(false);
    expect(g.ask.unsaved).toHaveBeenLastCalledWith([{ sessionId: 'b', files: ['b.ts'] }]);
  });

  it('checks a window that opened while the person was answering', async () => {
    const sessions = ['a'];
    const g = guard({
      files: { a: { ok: true, files: ['a.ts'] }, c: { ok: true, files: ['c.ts'] } },
      meanwhile: () => {
        if (!sessions.includes('c')) sessions.push('c');
      },
    });
    g.ask.unsaved.mockResolvedValueOnce('save').mockResolvedValueOnce('cancel');
    expect(await g.confirm(() => sessions)).toBe(false);
    expect(g.ask.unsaved).toHaveBeenLastCalledWith([{ sessionId: 'c', files: ['c.ts'] }]);
  });

  it("Don't Save covers only the files shown; a new edit in that window asks again", async () => {
    const g = guard({ files: { a: { ok: true, files: ['a.ts'] } }, choice: 'discard' });
    g.ask.unsaved.mockImplementationOnce(async () => {
      g.state.a = { ok: true, files: ['a.ts', 'new.ts'] };
      return 'discard';
    });
    g.ask.unsaved.mockResolvedValueOnce('cancel');
    expect(await g.confirm(['a'])).toBe(false);
    expect(g.ask.unsaved).toHaveBeenCalledTimes(2);
    expect(g.ask.unsaved).toHaveBeenLastCalledWith([{ sessionId: 'a', files: ['new.ts'] }]);
  });

  it("offers Save All, Don't Save and Cancel, with Escape on Cancel", () => {
    const d = closeUnsavedDialog([{ sessionId: 's1', files: ['a.ts'] }], true);
    expect(d.buttons).toEqual(['Save All', "Don't Save", 'Cancel']);
    expect(d.cancelId).toBe(2);
    expect(d.detail).toContain('Agent Hub quits');
  });
});

describe('quitting with Code mode editors open', () => {
  const flush = () => new Promise((r) => setTimeout(r, 0));

  it('lets the quit through at once when no editor is up', () => {
    const quit = vi.fn();
    const hold = createUnsavedQuitGuard({ needed: () => false, confirm: vi.fn(), quit });
    const event = { preventDefault: vi.fn() };
    expect(hold(event)).toBe(true);
    expect(event.preventDefault).not.toHaveBeenCalled();
  });

  it('holds the quit, asks, and quits once confirmed', async () => {
    const quit = vi.fn();
    const confirm = vi.fn(async () => true);
    const hold = createUnsavedQuitGuard({ needed: () => true, confirm, quit });
    const event = { preventDefault: vi.fn() };
    expect(hold(event)).toBe(false);
    expect(event.preventDefault).toHaveBeenCalled();
    // A second Cmd+Q while the dialog is open does not ask twice.
    expect(hold({ preventDefault: vi.fn() })).toBe(false);
    await flush();
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(quit).toHaveBeenCalledTimes(1);
    expect(hold({ preventDefault: vi.fn() })).toBe(true);
  });

  it('Cancel keeps the app open and asks again on the next quit', async () => {
    const quit = vi.fn();
    const confirm = vi.fn(async () => false);
    const hold = createUnsavedQuitGuard({ needed: () => true, confirm, quit });
    hold({ preventDefault: vi.fn() });
    await flush();
    expect(quit).not.toHaveBeenCalled();
    expect(hold({ preventDefault: vi.fn() })).toBe(false);
    await flush();
    expect(confirm).toHaveBeenCalledTimes(2);
  });
});

describe('saving new files when a window closes', () => {
  it('asks the editor to save untitled files too, and waits for the Save As dialogs', async () => {
    vi.useFakeTimers();
    try {
      const pushed: unknown[] = [];
      const q = createUnsavedFilesQuery({
        connected: () => true,
        push: async (_s, body) => {
          pushed.push(body);
          return { ok: true };
        },
        newId: () => 'q1',
      });
      const pending = q.query('s1', true, { untitled: true });
      await Promise.resolve();
      expect(pushed).toEqual([
        { type: 'unsavedQuery', query: { queryId: 'q1', save: true, untitled: true } },
      ]);
      // Past the plain save timeout the person may still be choosing a place.
      await vi.advanceTimersByTimeAsync(UNSAVED_SAVE_TIMEOUT_MS + 1_000);
      expect(q.answer('s1', { queryId: 'q1', files: [] })).toBe(true);
      expect(await pending).toEqual({ ok: true, files: [] });
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps untitled files out of a plain save (the update restart)', () => {
    expect(parseUnsavedQuery({ queryId: 'q1', save: true })).toEqual({ queryId: 'q1', save: true });
    expect(parseUnsavedQuery({ queryId: 'q1', save: false, untitled: true })).toEqual({
      queryId: 'q1',
      save: false,
    });
    expect(parseUnsavedQuery({ queryId: 'q1', save: true, untitled: true })).toEqual({
      queryId: 'q1',
      save: true,
      untitled: true,
    });
  });
});

it('checks a session that becomes ready during the final clean query before quitting', async () => {
  const sessions = ['first'];
  const ask = {
    unsaved: vi.fn(async () => 'cancel' as const),
    unreachable: vi.fn(async () => 'cancel' as const),
    saveFailed: vi.fn(async () => {}),
  };
  const confirm = createCodeModeCloseGuard({
    unsavedFiles: vi.fn(async (id) => {
      if (id === 'first' && sessions.length === 1) sessions.push('newly-ready');
      return { ok: true as const, files: id === 'newly-ready' ? ['unsaved.ts'] : [] };
    }),
    ask,
  });
  expect(await confirm(() => [...sessions])).toBe(false);
  expect(ask.unsaved).toHaveBeenCalledWith([{ sessionId: 'newly-ready', files: ['unsaved.ts'] }]);
});
