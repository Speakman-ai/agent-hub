import { describe, expect, it, vi } from 'vitest';
import {
  CodeServerError,
  type CodeServerInstance,
  type CodeServerProgressListener,
  type StartCodeServerOptions,
} from './code-server-runtime.js';
import { createCodeModeSessions, type CodeModeStatus } from './code-mode-sessions.js';
import {
  CODE_VIEW_EVENT,
  CODE_VIEW_MAX_LOADED,
  CODE_VIEW_STATE_EVENT,
  codeViewBounds,
  codeViewSenderAllowed,
  createCodeViewHost,
  createMainWindowCloseGuard,
  parseCodeViewRect,
  type CodeViewState,
  type HostedWorkbench,
  type HostedWorkbenchEvents,
  isLoadedCodeViewSession,
} from './code-view-host.js';
import { createCodeModeCloseGuard } from './code-mode-unsaved-files.js';

const HUB = 'https://hub.example.com';

function instance(folder: string): CodeServerInstance {
  return {
    folder,
    port: 41234,
    origin: 'http://127.0.0.1:41234',
    url: `http://127.0.0.1:41234/?folder=${encodeURIComponent(folder)}`,
    pid: 999,
    cookie: { name: 'code-server-session-abc', value: 'secret' },
  };
}

interface FakeWorkbench extends HostedWorkbench {
  sessionId: string;
  attached: boolean;
  bounds: unknown;
  disposed: boolean;
  statuses: CodeModeStatus[];
  events: HostedWorkbenchEvents;
}

function setup(
  opts: {
    start?: (
      folder: string,
      onProgress?: CodeServerProgressListener,
    ) => Promise<CodeServerInstance>;
    unsaved?: Set<string>;
    keep?: boolean;
    /** Holds a session's folder lookup until the test releases it. */
    holdFolder?: Map<string, Promise<void>>;
    /** Choose Save for unsaved files: like main, the editor comes forward for its Save As. */
    save?: boolean;
    /** Holds every unsaved files answer until the test releases it. */
    holdAnswer?: () => Promise<void>;
    /** Holds each Save As until the test releases it. */
    holdSave?: () => Promise<void>;
    /** Answers for the unsaved files questions in order; Save, Discard and Cancel as true and false. */
    answers?: boolean[];
  } = {},
) {
  const log: string[] = [];
  const onActiveChange = vi.fn();
  const workbenches: FakeWorkbench[] = [];
  const sent: Array<{ channel: string; payload: any }> = [];
  const page = {
    size: { width: 1400, height: 900 },
    origin: HUB,
    zoom: 1,
    focused: true,
    focusCalls: 0,
  };
  const asked: string[][] = [];
  const stopped: string[] = [];
  const registry = createCodeModeSessions({
    runtime: {
      startCodeServer: vi.fn(async ({ folder, onProgress }: StartCodeServerOptions) =>
        opts.start ? opts.start(folder, onProgress) : instance(folder),
      ),
      stopCodeServer: vi.fn(async (folder: string) => {
        stopped.push(folder);
      }),
    },
    resolveFolder: async (t) => {
      await opts.holdFolder?.get(t.sessionId);
      return { ok: true, folder: `/work/${t.sessionId}` };
    },
    createHostedView: (o) => host.createHandle(o),
    confirmClose: (ids) => answerClose(ids, true),
    editorBridge: {
      register: (t) => ({
        token: `tok-${t.sessionId}`,
        settings: Promise.resolve({ 'agentHub.session': t.sessionId }),
        revoke: () => log.push(`revoke ${t.sessionId}`),
      }),
      push: async () => ({ ok: true }),
    },
    shipState: {
      start: (t) => log.push(`ship ${t.sessionId}`),
      stop: (id) => log.push(`ship-stop ${id}`),
    },
    epicProgress: {
      start: (t) => log.push(`epic ${t.sessionId}`),
      stop: (id) => log.push(`epic-stop ${id}`),
      refresh: () => undefined,
    },
    workspaces: {
      write: async ({ key }) => `/ws/${key.split('\n')[1]}.code-workspace`,
      remove: async () => undefined,
    },
  });
  const host = createCodeViewHost({
    createWorkbench: ({ sessionId, events }) => {
      const retry: Array<() => void> = [];
      const wb: FakeWorkbench = {
        sessionId,
        attached: false,
        bounds: null,
        disposed: false,
        statuses: [],
        events,
        attach: () => {
          wb.attached = true;
        },
        detach: () => {
          wb.attached = false;
        },
        setBounds: (b) => {
          wb.bounds = b;
        },
        showStatus: (s) => wb.statuses.push(s),
        setCookie: async (origin, cookie) => {
          log.push(`cookie ${sessionId} ${origin} ${cookie.name}`);
        },
        loadEditor: async (url) => {
          log.push(`load ${sessionId} ${url}`);
        },
        onRetry: (l) => retry.push(l),
        pageKey: () => log.push(`key ${sessionId}`),
        switchFocus: () => log.push(`switch ${sessionId}`),
        toggleBrowser: () => log.push(`browser ${sessionId}`),
        openInBrowser: (url) => {
          log.push(`open ${sessionId} ${url}`);
          return { ok: true };
        },
        debugBrowser: () => ({ id: sessionId }) as never,
        browserCapture: () => null,
        browserControl: () => null,
        browserDebugger: () => null,
        flowSecrets: () => null,
        browserFrames: () => null,
        pane: () => 'editor',
        focusEditorView: () => log.push(`focus-editor ${sessionId}`),
        confirmPageFocus: () => log.push(`page-focus ${sessionId}`),
        restoreOverlayFocus: () => log.push(`restore-focus ${sessionId}`),
        snapshot: async () => [{ x: 0, y: 0, width: 200, height: 100, dataUrl: 'data:x' }],
        dispose: () => {
          wb.disposed = true;
        },
      };
      workbenches.push(wb);
      return wb;
    },
    open: (t) => registry.open(t),
    page: {
      alive: () => true,
      contentSize: () => page.size,
      origin: () => page.origin,
      zoomFactor: () => page.zoom,
      isFocused: () => page.focused,
      focus: () => {
        page.focusCalls += 1;
      },
      send: (channel, payload) => sent.push({ channel, payload }),
    },
    confirmClose: (ids) => answerClose(ids, false),
    onActiveChange,
  });
  /** The unsaved files question as main asks it, with Save bringing each editor forward like main. */
  async function answerClose(ids: () => string[], perSession: boolean): Promise<boolean> {
    const list = ids();
    asked.push(list);
    await opts.holdAnswer?.();
    const dirty = list.filter((id) => opts.unsaved?.has(id));
    if (dirty.length && opts.save) {
      // Saved at once, as checkUnsavedEditors does with Promise.all.
      await Promise.all(
        dirty.map((id) => {
          const saveAll = async () => {
            const wb = wbOf(id);
            log.push(`save-as ${id} attached=${wb.attached} ${JSON.stringify(wb.bounds)}`);
            await opts.holdSave?.();
          };
          const hosted = host.saveInView(id, saveAll);
          if (hosted) return hosted;
          registry.focusEditor(id);
          return saveAll();
        }),
      );
    }
    if (opts.answers?.length) return opts.answers.shift()!;
    return perSession ? !dirty.length || !opts.keep : !opts.keep;
  }
  const wbOf = (id: string) => workbenches.filter((w) => w.sessionId === id).at(-1)!;
  const lastState = () =>
    sent.filter((s) => s.channel === CODE_VIEW_STATE_EVENT).at(-1)?.payload as CodeViewState;
  const events = () => sent.filter((s) => s.channel === CODE_VIEW_EVENT).map((s) => s.payload);
  const ref = (sessionId: string) => ({ hubUrl: HUB, projectId: 'proj', sessionId });
  const show = (id: string) => host.show({ ...ref(id), hub: 'remote' });
  const settle = () => new Promise((r) => setTimeout(r, 0));
  /** A save in view held open until the returned release. */
  const holdSave = async (id: string) => {
    let done!: () => void;
    const saving = host.saveInView(id, () => new Promise<void>((r) => (done = r)))!;
    await settle();
    return async () => {
      done();
      await saving;
      await settle();
    };
  };
  return {
    holdSave,
    host,
    registry,
    onActiveChange,
    log,
    page,
    asked,
    stopped,
    wbOf,
    lastState,
    events,
    ref,
    show,
    settle,
  };
}

describe('hosted editor upgrade', () => {
  it('reports a failed download to the page and relays upgrade progress on Retry', async () => {
    let attempts = 0;
    const h = setup({
      start: async (folder, onProgress) => {
        onProgress?.({ phase: 'download', receivedBytes: 0, totalBytes: 100 });
        if (attempts++ === 0)
          throw new CodeServerError('download', 'Editor download failed: offline');
        onProgress?.({ phase: 'download', receivedBytes: 100, totalBytes: 100 });
        onProgress?.({ phase: 'verify' });
        onProgress?.({ phase: 'extract' });
        onProgress?.({ phase: 'start' });
        return instance(folder);
      },
    });
    await expect(h.show('s1')).resolves.toEqual({
      ok: false,
      error: 'Editor download failed: offline',
    });
    expect(h.wbOf('s1').statuses).toContainEqual({
      state: 'error',
      message: 'Editor download failed: offline',
    });
    expect(h.wbOf('s1').disposed).toBe(true);
    // The client's fallback Retry calls show again on the same session.
    await expect(h.show('s1')).resolves.toEqual({ ok: true });
    expect(h.wbOf('s1').statuses).toEqual([
      { state: 'starting' },
      { state: 'download', receivedBytes: 0, totalBytes: 100 },
      { state: 'download', receivedBytes: 100, totalBytes: 100 },
      { state: 'verify' },
      { state: 'extract' },
      { state: 'starting' },
      { state: 'ready' },
    ]);
    expect(h.lastState().loaded[0].status).toEqual({ state: 'ready' });
    expect(attempts).toBe(2);
    await h.show('s1');
    expect(attempts).toBe(2);
  });
});

describe('Code view bounds', () => {
  it('turns the page rectangle in CSS pixels into window coordinates by the zoom', () => {
    expect(codeViewBounds({ x: 240, y: 40, width: 800, height: 600 }, 1)).toEqual({
      x: 240,
      y: 40,
      width: 800,
      height: 600,
    });
    expect(codeViewBounds({ x: 240, y: 40, width: 800, height: 600 }, 1.25)).toEqual({
      x: 300,
      y: 50,
      width: 1000,
      height: 750,
    });
    // Edges round, so neighbours never leave a one pixel gap.
    expect(codeViewBounds({ x: 10.4, y: 0, width: 100.4, height: 10 }, 1)).toEqual({
      x: 10,
      y: 0,
      width: 101,
      height: 10,
    });
    expect(codeViewBounds({ x: 0, y: 0, width: 100, height: 100 }, Number.NaN).width).toBe(100);
  });

  it('accepts a rectangle or null from the page and refuses anything else', () => {
    expect(parseCodeViewRect(null)).toEqual({ ok: true, rect: null });
    expect(parseCodeViewRect({ x: 1, y: 2, width: 3, height: 4 })).toEqual({
      ok: true,
      rect: { x: 1, y: 2, width: 3, height: 4 },
    });
    expect(parseCodeViewRect({ x: 1, y: 2, width: -3, height: 4 }).ok).toBe(false);
    expect(parseCodeViewRect({ x: 'a', y: 2, width: 3, height: 4 }).ok).toBe(false);
    expect(parseCodeViewRect({ x: Infinity, y: 2, width: 3, height: 4 }).ok).toBe(false);
    expect(parseCodeViewRect(undefined).ok).toBe(false);
  });
});

describe('Code view sender check', () => {
  const base = { supported: true, isMainWindowPage: true, isPanel: false, mayOpenCodeMode: true };
  it('lets only the main window page that may open Code mode use it', () => {
    expect(codeViewSenderAllowed(base)).toBe(true);
    expect(codeViewSenderAllowed({ ...base, isMainWindowPage: false })).toBe(false);
    expect(codeViewSenderAllowed({ ...base, isPanel: true })).toBe(false);
    expect(codeViewSenderAllowed({ ...base, mayOpenCodeMode: false })).toBe(false);
    expect(codeViewSenderAllowed({ ...base, supported: false })).toBe(false);
  });
});

describe('Code view loaded session check', () => {
  const loaded = [{ hubUrl: 'https://hub.example.com/', sessionId: 's1' }];

  it('passes a loaded session of the same Hub', () => {
    expect(
      isLoadedCodeViewSession(loaded, { hubUrl: 'https://hub.example.com', sessionId: 's1' }),
    ).toBe(true);
  });

  it('refuses a session that is not loaded, or one named under another Hub', () => {
    expect(
      isLoadedCodeViewSession(loaded, { hubUrl: 'https://hub.example.com', sessionId: 's2' }),
    ).toBe(false);
    expect(
      isLoadedCodeViewSession(loaded, { hubUrl: 'https://other.example.com', sessionId: 's1' }),
    ).toBe(false);
    expect(isLoadedCodeViewSession(loaded, { hubUrl: 'not a url', sessionId: 's1' })).toBe(false);
    expect(
      isLoadedCodeViewSession([], { hubUrl: 'https://hub.example.com', sessionId: 's1' }),
    ).toBe(false);
  });
});

describe('Code view host', () => {
  it('starts a session as a window does and attaches it inside the rectangle', async () => {
    const t = setup();
    t.host.setRect({ x: 240, y: 40, width: 900, height: 700 });
    expect(await t.show('a')).toEqual({ ok: true });
    await t.settle();
    // Cookie before load; one workspace file; bridge, ship state and epic followers.
    expect(t.log).toEqual([
      'ship a',
      'epic a',
      'cookie a http://127.0.0.1:41234 code-server-session-abc',
      expect.stringMatching(/^load a http:\/\/127\.0\.0\.1:41234\/\?workspace=/),
    ]);
    const wb = t.wbOf('a');
    expect(wb.attached).toBe(true);
    expect(wb.bounds).toEqual({ x: 240, y: 40, width: 900, height: 700 });
    expect(wb.statuses.at(-1)).toEqual({ state: 'ready' });
    expect(t.lastState()).toEqual({
      shown: { ...t.ref('a'), status: { state: 'ready' } },
      visible: true,
      loaded: [{ ...t.ref('a'), status: { state: 'ready' } }],
    });
  });

  it('reports resolving while the folder is looked up', async () => {
    const t = setup();
    const showing = t.show('a');
    expect(t.lastState().shown).toEqual({ ...t.ref('a'), status: { state: 'resolving' } });
    await showing;
  });

  it('follows zoom and hides on null without stopping anything', async () => {
    const t = setup();
    t.host.setRect({ x: 100, y: 50, width: 400, height: 300 });
    await t.show('a');
    t.page.zoom = 2;
    t.host.refreshBounds();
    expect(t.wbOf('a').bounds).toEqual({ x: 200, y: 100, width: 800, height: 600 });
    t.host.setRect(null);
    expect(t.wbOf('a').bounds).toBeNull();
    expect(t.wbOf('a').disposed).toBe(false);
    expect(t.stopped).toEqual([]);
    expect(t.lastState().visible).toBe(false);
  });

  it('detaches the shown session and attaches another on switch; both keep running', async () => {
    const t = setup();
    t.host.setRect({ x: 0, y: 0, width: 800, height: 600 });
    await t.show('a');
    await t.show('b');
    expect(t.wbOf('a').attached).toBe(false);
    expect(t.wbOf('a').disposed).toBe(false);
    expect(t.wbOf('b').attached).toBe(true);
    // Back to the first: reused, no second start.
    await t.show('a');
    expect(t.wbOf('a').attached).toBe(true);
    expect(t.wbOf('b').attached).toBe(false);
    expect(t.log.filter((l) => l.startsWith('load a'))).toHaveLength(1);
    expect(t.lastState().loaded.map((s) => s.sessionId)).toEqual(['a', 'b']);
  });

  it('closes the least recently shown session beyond four', async () => {
    const t = setup();
    for (const id of ['a', 'b', 'c', 'd']) await t.show(id);
    await t.show('a');
    await t.show('e');
    await t.settle();
    expect(CODE_VIEW_MAX_LOADED).toBe(4);
    expect(t.wbOf('b').disposed).toBe(true);
    expect(t.stopped).toEqual(['/work/b']);
    expect(t.lastState().loaded.map((s) => s.sessionId)).toEqual(['e', 'a', 'd', 'c']);
  });

  it('asks before closing a session with unsaved files and refuses the new open when kept', async () => {
    const t = setup({ unsaved: new Set(['a']), keep: true });
    for (const id of ['a', 'b', 'c', 'd']) await t.show(id);
    const refused = await t.show('e');
    expect(refused).toMatchObject({ ok: false });
    expect(t.asked).toEqual([['a']]);
    expect(t.wbOf('a').disposed).toBe(false);
    // The fifth never started: still four loaded, however often it is asked for.
    expect(t.wbOf('e')).toBeUndefined();
    await t.show('e');
    expect(t.lastState().loaded).toHaveLength(4);
    expect(t.lastState().shown).toMatchObject({ sessionId: 'e', status: { state: 'error' } });
  });

  it('counts opens still resolving against the limit', async () => {
    const release = new Map<string, () => void>();
    const holdFolder = new Map<string, Promise<void>>();
    for (const id of ['d', 'e']) holdFolder.set(id, new Promise((r) => release.set(id, r)));
    const t = setup({ holdFolder });
    for (const id of ['a', 'b', 'c']) await t.show(id);
    const d = t.show('d');
    const e = t.show('e');
    await t.settle();
    release.get('d')!();
    release.get('e')!();
    await Promise.all([d, e]);
    expect(
      t
        .lastState()
        .loaded.map((s) => s.sessionId)
        .sort(),
    ).toEqual(['b', 'c', 'd', 'e']);
    expect(t.wbOf('a').disposed).toBe(true);
  });

  it('closes it once the person agrees', async () => {
    const t = setup({ unsaved: new Set(['a']), keep: false });
    for (const id of ['a', 'b', 'c', 'd', 'e']) await t.show(id);
    await t.settle();
    expect(t.asked).toEqual([['a']]);
    expect(t.wbOf('a').disposed).toBe(true);
    expect(t.wbOf('e').attached).toBe(true);
  });

  it('a session asked for twice while opening holds one place, so nothing else closes', async () => {
    let release!: () => void;
    const t = setup({
      unsaved: new Set(['a']),
      keep: true,
      holdFolder: new Map([['d', new Promise<void>((r) => (release = r))]]),
    });
    for (const id of ['a', 'b', 'c']) await t.show(id);
    const first = t.show('d');
    const second = t.show('d');
    await t.settle();
    release();
    expect(await first).toEqual({ ok: true });
    expect(await second).toEqual({ ok: true });
    expect(t.asked).toEqual([]);
    expect(t.wbOf('a').disposed).toBe(false);
    expect(t.lastState().loaded.map((s) => s.sessionId)).toEqual(['d', 'c', 'b', 'a']);
    expect(t.log.filter((l) => l.startsWith('load d'))).toHaveLength(1);
  });

  it('a show after a close of the same opening session keeps it', async () => {
    let release!: () => void;
    const t = setup({ holdFolder: new Map([['a', new Promise<void>((r) => (release = r))]]) });
    const first = t.show('a');
    await t.settle();
    await t.host.close(t.ref('a'));
    const again = t.show('a');
    release();
    expect(await again).toEqual({ ok: true });
    expect(await first).toEqual({ ok: true });
    expect(t.wbOf('a').attached).toBe(true);
    expect(t.wbOf('a').disposed).toBe(false);
  });

  it('opens the previous page asked for stop when the page navigates', async () => {
    let release!: () => void;
    const t = setup({ holdFolder: new Map([['a', new Promise<void>((r) => (release = r))]]) });
    const showing = t.show('a');
    await t.settle();
    t.host.pageNavigated();
    release();
    expect(await showing).toMatchObject({ ok: false });
    await t.settle();
    expect(t.wbOf('a').disposed).toBe(true);
    expect(t.stopped).toEqual(['/work/a']);
  });

  it('a Save As during eviction does not take the place of the session asked for', async () => {
    const t = setup({ unsaved: new Set(['a']), save: true });
    t.host.setRect({ x: 0, y: 0, width: 800, height: 600 });
    for (const id of ['a', 'b', 'c', 'd']) await t.show(id);
    expect(await t.show('e')).toEqual({ ok: true });
    await t.settle();
    // A came forward for its Save As, then closed; E is what the page asked for.
    expect(t.log).toContain('focus-editor a');
    expect(t.wbOf('a').disposed).toBe(true);
    expect(t.wbOf('e').attached).toBe(true);
    expect(t.lastState()).toMatchObject({
      shown: { sessionId: 'e', status: { state: 'ready' } },
      visible: true,
    });
  });

  it('overlapping opens wait for a pending close and evict only what they need', async () => {
    let release!: () => void;
    const answer = new Promise<void>((r) => (release = r));
    const t = setup({ unsaved: new Set(['a']), holdAnswer: () => answer });
    for (const id of ['a', 'b', 'c', 'd']) await t.show(id);
    const e = t.show('e');
    const f = t.show('f');
    await t.settle();
    expect(t.asked).toEqual([['a']]);
    expect(t.wbOf('b').disposed).toBe(false);
    release();
    expect(await e).toMatchObject({ ok: true });
    expect(await f).toMatchObject({ ok: true });
    // Two places were needed: A and B close, C and D stay.
    expect(t.wbOf('a').disposed).toBe(true);
    expect(t.wbOf('b').disposed).toBe(true);
    expect(t.wbOf('c').disposed).toBe(false);
    expect(t.wbOf('d').disposed).toBe(false);
    expect(
      t
        .lastState()
        .loaded.map((s) => s.sessionId)
        .sort(),
    ).toEqual(['c', 'd', 'e', 'f']);
    expect(t.lastState().shown?.sessionId).toBe('f');
  });

  it('a fifth open cancelled before its reservation runs closes nothing', async () => {
    for (const cancel of ['close', 'navigate'] as const) {
      const t = setup();
      for (const id of ['a', 'b', 'c', 'd']) await t.show(id);
      const e = t.show('e');
      if (cancel === 'close') await t.host.close(t.ref('e'));
      else t.host.pageNavigated();
      expect(await e).toMatchObject({ ok: false });
      await t.settle();
      expect(t.asked).toEqual([]);
      for (const id of ['a', 'b', 'c', 'd']) expect(t.wbOf(id).disposed).toBe(false);
      expect(t.wbOf('e')).toBeUndefined();
      expect(t.stopped).toEqual([]);
    }
  });

  it('a queued open cancelled while another waits on a close question evicts nothing more', async () => {
    let release!: () => void;
    const answer = new Promise<void>((r) => (release = r));
    const t = setup({ unsaved: new Set(['a']), holdAnswer: () => answer });
    for (const id of ['a', 'b', 'c', 'd']) await t.show(id);
    const e = t.show('e');
    const f = t.show('f');
    await t.settle();
    await t.host.close(t.ref('f'));
    release();
    expect(await e).toMatchObject({ ok: true });
    expect(await f).toMatchObject({ ok: false });
    expect(t.asked).toEqual([['a']]);
    expect(t.wbOf('a').disposed).toBe(true);
    for (const id of ['b', 'c', 'd']) expect(t.wbOf(id).disposed).toBe(false);
    expect(
      t
        .lastState()
        .loaded.map((s) => s.sessionId)
        .sort(),
    ).toEqual(['b', 'c', 'd', 'e']);
  });

  it('an open cancelled during its close question keeps the session it was asking about', async () => {
    let release!: () => void;
    const answer = new Promise<void>((r) => (release = r));
    const t = setup({ unsaved: new Set(['a']), holdAnswer: () => answer });
    for (const id of ['a', 'b', 'c', 'd']) await t.show(id);
    const e = t.show('e');
    await t.settle();
    expect(t.asked).toEqual([['a']]);
    await t.host.close(t.ref('e'));
    release();
    expect(await e).toMatchObject({ ok: false });
    await t.settle();
    expect(t.wbOf('a').disposed).toBe(false);
    expect(t.stopped).toEqual([]);
    // A close the person asks for afterwards still closes it.
    expect(await t.host.close(t.ref('a'))).toBe(true);
    expect(t.wbOf('a').disposed).toBe(true);
  });

  it('closing a session still opening stops it once its folder resolves', async () => {
    let release!: () => void;
    const t = setup({ holdFolder: new Map([['a', new Promise<void>((r) => (release = r))]]) });
    const showing = t.show('a');
    await t.settle();
    expect(await t.host.close(t.ref('a'))).toBe(true);
    expect(t.lastState().shown).toBeNull();
    release();
    expect(await showing).toEqual({
      ok: false,
      error: 'The Code view for this session was closed.',
    });
    await t.settle();
    expect(t.wbOf('a').disposed).toBe(true);
    expect(t.wbOf('a').attached).toBe(false);
    expect(t.stopped).toEqual(['/work/a']);
    expect(t.registry.sessions()).toEqual([]);
    expect(t.lastState()).toEqual({ shown: null, visible: false, loaded: [] });
  });

  it("never puts another Hub's session into the page's rectangle", async () => {
    const t = setup();
    t.host.setRect({ x: 0, y: 0, width: 800, height: 600 });
    await t.show('a');
    t.page.origin = 'https://other.example.com';
    t.host.pageNavigated();
    t.host.setRect({ x: 0, y: 0, width: 800, height: 600 });
    // The other Hub's editor asks to come forward through its bridge.
    expect(t.registry.focusEditor('a')).toBe(true);
    expect(t.registry.focusPanelTab('a', 'board')).toBe(true);
    expect(t.wbOf('a').attached).toBe(false);
    expect(t.log).not.toContain('focus-editor a');
    expect(t.events()).toEqual([]);
    expect(await t.host.snapshot()).toEqual([]);
  });

  it('closes a session on request through the unsaved files check', async () => {
    const t = setup({ unsaved: new Set(['a']), keep: true });
    await t.show('a');
    expect(await t.host.close(t.ref('a'))).toBe(false);
    expect(t.wbOf('a').disposed).toBe(false);
    const free = setup();
    await free.show('a');
    expect(await free.host.close(free.ref('a'))).toBe(true);
    expect(free.wbOf('a').disposed).toBe(true);
    expect(free.stopped).toEqual(['/work/a']);
    expect(free.lastState().shown).toBeNull();
  });

  it('sends composer inserts and tab focus to the page on the session Hub only', async () => {
    const t = setup();
    t.host.setRect({ x: 0, y: 0, width: 800, height: 600 });
    await t.show('a');
    const sel = { path: 'a.ts', startLine: 1, endLine: 2, languageId: 'ts', text: 'x' };
    expect(t.registry.sendSelection('a', sel)).toEqual({ ok: true });
    expect(t.registry.focusPanelTab('a', 'board', { cardId: 'c1' })).toBe(true);
    expect(t.registry.togglePanel()).toBe(true);
    expect(t.events()).toEqual([
      { ...t.ref('a'), type: 'insertIntoComposer', insert: sel },
      { ...t.ref('a'), type: 'focusPanelTab', tab: 'board', target: { cardId: 'c1' } },
      { ...t.ref('a'), type: 'toggleChat' },
    ]);
    t.page.origin = 'https://other.example.com';
    expect(t.registry.sendSelection('a', sel)).toMatchObject({ ok: false, error: 'no-panel' });
    expect(t.events()).toHaveLength(3);
    // Another Hub's page never learns about this Hub's sessions.
    t.host.setRect(null);
    expect(t.lastState()).toEqual({ shown: null, visible: false, loaded: [] });
  });

  it('a hosted session answers the same handle calls as a window', async () => {
    const t = setup();
    t.host.setRect({ x: 0, y: 0, width: 800, height: 600 });
    await t.show('a');
    await t.show('b');
    // Keyed by session: the detached one still answers.
    expect(t.registry.debugBrowserFor('a', HUB)?.browser).toEqual({ id: 'a' });
    expect(t.registry.folderOf('a')).toBe('/work/a');
    expect(t.registry.openInBrowser('a', 'http://localhost:5173')).toEqual({ ok: true });
    expect(await t.registry.openFile('a', { path: 'src/x.ts', line: 3 })).toMatchObject({
      ok: false,
    });
    // Focusing the editor (open file, Save As) brings the session back on screen.
    expect(t.registry.focusEditor('a')).toBe(true);
    expect(t.wbOf('a').attached).toBe(true);
    expect(t.log).toContain('focus-editor a');
    expect(await t.registry.runCommand('a', 'workbench.action.files.save')).toEqual({ ok: true });
    expect(t.registry.readySessions().sort()).toEqual(['a', 'b']);
    expect(t.registry.sessions().sort()).toEqual(['a', 'b']);
    expect(t.registry.focused()).toEqual({ sessionId: 'a', pane: 'editor', ready: true });
    t.page.focused = false;
    expect(t.registry.focused()).toBeNull();
    expect(t.registry.focusLast()).toBe(true);
  });

  it('a show asked for later wins over an earlier one still opening', async () => {
    const t = setup();
    const first = t.show('a');
    const second = t.show('b');
    await Promise.all([first, second]);
    expect(t.wbOf('b').attached).toBe(true);
    expect(t.wbOf('a').attached).toBe(false);
    expect(t.lastState().shown?.sessionId).toBe('b');
  });

  it('asks once about every loaded session before the main window closes', async () => {
    const t = setup({ keep: true });
    await t.show('a');
    await t.show('b');
    expect(t.host.closeNeeded()).toBe(true);
    expect(await t.host.confirmMainClose()).toBe(false);
    expect(t.asked.at(-1)?.sort()).toEqual(['a', 'b']);
    // Once a quit has asked, the window's close asks nothing more.
    t.registry.skipCloseChecks();
    expect(t.host.closeNeeded()).toBe(false);
    t.host.mainWindowClosed();
    expect(t.wbOf('a').disposed).toBe(true);
    expect(t.stopped.sort()).toEqual(['/work/a', '/work/b']);
  });

  it('the main window closes only once every loaded session was asked about', async () => {
    const answers: Array<() => void> = [];
    const t = setup({ holdAnswer: () => new Promise<void>((r) => answers.push(r)) });
    await t.show('a');
    const close = vi.fn(() => guard({ preventDefault: vi.fn() }));
    const closed = vi.fn();
    const guard = createMainWindowCloseGuard({
      needed: () => t.host.closeNeeded(),
      confirm: () => t.host.confirmMainClose(),
      close: () => {
        // The window's close runs the guard again; it closes when nothing holds it.
        const e = { prevented: false, preventDefault: () => (e.prevented = true) };
        guard(e);
        if (!e.prevented) closed();
        close();
      },
    });
    const first = { preventDefault: vi.fn() };
    guard(first);
    expect(first.preventDefault).toHaveBeenCalled();
    await t.settle();
    expect(t.asked).toEqual([['a']]);
    // B becomes ready while the question about A is open.
    await t.show('b');
    answers.shift()!();
    await t.settle();
    expect(closed).not.toHaveBeenCalled();
    expect(t.asked).toEqual([['a'], ['b']]);
    answers.shift()!();
    await t.settle();
    await t.settle();
    expect(closed).toHaveBeenCalledTimes(1);
    expect(t.host.closeNeeded()).toBe(false);
  });

  it('confirmMainClose answers true only when nothing is left to ask', async () => {
    const answers: Array<() => void> = [];
    const t = setup({ holdAnswer: () => new Promise<void>((r) => answers.push(r)) });
    await t.show('a');
    const asking = t.host.confirmMainClose();
    await t.settle();
    await t.show('b');
    answers.shift()!();
    await t.settle();
    expect(t.asked).toEqual([['a'], ['b']]);
    answers.shift()!();
    expect(await asking).toBe(true);
    expect(t.host.closeNeeded()).toBe(false);
  });

  it('Save As over a hidden Code view shows the editor over the whole window until it is done', async () => {
    let saved!: () => void;
    const t = setup({
      unsaved: new Set(['a']),
      save: true,
      holdSave: () => new Promise<void>((r) => (saved = r)),
    });
    t.host.setRect({ x: 200, y: 40, width: 800, height: 600 });
    await t.show('a');
    t.host.setRect(null);
    const closing = t.host.close(t.ref('a'));
    await t.settle();
    expect(t.log).toContain('save-as a attached=true {"x":0,"y":0,"width":1400,"height":900}');
    expect(t.log).toContain('focus-editor a');
    saved();
    expect(await closing).toBe(true);
    expect(t.wbOf('a').disposed).toBe(true);
  });

  it("Save As for a loaded session of the previous Hub comes forward, then the page's view returns", async () => {
    let saved!: () => void;
    const t = setup({
      unsaved: new Set(['a']),
      save: true,
      keep: true,
      holdSave: () => new Promise<void>((r) => (saved = r)),
    });
    t.host.setRect({ x: 0, y: 0, width: 800, height: 600 });
    await t.show('a');
    t.page.origin = 'https://other.example.com';
    t.host.pageNavigated();
    t.host.setRect({ x: 0, y: 0, width: 800, height: 600 });
    const closing = t.host.close(t.ref('a'));
    await t.settle();
    expect(t.log).toContain('save-as a attached=true {"x":0,"y":0,"width":1400,"height":900}');
    // While it is up, nothing else takes the screen.
    expect(t.registry.focusEditor('a')).toBe(true);
    saved();
    // Kept open (the save failed, say): it leaves the screen again.
    expect(await closing).toBe(false);
    expect(t.wbOf('a').attached).toBe(false);
    expect(t.wbOf('a').disposed).toBe(false);
  });

  it('Save As in the visible Code view stays in the rectangle', async () => {
    const t = setup({ unsaved: new Set(['a']), save: true });
    t.host.setRect({ x: 200, y: 40, width: 800, height: 600 });
    await t.show('a');
    await t.host.close(t.ref('a'));
    expect(t.log).toContain('save-as a attached=true {"x":200,"y":40,"width":800,"height":600}');
  });

  it('Save As of a background session in the rectangle gives the screen back to the one shown', async () => {
    const t = setup({ unsaved: new Set(['a']), save: true, keep: true });
    t.host.setRect({ x: 200, y: 40, width: 800, height: 600 });
    await t.show('a');
    await t.show('b');
    // The person keeps A (Cancel after its Save As, or the save failed).
    expect(await t.host.close(t.ref('a'))).toBe(false);
    expect(t.log).toContain('save-as a attached=true {"x":200,"y":40,"width":800,"height":600}');
    expect(t.wbOf('a').attached).toBe(false);
    expect(t.wbOf('b').attached).toBe(true);
    expect(t.lastState().shown?.sessionId).toBe('b');
    // Directly too: reveal and release.
    const release = await t.holdSave('a');
    expect(t.wbOf('a').attached).toBe(true);
    await release();
    expect(t.wbOf('b').attached).toBe(true);
    expect(t.wbOf('a').attached).toBe(false);
  });

  it('a Save As in the rectangle moves over the whole window if the rectangle goes', async () => {
    const t = setup();
    t.host.setRect({ x: 200, y: 40, width: 800, height: 600 });
    await t.show('a');
    const release = await t.holdSave('a');
    expect(t.wbOf('a').bounds).toEqual({ x: 200, y: 40, width: 800, height: 600 });
    t.host.setRect(null);
    expect(t.wbOf('a').bounds).toEqual({ x: 0, y: 0, width: 1400, height: 900 });
    await release();
    expect(t.wbOf('a').bounds).toBeNull();
  });

  it('an open asked for again after a cancel takes a place again', async () => {
    let release!: () => void;
    const t = setup({ holdFolder: new Map([['d', new Promise<void>((r) => (release = r))]]) });
    for (const id of ['a', 'b', 'c']) await t.show(id);
    const first = t.show('d');
    await t.settle();
    await t.host.close(t.ref('d'));
    // E takes the fourth place D gave up.
    expect(await t.show('e')).toEqual({ ok: true });
    const again = t.show('d');
    await t.settle();
    release();
    expect(await again).toEqual({ ok: true });
    expect(await first).toEqual({ ok: true });
    await t.settle();
    expect(t.lastState().loaded).toHaveLength(4);
    expect(t.wbOf('a').disposed).toBe(true);
    expect(t.wbOf('d').attached).toBe(true);
  });

  it('a Save As in the rectangle moves over the whole window when the page navigates', async () => {
    const t = setup();
    t.host.setRect({ x: 200, y: 40, width: 800, height: 600 });
    await t.show('a');
    const release = await t.holdSave('a');
    expect(t.wbOf('a').bounds).toEqual({ x: 200, y: 40, width: 800, height: 600 });
    t.host.pageNavigated();
    expect(t.wbOf('a').attached).toBe(true);
    expect(t.wbOf('a').bounds).toEqual({ x: 0, y: 0, width: 1400, height: 900 });
    await release();
    expect(t.wbOf('a').attached).toBe(false);
  });

  it('two Save As at once, from the real close check, each get their editor in turn', async () => {
    const t = setup();
    t.host.setRect({ x: 200, y: 40, width: 800, height: 600 });
    await t.show('a');
    await t.show('b');
    const holds: Array<() => void> = [];
    const saved = new Set<string>();
    const seen: string[] = [];
    const guard = createCodeModeCloseGuard({
      unsavedFiles: async (id, save) => {
        if (!save) return { ok: true, files: saved.has(id) ? [] : ['Untitled-1'] };
        const saveAll = async () => {
          seen.push(`${id}: a=${t.wbOf('a').attached} b=${t.wbOf('b').attached}`);
          await new Promise<void>((r) => holds.push(r));
          saved.add(id);
          return { ok: true as const, files: [] };
        };
        return t.host.saveInView(id, saveAll) ?? saveAll();
      },
      ask: {
        unsaved: async () => 'save',
        unreachable: async () => 'continue',
        saveFailed: async () => undefined,
      },
    });
    const closing = guard(() => ['a', 'b']);
    await t.settle();
    // Only A's save runs; B waits for it.
    expect(seen).toEqual(['a: a=true b=false']);
    holds.shift()!();
    await t.settle();
    expect(seen).toEqual(['a: a=true b=false', 'b: a=false b=true']);
    holds.shift()!();
    expect(await closing).toBe(true);
    // Back to what the page asked for.
    expect(t.wbOf('b').attached).toBe(true);
    expect(t.wbOf('a').attached).toBe(false);
  });

  it('tells main when the session on screen changes, so the menu follows it', async () => {
    const t = setup();
    t.host.setRect({ x: 0, y: 0, width: 800, height: 600 });
    await t.show('a');
    await t.show('b');
    expect(t.registry.focused()).toMatchObject({ sessionId: 'b', ready: true });
    // Switching between sessions already loaded, with the page keeping focus.
    t.onActiveChange.mockClear();
    await t.show('a');
    expect(t.onActiveChange).toHaveBeenCalledTimes(1);
    expect(t.registry.focused()).toMatchObject({ sessionId: 'a', ready: true });
    // Showing it again changes nothing, so the menu is not rebuilt.
    await t.show('a');
    expect(t.onActiveChange).toHaveBeenCalledTimes(1);
    // Hidden: no session acts on the menu.
    t.host.setRect(null);
    expect(t.onActiveChange).toHaveBeenCalledTimes(2);
    expect(t.registry.focused()).toBeNull();
  });

  it('a cancelled main window close leaves every session asked about', async () => {
    const answers: Array<() => void> = [];
    const t = setup({
      holdAnswer: () => new Promise<void>((r) => answers.push(r)),
      answers: [true, false, true],
    });
    await t.show('a');
    const asking = t.host.confirmMainClose();
    await t.settle();
    // B becomes ready while A's question is open; the round about B is cancelled.
    await t.show('b');
    answers.shift()!();
    await t.settle();
    expect(t.asked).toEqual([['a'], ['b']]);
    answers.shift()!();
    expect(await asking).toBe(false);
    expect(t.host.closeNeeded()).toBe(true);
    // A's own check still applies: closing it asks.
    const closing = t.host.close(t.ref('a'));
    await t.settle();
    expect(t.asked).toEqual([['a'], ['b'], ['a']]);
    answers.shift()!();
    expect(await closing).toBe(true);
  });

  it('shows nothing after the page navigates, and keeps sessions loaded', async () => {
    const t = setup();
    t.host.setRect({ x: 0, y: 0, width: 800, height: 600 });
    await t.show('a');
    t.host.pageNavigated();
    expect(t.wbOf('a').attached).toBe(false);
    expect(t.wbOf('a').disposed).toBe(false);
    expect(t.lastState().shown).toBeNull();
  });

  it('hides every live view after capture, keeps new bounds, and restores focus after visibility', async () => {
    const t = setup();
    t.host.setRect({ x: 10, y: 20, width: 400, height: 300 });
    await t.show('a');
    await t.host.snapshot();
    t.host.setOverlayHidden(true);
    expect(t.wbOf('a').bounds).toBeNull();
    expect(t.lastState().visible).toBe(false);
    t.host.setRect({ x: 30, y: 40, width: 500, height: 300 });
    expect(t.wbOf('a').bounds).toBeNull();
    t.log.length = 0;
    t.host.setOverlayHidden(false);
    expect(t.wbOf('a').bounds).toEqual({ x: 30, y: 40, width: 500, height: 300 });
    expect(t.log).toContain('restore-focus a');
    expect(t.lastState().visible).toBe(true);
    t.host.setOverlayHidden(false);
    expect(t.log.filter((l) => l === 'restore-focus a')).toHaveLength(1);
  });

  it('accepts page focus only outside capture and hide, and only on the attached Hub page', async () => {
    const t = setup();
    t.host.setRect({ x: 0, y: 0, width: 400, height: 300 });
    await t.show('a');
    t.host.confirmPageFocus();
    expect(t.log.filter((l) => l === 'page-focus a')).toHaveLength(1);
    let finish!: (parts: []) => void;
    t.wbOf('a').snapshot = () =>
      new Promise((resolve) => {
        finish = resolve;
      });
    const capture = t.host.snapshot();
    t.host.confirmPageFocus();
    finish([]);
    await capture;
    t.host.setOverlayHidden(true);
    t.host.confirmPageFocus();
    expect(t.log.filter((l) => l === 'page-focus a')).toHaveLength(1);
    t.host.setOverlayHidden(false);
    t.host.confirmPageFocus();
    expect(t.log.filter((l) => l === 'page-focus a')).toHaveLength(2);
    t.host.pageNavigated();
    t.host.confirmPageFocus();
    expect(t.log.filter((l) => l === 'page-focus a')).toHaveLength(2);
  });

  it('gives a bug report the workbench stills without holding it', async () => {
    const t = setup();
    t.host.setRect({ x: 10, y: 20, width: 400, height: 300 });
    await t.show('a');
    const parts = await t.host.stills();
    expect(parts).toHaveLength(1);
    expect(parts[0]).toMatchObject({ x: 10, y: 20, dataUrl: 'data:x' });
    // No hold: page focus and shortcuts still go to the workbench.
    expect(t.host.shortcutsBlocked()).toBe(false);
    t.host.confirmPageFocus();
    expect(t.log).toContain('page-focus a');
    // While an overlay hides the workbench, the page paints its own stills.
    await t.host.snapshot();
    t.host.setOverlayHidden(true);
    expect(await t.host.stills()).toEqual([]);
  });

  it('does not restore focus across session changes or when the Code view leaves', async () => {
    const t = setup();
    t.host.setRect({ x: 0, y: 0, width: 400, height: 300 });
    await t.show('a');
    await t.host.snapshot();
    t.host.setOverlayHidden(true);
    await t.show('b');
    t.host.setOverlayHidden(false);
    expect(t.log).not.toContain('restore-focus a');
    expect(t.log).not.toContain('restore-focus b');
    await t.host.snapshot();
    t.host.setOverlayHidden(true);
    t.host.setRect(null);
    t.host.setOverlayHidden(false);
    expect(t.wbOf('b').bounds).toBeNull();
    expect(t.log).not.toContain('restore-focus b');
  });

  it('drops a late snapshot after a session switch or navigation', async () => {
    const t = setup();
    t.host.setRect({ x: 0, y: 0, width: 400, height: 300 });
    await t.show('a');
    let resolve!: (
      value: Array<{ x: number; y: number; width: number; height: number; dataUrl: string }>,
    ) => void;
    t.wbOf('a').snapshot = () =>
      new Promise((r) => {
        resolve = r;
      });
    const pending = t.host.snapshot();
    await t.show('b');
    resolve([{ x: 0, y: 0, width: 400, height: 300, dataUrl: 'data:old-session' }]);
    expect(await pending).toEqual([]);
    t.host.pageNavigated();
    expect(await t.host.snapshot()).toEqual([]);
    t.host.setOverlayHidden(false);
    expect(t.log).not.toContain('restore-focus a');
  });

  it.each([
    { width: 0, height: 300 },
    { width: 400, height: 0 },
  ])('does not capture an empty slot ($width x $height)', async (size) => {
    const t = setup();
    t.host.setRect({ x: 0, y: 0, ...size });
    await t.show('a');
    const capture = vi.spyOn(t.wbOf('a'), 'snapshot');
    expect(await t.host.snapshot()).toEqual([]);
    expect(capture).not.toHaveBeenCalled();
  });

  it('keeps a pending capture usable when divider movement changes the rectangle', async () => {
    const t = setup();
    t.page.zoom = 2;
    t.host.setRect({ x: 10, y: 20, width: 400, height: 300 });
    await t.show('a');
    let finish!: (
      parts: Array<{ x: number; y: number; width: number; height: number; dataUrl: string }>,
    ) => void;
    t.wbOf('a').snapshot = () =>
      new Promise((resolve) => {
        finish = resolve;
      });
    const capture = t.host.snapshot();
    t.host.setRect({ x: 30, y: 40, width: 500, height: 300 });
    finish([{ x: 0, y: 0, width: 800, height: 600, dataUrl: 'data:drag-still' }]);
    expect(await capture).toEqual([
      {
        x: 30,
        y: 40,
        width: 500,
        height: 300,
        dataUrl: 'data:drag-still',
        frame: { x: 30, y: 40, width: 500, height: 300 },
      },
    ]);
    t.host.setOverlayHidden(true);
    expect(t.wbOf('a').bounds).toBeNull();
    t.host.setRect({ x: 50, y: 40, width: 480, height: 300 });
    t.host.setOverlayHidden(false);
    expect(t.wbOf('a').bounds).toEqual({ x: 100, y: 80, width: 960, height: 600 });
    expect(t.log).toContain('restore-focus a');
  });

  it('drops a pending capture when the rectangle is cleared even if the same session returns', async () => {
    const t = setup();
    const bounds = { x: 0, y: 0, width: 400, height: 300 };
    t.host.setRect(bounds);
    await t.show('a');
    let finish!: (
      parts: Array<{ x: number; y: number; width: number; height: number; dataUrl: string }>,
    ) => void;
    t.wbOf('a').snapshot = () =>
      new Promise((resolve) => {
        finish = resolve;
      });
    const capture = t.host.snapshot();
    t.host.setRect(null);
    t.host.setRect(bounds);
    finish([{ ...bounds, dataUrl: 'data:stale' }]);
    expect(await capture).toEqual([]);
  });

  it('scales snapshot images back to page pixels', async () => {
    const t = setup();
    t.page.zoom = 2;
    t.host.setRect({ x: 10, y: 20, width: 400, height: 300 });
    await t.show('a');
    expect(await t.host.snapshot()).toEqual([
      {
        x: 10,
        y: 20,
        width: 100,
        height: 50,
        dataUrl: 'data:x',
        frame: { x: 10, y: 20, width: 400, height: 300 },
      },
    ]);
  });
});

describe('main window close guard', () => {
  it('holds the close for one question and closes after a yes', async () => {
    let answer!: (ok: boolean) => void;
    let unasked = true;
    const close = vi.fn();
    const guard = createMainWindowCloseGuard({
      needed: () => unasked,
      confirm: () =>
        new Promise<boolean>((r) => (answer = r)).then((ok) => {
          if (ok) unasked = false;
          return ok;
        }),
      close,
    });
    const e = { preventDefault: vi.fn() };
    guard(e);
    guard({ preventDefault: vi.fn() });
    expect(e.preventDefault).toHaveBeenCalled();
    answer(true);
    await new Promise((r) => setTimeout(r, 0));
    expect(close).toHaveBeenCalledTimes(1);
    const again = { preventDefault: vi.fn() };
    guard(again);
    expect(again.preventDefault).not.toHaveBeenCalled();
  });

  it('holds the close again when something still needs asking after a yes', async () => {
    let need = true;
    const close = vi.fn();
    const guard = createMainWindowCloseGuard({
      needed: () => need,
      confirm: async () => true,
      close,
    });
    guard({ preventDefault: vi.fn() });
    await new Promise((r) => setTimeout(r, 0));
    // Still needed: the window's close goes through the guard again instead of being let through.
    expect(close).toHaveBeenCalledTimes(1);
    const held = { preventDefault: vi.fn() };
    need = true;
    guard(held);
    expect(held.preventDefault).toHaveBeenCalled();
    need = false;
  });

  it('lets the window close at once when nothing needs asking', () => {
    const guard = createMainWindowCloseGuard({
      needed: () => false,
      confirm: async () => true,
      close: vi.fn(),
    });
    const e = { preventDefault: vi.fn() };
    guard(e);
    expect(e.preventDefault).not.toHaveBeenCalled();
  });
});

it('routes only the active hosted page and preserves Code menu ownership through overlays', async () => {
  const t = setup();
  t.host.setRect({ x: 0, y: 0, width: 800, height: 600 });
  await t.show('s1');
  const event = { preventDefault: vi.fn() };
  const key = {
    type: 'keyDown',
    code: 'KeyW',
    meta: true,
    control: false,
    alt: false,
    shift: false,
  };
  expect(t.host.activeSession()).toBe('s1');
  t.host.pageKey(event, key);
  expect(t.log.at(-1)).toBe('key s1');
  t.host.setShortcutsBlocked(true);
  expect(t.wbOf('s1').events.shortcutsAllowed?.()).toBe(false);
  t.log.length = 0;
  t.host.pageKey(event, key);
  expect(t.log).toEqual([]);
  t.host.setShortcutsBlocked(false);
  await t.host.snapshot();
  expect(t.host.shortcutsBlocked()).toBe(true);
  t.host.pageKey(event, key);
  expect(t.log).toEqual([]);
  t.host.setOverlayHidden(true);
  expect(t.host.activeSession()).toBe('s1');
  expect(t.registry.focused()?.sessionId).toBe('s1');
  t.host.setOverlayHidden(false);
  expect(t.host.shortcutsBlocked()).toBe(false);
  await t.show('s2');
  expect(t.wbOf('s1').events.shortcutsAllowed?.()).toBe(false);
  t.host.pageKey(event, key);
  expect(t.log.at(-1)).toBe('key s2');
  t.host.setRect(null);
  expect(t.host.activeSession()).toBeNull();
  expect(t.registry.focused()).toBeNull();
  t.log.length = 0;
  t.host.pageKey(event, key);
  expect(t.log).toEqual([]);
});

it('owns the main menu while Code is opening, before there is an editor to focus', async () => {
  let release!: () => void;
  const t = setup({
    holdFolder: new Map([
      [
        'opening',
        new Promise<void>((r) => {
          release = r;
        }),
      ],
    ]),
  });
  t.host.setRect({ x: 0, y: 0, width: 800, height: 600 });
  const opening = t.show('opening');
  expect(t.host.activeSession()).toBe('opening');
  expect(t.registry.readySessions()).toEqual([]);
  t.host.setRect(null);
  expect(t.host.activeSession()).toBeNull();
  release();
  await opening;
});

it.each(['Download failed', 'Checksum mismatch'])(
  'returns %s to the page, releases the failed editor and retries',
  async (message) => {
    const start = vi
      .fn()
      .mockRejectedValueOnce(new Error(message))
      .mockImplementation(async (folder: string) => instance(folder));
    const t = setup({ start });
    expect(await t.show('a')).toEqual({ ok: false, error: expect.stringContaining(message) });
    expect(t.wbOf('a').disposed).toBe(true);
    expect(await t.show('a')).toEqual({ ok: true });
    expect(t.wbOf('a').disposed).toBe(false);
    expect(start).toHaveBeenCalledTimes(2);
  },
);

it('joins the editor startup even after its hosted handle exists', async () => {
  let ready!: (value: CodeServerInstance) => void;
  const t = setup({
    start: () =>
      new Promise((resolve) => {
        ready = resolve;
      }),
  });
  const first = t.show('a');
  await t.settle();
  const finished = vi.fn();
  const second = t.show('a').then(finished);
  await t.settle();
  expect(finished).not.toHaveBeenCalled();
  ready(instance('/work/a'));
  await first;
  await second;
  expect(finished).toHaveBeenCalledWith({ ok: true });
});

describe('layout persistence at hosted closure', () => {
  it('flushes layout before disposal and stopping the server', async () => {
    const h = setup();
    await h.show('a');
    const wb = h.wbOf('a');
    wb.prepareClose = vi.fn(async () => {
      expect(wb.disposed).toBe(false);
      expect(h.stopped).toEqual([]);
    });
    await h.host.close(h.ref('a'));
    expect(wb.prepareClose).toHaveBeenCalledOnce();
    expect(wb.disposed).toBe(true);
  });

  it('never unloads the editor when the unsaved-files guard keeps it', async () => {
    const h = setup({ unsaved: new Set(['a']), keep: true });
    await h.show('a');
    const wb = h.wbOf('a');
    wb.prepareClose = vi.fn(async () => {});
    expect(await h.host.close(h.ref('a'))).toBe(false);
    expect(wb.prepareClose).not.toHaveBeenCalled();
  });

  it('flushes all layouts at main-window closure even without dirty files', async () => {
    const h = setup();
    await h.show('a');
    const wb = h.wbOf('a');
    wb.prepareClose = vi.fn(async () => {});
    expect(h.host.closeNeeded()).toBe(true);
    expect(await h.host.confirmMainClose()).toBe(true);
    expect(wb.prepareClose).toHaveBeenCalledOnce();
    expect(h.host.closeNeeded()).toBe(false);
  });
});

it('acknowledges layout preparation when there is no unsaved-files guard to ask', async () => {
  const h = setup();
  h.host.createHandle({ ...h.ref('starting'), hub: 'remote', folder: '/work/starting' });
  const wb = h.wbOf('starting');
  wb.prepareClose = vi.fn(async () => {});
  expect(h.host.closeNeeded()).toBe(true);
  expect(await h.host.confirmMainClose()).toBe(true);
  expect(h.host.closeNeeded()).toBe(false);
});

it('prepares every hosted layout once after application quit or update approval', async () => {
  const h = setup();
  await h.show('a');
  await h.show('b');
  const a = h.wbOf('a');
  const b = h.wbOf('b');
  a.prepareClose = vi.fn(async () => {
    expect(h.stopped).toEqual([]);
  });
  b.prepareClose = vi.fn(async () => {
    expect(h.stopped).toEqual([]);
  });
  await Promise.all([h.host.prepareQuit(), h.host.prepareQuit()]);
  expect(h.host.closeNeeded()).toBe(false);
  expect(await h.host.confirmMainClose()).toBe(true);
  expect(a.prepareClose).toHaveBeenCalledOnce();
  expect(b.prepareClose).toHaveBeenCalledOnce();
  expect(await h.show('c')).toEqual({ ok: false, error: expect.stringContaining('closing') });
});
