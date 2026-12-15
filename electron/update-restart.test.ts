import {
  createUpdateQuitGuard,
  createUpdateRestart,
  summarizeNames,
  type RunningTurn,
  type UnsavedCheck,
  type UpdateRestartDeps,
} from './update-restart.js';
import { createUnsavedFilesQuery } from './code-mode-unsaved-files.js';
import {
  installFailedDialog,
  manualCheckDialog,
  quitWithTurnsDialog,
  readyDialog,
  runningTurnsDialog,
  saveFailedDialog,
  unreachableEditorsDialog,
  unsavedDialog,
} from './app-update-dialogs.js';
import { helpMenuTemplate } from './app-menu.js';
import {
  parseEditorBridgeEvent,
  parseEditorBridgeRequest,
  parseUnsavedAnswer,
  UNSAVED_FILES_MAX,
} from './code-mode-editor-protocol.js';

function harness(opts: {
  prepareLayouts?: () => Promise<void>;
  sessions?: string[];
  unsaved?: Record<string, string[] | 'unreachable'>;
  afterSave?: Record<string, string[]>;
  turns?: RunningTurn[][];
  answers?: Partial<{
    unsaved: 'save' | 'cancel';
    unreachable: 'restart' | 'cancel';
    turns: 'wait' | 'now' | 'cancel';
  }>;
}) {
  const turnSeq = opts.turns ?? [[]];
  let turnCall = 0;
  const timers: { fn: () => void; cleared: boolean }[] = [];
  const asked: string[] = [];
  const install = vi.fn(async () => {});
  const waiting: boolean[] = [];
  // Like a real editor: once saved, a session reports what is left after saving.
  const saved = new Set<string>();
  const unsavedFiles = vi.fn(async (sessionId: string, save: boolean): Promise<UnsavedCheck> => {
    if (save) saved.add(sessionId);
    const v = (save || saved.has(sessionId) ? opts.afterSave : opts.unsaved)?.[sessionId] ?? [];
    return v === 'unreachable' ? { ok: false, error: 'no answer' } : { ok: true, files: v };
  });
  const deps: UpdateRestartDeps = {
    editorSessions: () => opts.sessions ?? [],
    unsavedFiles,
    runningTurns: async () => turnSeq[Math.min(turnCall++, turnSeq.length - 1)],
    ask: {
      unsaved: async () => {
        asked.push('unsaved');
        return opts.answers?.unsaved ?? 'save';
      },
      unreachable: async () => {
        asked.push('unreachable');
        return opts.answers?.unreachable ?? 'cancel';
      },
      saveFailed: async () => {
        asked.push('saveFailed');
      },
      turns: async () => {
        asked.push('turns');
        return opts.answers?.turns ?? 'wait';
      },
    },
    install,
    prepareLayouts: opts.prepareLayouts,
    onWaiting: (w) => waiting.push(w),
    log: () => {},
    setTimer: (fn) => {
      const t = { fn, cleared: false };
      timers.push(t);
      return t;
    },
    clearTimer: (h) => {
      (h as { cleared: boolean }).cleared = true;
    },
  };
  return {
    restart: createUpdateRestart(deps),
    install,
    asked,
    waiting,
    unsavedFiles,
    timers,
    tick: async () => {
      const t = timers.filter((x) => !x.cleared).at(-1);
      if (!t) return;
      t.cleared = true;
      t.fn();
      await new Promise((r) => setTimeout(r, 0));
    },
  };
}

describe('restart to install', () => {
  it('installs straight away when nothing is unsaved and no turn runs', async () => {
    const h = harness({ sessions: ['s1'] });
    expect(await h.restart.restart()).toBe('installing');
    expect(h.asked).toEqual([]);
    expect(h.install).toHaveBeenCalledTimes(1);
  });

  it('asks to save unsaved editor files, saves them, then installs', async () => {
    const h = harness({
      sessions: ['s1', 's2'],
      unsaved: { s1: ['src/a.ts'], s2: [] },
      afterSave: { s1: [] },
    });
    expect(await h.restart.restart()).toBe('installing');
    expect(h.asked).toEqual(['unsaved']);
    expect(h.unsavedFiles).toHaveBeenCalledWith('s1', true);
    expect(h.unsavedFiles).not.toHaveBeenCalledWith('s2', true);
    expect(h.install).toHaveBeenCalled();
  });

  it('Cancel on unsaved files keeps the app running', async () => {
    const h = harness({
      sessions: ['s1'],
      unsaved: { s1: ['a.ts'] },
      answers: { unsaved: 'cancel' },
    });
    expect(await h.restart.restart()).toBe('cancelled');
    expect(h.install).not.toHaveBeenCalled();
  });

  it('stops when saving leaves files unsaved', async () => {
    const h = harness({
      sessions: ['s1'],
      unsaved: { s1: ['a.ts', 'Untitled-1'] },
      afterSave: { s1: ['Untitled-1'] },
    });
    expect(await h.restart.restart()).toBe('cancelled');
    expect(h.asked).toEqual(['unsaved', 'saveFailed']);
    expect(h.install).not.toHaveBeenCalled();
  });

  it('asks before restarting over an editor that did not answer', async () => {
    const h = harness({ sessions: ['s1'], unsaved: { s1: 'unreachable' } });
    expect(await h.restart.restart()).toBe('cancelled');
    expect(h.asked).toEqual(['unreachable']);
    const ok = harness({
      sessions: ['s1'],
      unsaved: { s1: 'unreachable' },
      answers: { unreachable: 'restart' },
    });
    expect(await ok.restart.restart()).toBe('installing');
  });

  it('with a turn running, waits until it finishes, then installs', async () => {
    const turn = { sessionId: 's9', name: 'Epic worker' };
    const h = harness({ turns: [[turn], [turn], []], answers: { turns: 'wait' } });
    expect(await h.restart.restart()).toBe('waiting');
    expect(h.waiting).toEqual([true]);
    expect(h.install).not.toHaveBeenCalled();
    // Still running at the first poll.
    await h.tick();
    expect(h.install).not.toHaveBeenCalled();
    // Finished at the second.
    await h.tick();
    await vi.waitFor(() => expect(h.install).toHaveBeenCalledTimes(1));
    expect(h.waiting).toEqual([true, false]);
    // A second Restart while waiting does not ask again.
  });

  it('checks the editors again once the turns finish', async () => {
    const turn = { sessionId: 's9', name: null };
    const h = harness({
      sessions: ['s1'],
      turns: [[turn], []],
      unsaved: { s1: [] },
      answers: { turns: 'wait' },
    });
    await h.restart.restart();
    const before = h.unsavedFiles.mock.calls.length;
    await h.tick();
    await vi.waitFor(() => expect(h.install).toHaveBeenCalled());
    expect(h.unsavedFiles.mock.calls.length).toBeGreaterThan(before);
  });

  it('Restart now stops the turns and installs; Cancel does neither', async () => {
    const turn = { sessionId: 's9', name: 'Review' };
    const now = harness({ turns: [[turn]], answers: { turns: 'now' } });
    expect(await now.restart.restart()).toBe('installing');
    expect(now.install).toHaveBeenCalled();
    const cancel = harness({ turns: [[turn]], answers: { turns: 'cancel' } });
    expect(await cancel.restart.restart()).toBe('cancelled');
    expect(cancel.install).not.toHaveBeenCalled();
  });

  it('cancelling the wait keeps the update ready and never installs', async () => {
    const turn = { sessionId: 's9', name: null };
    const h = harness({ turns: [[turn], []], answers: { turns: 'wait' } });
    await h.restart.restart();
    expect(h.restart.waiting()).toBe(true);
    h.restart.cancelWait();
    expect(h.restart.waiting()).toBe(false);
    expect(h.timers.every((t) => t.cleared)).toBe(true);
    expect(h.install).not.toHaveBeenCalled();
  });

  it('a second restart while waiting does not ask again', async () => {
    const turn = { sessionId: 's9', name: null };
    const h = harness({ turns: [[turn]], answers: { turns: 'wait' } });
    await h.restart.restart();
    expect(await h.restart.restart()).toBe('waiting');
    expect(h.asked).toEqual(['turns']);
  });
});

describe('restart when turns cannot be listed', () => {
  function failing(results: (RunningTurn[] | 'fail')[], answer: 'wait' | 'now' | 'cancel') {
    let call = 0;
    const timers: { fn: () => void; cleared: boolean }[] = [];
    const asked: (RunningTurn[] | null)[] = [];
    const install = vi.fn(async () => {});
    const r = createUpdateRestart({
      editorSessions: () => [],
      unsavedFiles: async () => ({ ok: true, files: [] }),
      runningTurns: async () => {
        const v = results[Math.min(call++, results.length - 1)];
        if (v === 'fail') throw new Error('timeout');
        return v;
      },
      ask: {
        unsaved: async () => 'save',
        unreachable: async () => 'cancel',
        saveFailed: async () => {},
        turns: async (t) => {
          asked.push(t);
          return answer;
        },
      },
      install,
      log: () => {},
      setTimer: (fn) => {
        const t = { fn, cleared: false };
        timers.push(t);
        return t;
      },
      clearTimer: (h) => {
        (h as { cleared: boolean }).cleared = true;
      },
    });
    const tick = async () => {
      const t = timers.filter((x) => !x.cleared).at(-1);
      if (!t) return;
      t.cleared = true;
      t.fn();
      await new Promise((res) => setTimeout(res, 0));
    };
    return { r, install, asked, tick };
  }

  it('asks instead of treating a failed lookup as no turns', async () => {
    const h = failing(['fail'], 'cancel');
    expect(await h.r.restart()).toBe('cancelled');
    expect(h.asked).toEqual([null]);
    expect(h.install).not.toHaveBeenCalled();
  });

  it('keeps waiting while the lookup fails, and installs once it confirms none', async () => {
    const turn = { sessionId: 's', name: null };
    const h = failing([[turn], 'fail', 'fail', []], 'wait');
    expect(await h.r.restart()).toBe('waiting');
    await h.tick();
    await h.tick();
    expect(h.install).not.toHaveBeenCalled();
    expect(h.r.waiting()).toBe(true);
    await h.tick();
    await vi.waitFor(() => expect(h.install).toHaveBeenCalledTimes(1));
  });

  it('a cancel during an in-flight poll stops it from installing or polling again', async () => {
    const turn = { sessionId: 's', name: null };
    let resolveLookup: (v: RunningTurn[]) => void = () => {};
    let call = 0;
    const timers: { fn: () => void; cleared: boolean }[] = [];
    const install = vi.fn(async () => {});
    const r = createUpdateRestart({
      editorSessions: () => [],
      unsavedFiles: async () => ({ ok: true, files: [] }),
      runningTurns: () =>
        call++ === 0
          ? Promise.resolve([turn])
          : new Promise<RunningTurn[]>((res) => {
              resolveLookup = res;
            }),
      ask: {
        unsaved: async () => 'save',
        unreachable: async () => 'cancel',
        saveFailed: async () => {},
        turns: async () => 'wait',
      },
      install,
      log: () => {},
      setTimer: (fn) => {
        const t = { fn, cleared: false };
        timers.push(t);
        return t;
      },
      clearTimer: (h) => {
        (h as { cleared: boolean }).cleared = true;
      },
    });
    await r.restart();
    timers[0].cleared = true;
    timers[0].fn();
    // The lookup is in flight; the person clicks Don't restart.
    expect(r.waiting()).toBe(true);
    r.cancelWait();
    expect(r.waiting()).toBe(false);
    resolveLookup([]);
    await new Promise((res) => setTimeout(res, 0));
    expect(install).not.toHaveBeenCalled();
    expect(timers.filter((t) => !t.cleared)).toHaveLength(0);
  });
});

describe('turns that start while a prompt is open', () => {
  function timers() {
    const list: { fn: () => void; cleared: boolean }[] = [];
    return {
      list,
      setTimer: (fn: () => void) => {
        const t = { fn, cleared: false };
        list.push(t);
        return t;
      },
      clearTimer: (h: unknown) => {
        (h as { cleared: boolean }).cleared = true;
      },
      tick: async () => {
        const t = list.filter((x) => !x.cleared).at(-1);
        if (!t) return;
        t.cleared = true;
        t.fn();
        await new Promise((res) => setTimeout(res, 0));
      },
    };
  }

  it('resumes waiting when a turn starts during the save prompt after the wait', async () => {
    const first = { sessionId: 'a', name: null };
    const second = { sessionId: 'b', name: null };
    let current: RunningTurn[] = [first];
    let dirty = false;
    let answerSave: (v: 'save') => void = () => {};
    const t = timers();
    const install = vi.fn(async () => {});
    const r = createUpdateRestart({
      editorSessions: () => ['s1'],
      unsavedFiles: async (_s, save) => ({ ok: true, files: dirty && !save ? ['a.ts'] : [] }),
      runningTurns: async () => current,
      ask: {
        unsaved: () =>
          new Promise((res) => {
            answerSave = res;
          }),
        unreachable: async () => 'cancel',
        saveFailed: async () => {},
        turns: async () => 'wait',
      },
      install,
      log: () => {},
      setTimer: t.setTimer,
      clearTimer: t.clearTimer,
    });
    expect(await r.restart()).toBe('waiting');
    // The first turn ends; the editor now has an unsaved file, so the save prompt opens.
    current = [];
    dirty = true;
    await t.tick();
    // While the prompt is open a new turn starts; then the person saves.
    current = [second];
    dirty = false;
    answerSave('save');
    await new Promise((res) => setTimeout(res, 0));
    expect(install).not.toHaveBeenCalled();
    expect(r.waiting()).toBe(true);
    // Once that turn ends too, it installs.
    current = [];
    await t.tick();
    await vi.waitFor(() => expect(install).toHaveBeenCalledTimes(1));
  });

  it('checks the editors again when one gets edits while the turns dialog is open', async () => {
    const turn = { sessionId: 'a', name: null };
    let dirty = false;
    const asked: string[] = [];
    const install = vi.fn(async () => {});
    const r = createUpdateRestart({
      editorSessions: () => ['s1', 's2'],
      unsavedFiles: async (sessionId, save) => {
        if (save) dirty = false;
        return { ok: true, files: dirty && sessionId === 's2' ? ['b.ts'] : [] };
      },
      runningTurns: async () => [turn],
      ask: {
        unsaved: async () => {
          asked.push('unsaved');
          return 'save';
        },
        unreachable: async () => 'cancel',
        saveFailed: async () => {},
        turns: async () => {
          asked.push('turns');
          // Another Code mode window gets an unsaved edit meanwhile.
          dirty = true;
          return 'now';
        },
      },
      install,
      log: () => {},
    });
    expect(await r.restart()).toBe('installing');
    expect(asked).toEqual(['turns', 'unsaved']);
    expect(dirty).toBe(false);
    expect(install).toHaveBeenCalledTimes(1);
  });

  it('Cancel on the save prompt after the turns dialog does not install', async () => {
    let dirty = false;
    const install = vi.fn(async () => {});
    const r = createUpdateRestart({
      editorSessions: () => ['s1'],
      unsavedFiles: async () => ({ ok: true, files: dirty ? ['a.ts'] : [] }),
      runningTurns: async () => [{ sessionId: 'a', name: null }],
      ask: {
        unsaved: async () => 'cancel',
        unreachable: async () => 'cancel',
        saveFailed: async () => {},
        turns: async () => {
          dirty = true;
          return 'now';
        },
      },
      install,
      log: () => {},
    });
    expect(await r.restart()).toBe('cancelled');
    expect(install).not.toHaveBeenCalled();
  });

  it('asks again when a turn starts after Restart now was chosen', async () => {
    const first = { sessionId: 'a', name: null };
    const second = { sessionId: 'b', name: null };
    let current: RunningTurn[] = [first];
    const asked: (RunningTurn[] | null)[] = [];
    const install = vi.fn(async () => {});
    const r = createUpdateRestart({
      editorSessions: () => [],
      unsavedFiles: async () => ({ ok: true, files: [] }),
      runningTurns: async () => current,
      ask: {
        unsaved: async () => 'save',
        unreachable: async () => 'cancel',
        saveFailed: async () => {},
        turns: async (turns) => {
          asked.push(turns);
          if (asked.length === 1) {
            current = [first, second];
            return 'now';
          }
          return 'cancel';
        },
      },
      install,
      log: () => {},
    });
    expect(await r.restart()).toBe('cancelled');
    expect(asked).toEqual([[first], [first, second]]);
    expect(install).not.toHaveBeenCalled();
  });
});

describe('waiting for the update to be installable', () => {
  it('checks editors and turns after staging finishes, so changes during the wait are caught', async () => {
    let stage: () => void = () => {};
    let dirty = false;
    let current: RunningTurn[] = [];
    const asked: string[] = [];
    const install = vi.fn(async () => {});
    const r = createUpdateRestart({
      installable: () =>
        new Promise<void>((res) => {
          stage = res;
        }),
      editorSessions: () => ['s1'],
      unsavedFiles: async (_s, save) => {
        if (save) dirty = false;
        return { ok: true, files: dirty ? ['a.ts'] : [] };
      },
      runningTurns: async () => current,
      ask: {
        unsaved: async () => {
          asked.push('unsaved');
          return 'save';
        },
        unreachable: async () => 'cancel',
        saveFailed: async () => {},
        turns: async () => {
          asked.push('turns');
          return 'cancel';
        },
      },
      install,
      log: () => {},
    });
    const outcome = r.restart();
    await Promise.resolve();
    // While Squirrel stages the update, an editor gets an edit and a turn starts.
    dirty = true;
    current = [{ sessionId: 'b', name: null }];
    stage();
    expect(await outcome).toBe('cancelled');
    expect(asked).toEqual(['unsaved', 'turns']);
    expect(install).not.toHaveBeenCalled();
  });

  it('stops nothing and says why when the update cannot be staged', async () => {
    const install = vi.fn(async () => {});
    const unsavedFiles = vi.fn(async () => ({ ok: true as const, files: [] }));
    const notInstallable = vi.fn(async () => {});
    const r = createUpdateRestart({
      installable: async () => {
        throw new Error('Code signature did not match');
      },
      notInstallable,
      editorSessions: () => ['s1'],
      unsavedFiles,
      runningTurns: async () => [],
      ask: {
        unsaved: async () => 'save',
        unreachable: async () => 'cancel',
        saveFailed: async () => {},
        turns: async () => 'cancel',
      },
      install,
      log: () => {},
    });
    expect(await r.restart()).toBe('cancelled');
    expect(notInstallable).toHaveBeenCalledWith('Code signature did not match');
    expect(unsavedFiles).not.toHaveBeenCalled();
    expect(install).not.toHaveBeenCalled();
  });
});

describe('quit with a staged update', () => {
  function guard(opts: { staged: boolean; turns: RunningTurn[]; confirm: boolean }) {
    const quit = vi.fn();
    const confirmQuit = vi.fn(async () => opts.confirm);
    const g = createUpdateQuitGuard({
      staged: () => opts.staged,
      runningTurns: async () => opts.turns,
      confirmQuit,
      quit,
    });
    const event = { preventDefault: vi.fn() };
    return { g, quit, confirmQuit, event };
  }

  it('asks when the running turns cannot be listed', async () => {
    const quit = vi.fn();
    const confirmQuit = vi.fn(async () => false);
    const g = createUpdateQuitGuard({
      staged: () => true,
      runningTurns: async () => {
        throw new Error('HTTP 500');
      },
      confirmQuit,
      quit,
    });
    g({ preventDefault: vi.fn() });
    await vi.waitFor(() => expect(confirmQuit).toHaveBeenCalledWith(null));
    expect(quit).not.toHaveBeenCalled();
  });

  it('asks again when a turn starts while the quit dialog is open', async () => {
    const first = { sessionId: 'a', name: null };
    let current: RunningTurn[] = [first];
    const quit = vi.fn();
    const confirmQuit = vi.fn(async () => {
      current = [first, { sessionId: 'b', name: null }];
      return confirmQuit.mock.calls.length === 1;
    });
    const g = createUpdateQuitGuard({
      staged: () => true,
      runningTurns: async () => current,
      confirmQuit,
      quit,
    });
    g({ preventDefault: vi.fn() });
    await vi.waitFor(() => expect(confirmQuit).toHaveBeenCalledTimes(2));
    expect(quit).not.toHaveBeenCalled();
  });

  it('does nothing when no update is staged', () => {
    const t = guard({ staged: false, turns: [{ sessionId: 's', name: null }], confirm: false });
    expect(t.g(t.event)).toBe(true);
    expect(t.event.preventDefault).not.toHaveBeenCalled();
  });

  it('quits without asking when no turn runs', async () => {
    const t = guard({ staged: true, turns: [], confirm: false });
    expect(t.g(t.event)).toBe(false);
    await vi.waitFor(() => expect(t.quit).toHaveBeenCalled());
    expect(t.confirmQuit).not.toHaveBeenCalled();
    expect(t.g({ preventDefault: vi.fn() })).toBe(true);
  });

  it('asks before a quit would stop a running turn, and Cancel keeps the app open', async () => {
    const t = guard({ staged: true, turns: [{ sessionId: 's', name: 'x' }], confirm: false });
    t.g(t.event);
    await vi.waitFor(() => expect(t.confirmQuit).toHaveBeenCalled());
    expect(t.quit).not.toHaveBeenCalled();
    const ok = guard({ staged: true, turns: [{ sessionId: 's', name: 'x' }], confirm: true });
    ok.g(ok.event);
    await vi.waitFor(() => expect(ok.quit).toHaveBeenCalled());
  });
});

describe('unsaved files query', () => {
  it('pairs the pushed query with the extension answer', async () => {
    const pushed: unknown[] = [];
    const q = createUnsavedFilesQuery({
      connected: () => true,
      push: async (_s, body) => {
        pushed.push(body);
        return { ok: true };
      },
      newId: () => 'q1',
    });
    const pending = q.query('s1', true);
    await Promise.resolve();
    expect(pushed).toEqual([{ type: 'unsavedQuery', query: { queryId: 'q1', save: true } }]);
    expect(q.answer('other-session', { queryId: 'q1', files: [] })).toBe(false);
    expect(q.answer('s1', { queryId: 'q1', files: ['a.ts'] })).toBe(true);
    expect(await pending).toEqual({ ok: true, files: ['a.ts'] });
  });

  it('says it could not check a disconnected or silent editor', async () => {
    const off = createUnsavedFilesQuery({ connected: () => false, push: vi.fn() });
    expect(await off.query('s1', false)).toEqual({
      ok: false,
      error: 'The editor is not connected.',
    });
    const silent = createUnsavedFilesQuery({
      connected: () => true,
      push: async () => ({ ok: true }),
      queryTimeoutMs: 5,
    });
    expect(await silent.query('s1', false)).toEqual({
      ok: false,
      error: 'The editor did not answer.',
    });
  });

  it('parses the protocol messages', () => {
    expect(
      parseEditorBridgeEvent({
        type: 'unsavedQuery',
        id: 'e1',
        query: { queryId: 'q1', save: false },
      }),
    ).toEqual({ type: 'unsavedQuery', id: 'e1', query: { queryId: 'q1', save: false } });
    expect(
      parseEditorBridgeEvent({ type: 'unsavedQuery', id: 'e1', query: { queryId: 'bad id' } }),
    ).toBeNull();
    const req = parseEditorBridgeRequest({
      type: 'unsavedAnswer',
      answer: { queryId: 'q1', files: ['a.ts', 'bad\nname', 5] },
    });
    expect(req).toEqual({
      ok: true,
      value: {
        type: 'unsavedAnswer',
        answer: { queryId: 'q1', files: ['a.ts', 'bad name', '(unnamed file)'] },
      },
    });
    const many = parseUnsavedAnswer({ queryId: 'q', files: Array(500).fill('x') });
    expect(many!.files).toHaveLength(UNSAVED_FILES_MAX);
  });
});

describe('odd file names cannot hide unsaved work', () => {
  it('a dirty file whose name has a newline still triggers the save prompt', async () => {
    const asked: string[] = [];
    const q = createUnsavedFilesQuery({
      connected: () => true,
      push: async (_s, body) => {
        const query = (body as { query: { queryId: string; save: boolean } }).query;
        // The extension answers through the same parser the bridge uses.
        const parsed = parseEditorBridgeRequest({
          type: 'unsavedAnswer',
          answer: { queryId: query.queryId, files: query.save ? [] : ['evil\nname.ts'] },
        });
        queueMicrotask(() => {
          if (parsed.ok && parsed.value.type === 'unsavedAnswer')
            q.answer('s1', parsed.value.answer);
        });
        return { ok: true };
      },
    });
    const install = vi.fn(async () => {});
    const r = createUpdateRestart({
      editorSessions: () => ['s1'],
      unsavedFiles: (sessionId, save) => q.query(sessionId, save),
      runningTurns: async () => [],
      ask: {
        unsaved: async (editors) => {
          asked.push(editors[0].files[0]);
          return 'cancel';
        },
        unreachable: async () => 'cancel',
        saveFailed: async () => {},
        turns: async () => 'cancel',
      },
      install,
      log: () => {},
    });
    expect(await r.restart()).toBe('cancelled');
    expect(asked).toEqual(['evil name.ts']);
    expect(install).not.toHaveBeenCalled();
  });
});

describe('update dialogs and menu', () => {
  const turns = [
    { sessionId: 'abcdef1234', name: 'Fix login' },
    { sessionId: '9999999999', name: null },
  ];

  it('uses no em or en dashes', () => {
    const dialogs = [
      readyDialog('2.0.0', 'Faster'),
      readyDialog('2.0.0', 'Faster\nSmaller'),
      readyDialog('2.0.0', null),
      unsavedDialog([{ sessionId: 's', files: ['a.ts'] }]),
      saveFailedDialog([{ sessionId: 's', files: ['a.ts'] }]),
      unreachableEditorsDialog(2),
      installFailedDialog('Code signature did not match'),
      runningTurnsDialog(turns),
      runningTurnsDialog(null),
      quitWithTurnsDialog(turns),
      quitWithTurnsDialog(null),
      manualCheckDialog({ status: 'up-to-date', checkedAt: 1 }, '1.0.0'),
      manualCheckDialog({ status: 'downloading', version: '2', percent: null }, '1.0.0'),
      manualCheckDialog({ status: 'error', message: 'offline', at: 1 }, '1.0.0'),
      manualCheckDialog({ status: 'disabled', reason: 'adhoc', message: 'ad hoc' }, '1.0.0'),
    ];
    for (const d of dialogs) {
      expect(`${d!.message} ${d!.detail} ${d!.buttons.join(' ')}`).not.toMatch(/[–—]/);
    }
  });

  it('puts Restart now first and Later as cancel, and shows the note', () => {
    const d = readyDialog('2.0.0', 'Faster startup');
    expect(d.buttons).toEqual(['Restart now', 'Later']);
    expect(d.cancelId).toBe(1);
    expect(d.detail).toContain('What is new: Faster startup');
  });

  it('lists several changes one per line', () => {
    const d = readyDialog('2.0.0', 'Faster startup\nNew editor');
    expect(d.detail).toContain('What is new:\n\u2022 Faster startup\n\u2022 New editor');
  });

  it('offers to wait for running turns by default', () => {
    const d = runningTurnsDialog(turns);
    expect(d.buttons[d.defaultId]).toBe('Restart when finished');
    expect(d.detail).toContain('"Fix login"');
    expect(d.detail).toContain('session 99999999');
  });

  it('reports each manual check result; ready is covered by the prompt', () => {
    expect(manualCheckDialog({ status: 'up-to-date', checkedAt: 1 }, '1.2.3')!.detail).toContain(
      '1.2.3',
    );
    expect(manualCheckDialog({ status: 'ready', version: '2', note: null }, '1')).toBeNull();
    expect(manualCheckDialog({ status: 'error', message: 'offline', at: 1 }, '1')!.type).toBe(
      'warning',
    );
  });

  it('Help > Check for Updates runs the check', () => {
    const onCheckForUpdates = vi.fn();
    const menu = helpMenuTemplate({ onSetUp: vi.fn(), onReplayTour: vi.fn(), onCheckForUpdates });
    expect(menu.role).toBe('help');
    const item = (menu.submenu as { label: string; click: () => void }[]).find(
      (i) => i.label === 'Check for Updates…',
    )!;
    expect(item.label).toBe('Check for Updates…');
    item.click();
    expect(onCheckForUpdates).toHaveBeenCalled();
  });

  it('summarizes long lists', () => {
    expect(summarizeNames(['a', 'b'])).toBe('a, b');
    expect(summarizeNames(['a', 'b', 'c', 'd'], 2)).toBe('a, b and 2 more');
  });
});

it('flushes layouts only after update confirmation and before install stops servers', async () => {
  let flushed!: () => void;
  const prepareLayouts = vi.fn(
    () =>
      new Promise<void>((resolve) => {
        flushed = resolve;
      }),
  );
  const h = harness({ sessions: ['s1'], unsaved: { s1: ['a.ts'] }, prepareLayouts });
  const restarting = h.restart.restart();
  await vi.waitFor(() => expect(prepareLayouts).toHaveBeenCalledOnce());
  expect(h.asked).toEqual(['unsaved']);
  expect(h.install).not.toHaveBeenCalled();
  flushed();
  expect(await restarting).toBe('installing');
  expect(h.install).toHaveBeenCalledOnce();
});

it('does not unload layouts on a cancelled update restart', async () => {
  const prepareLayouts = vi.fn(async () => {});
  const h = harness({
    sessions: ['s1'],
    unsaved: { s1: ['a.ts'] },
    answers: { unsaved: 'cancel' },
    prepareLayouts,
  });
  expect(await h.restart.restart()).toBe('cancelled');
  expect(prepareLayouts).not.toHaveBeenCalled();
  expect(h.install).not.toHaveBeenCalled();
});
