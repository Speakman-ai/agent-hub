import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  __resetBrowserRegistryForTests,
  browserToolOpsInFlight,
  getBrowserSession,
  launchCustomBrowserSession,
  pickBrowserSessionToEvict,
  subscribeBrowserSessionPageChanged,
  subscribeBrowserToolOpActivity,
} from './browser.js';
import net from 'node:net';
import {
  applyScriptBrowserSpawnEnv,
  closeScriptBrowser,
  ensureScriptBrowser,
  openDevToolsProxy,
  type DevToolsProxyHooks,
  scriptBrowserPromptParagraph,
  type ScriptBrowserContext,
  type ScriptBrowserDeps,
  type ScriptBrowserLaunchOptions,
  type ScriptBrowserPage,
} from './script-browser.js';
import { __setBrowserIdleMsForTests } from './browser-host-policy.js';
import {
  __resetBrowserScreencastForTests,
  attachBrowserScreencastViewer,
  type ScreencastState,
} from './browser-screencast.js';

type Handler = (arg: never) => void;
const call = (h: Handler, arg?: unknown) => (h as (a: unknown) => void)(arg);

class FakePage implements ScriptBrowserPage {
  closed = false;
  readonly frame = {};
  private readonly handlers = new Map<string, Handler[]>();
  constructor(public href: string) {}
  url(): string {
    return this.href;
  }
  isClosed(): boolean {
    return this.closed;
  }
  mainFrame(): unknown {
    return this.frame;
  }
  on(event: string, handler: Handler): this {
    this.handlers.set(event, [...(this.handlers.get(event) ?? []), handler]);
    return this;
  }
  emit(event: string, arg?: unknown): void {
    for (const h of this.handlers.get(event) ?? []) call(h, arg);
  }
  navigate(href: string): void {
    this.href = href;
    this.emit('framenavigated', this.frame);
  }
  close(): void {
    this.closed = true;
    this.emit('close');
  }
}

class FakeContext implements ScriptBrowserContext {
  readonly open: FakePage[] = [new FakePage('about:blank')];
  closeCalls = 0;
  private readonly handlers = new Map<string, Handler[]>();
  pages(): ScriptBrowserPage[] {
    return this.open.filter((p) => !p.closed);
  }
  on(event: string, handler: Handler): this {
    this.handlers.set(event, [...(this.handlers.get(event) ?? []), handler]);
    return this;
  }
  emit(event: string, arg?: unknown): void {
    for (const h of this.handlers.get(event) ?? []) call(h, arg);
  }
  /** What Chromium does when the script opens a page in any context. */
  scriptOpens(href: string): FakePage {
    const page = new FakePage(href);
    this.open.push(page);
    this.emit('page', page);
    return page;
  }
  async close(): Promise<void> {
    this.closeCalls++;
    this.emit('close');
  }
}

function fakeDeps(over: Partial<ScriptBrowserDeps> = {}) {
  const context = new FakeContext();
  const launchPersistentContext = vi.fn(
    async (_dir: string, _opts: ScriptBrowserLaunchOptions): Promise<ScriptBrowserContext> =>
      context,
  );
  const removeUserDataDir = vi.fn(async () => {});
  // Stands in for the loopback proxy; the test plays the script's connections.
  const proxy = { hooks: null as DevToolsProxyHooks | null, target: 0, closed: 0 };
  const deps: ScriptBrowserDeps = {
    launchPersistentContext,
    readDevToolsPort: async () => 43363,
    makeUserDataDir: async () => '/tmp/fake-script-browser',
    removeUserDataDir,
    resolveExecutablePath: async () => '/fake/chromium',
    openProxy: async (target, hooks) => {
      proxy.target = target;
      proxy.hooks = hooks;
      return {
        port: 50001,
        close: async () => {
          proxy.closed++;
        },
      };
    },
    ...over,
  };
  return { deps, context, launchPersistentContext, removeUserDataDir, proxy };
}

const pageOf = (id: string) => getBrowserSession(id)?.page as FakePage | undefined;

describe('ensureScriptBrowser', () => {
  beforeEach(() => __resetBrowserRegistryForTests());
  afterEach(() => __resetBrowserRegistryForTests());

  it('launches a persistent Chromium with DevTools on loopback and no default viewport', async () => {
    const { deps, launchPersistentContext } = fakeDeps();
    const handle = await ensureScriptBrowser('chat-1', deps);

    expect(handle).toEqual({ cdpUrl: 'http://127.0.0.1:50001', started: true });
    const [dir, opts] = launchPersistentContext.mock.calls[0];
    expect(dir).toBe('/tmp/fake-script-browser');
    expect(opts.args).toContain('--remote-debugging-address=127.0.0.1');
    expect(opts.args).toContain('--remote-debugging-port=0');
    expect(opts.viewport).toBeNull();
    expect(opts.headless).toBe(true);
    expect(getBrowserSession('script:chat-1')).toBeDefined();
  });

  it('reuses the running browser on later calls', async () => {
    const { deps, launchPersistentContext } = fakeDeps();
    await ensureScriptBrowser('chat-1', deps);
    const again = await ensureScriptBrowser('chat-1', deps);
    expect(again).toEqual({ cdpUrl: 'http://127.0.0.1:50001', started: false });
    expect(launchPersistentContext).toHaveBeenCalledTimes(1);
  });

  it('shows the page the script used last and follows it as pages open and close', async () => {
    const { deps, context } = fakeDeps();
    await ensureScriptBrowser('chat-1', deps);
    const changed: string[] = [];
    const unsub = subscribeBrowserSessionPageChanged((id) => changed.push(id));

    expect(pageOf('script:chat-1')?.url()).toBe('about:blank');
    const first = context.scriptOpens('http://localhost:4200/');
    expect(pageOf('script:chat-1')).toBe(first);
    const second = context.scriptOpens('http://localhost:4200/series/3');
    expect(pageOf('script:chat-1')).toBe(second);

    // Navigating the older page brings it back to the pane.
    first.navigate('http://localhost:4200/series/1');
    expect(pageOf('script:chat-1')).toBe(first);

    first.close();
    expect(pageOf('script:chat-1')).toBe(second);
    expect(changed).toEqual(['script:chat-1', 'script:chat-1', 'script:chat-1', 'script:chat-1']);
    unsub();
  });

  it('pulls the pane onto the script browser with a zero-length agent op per script action', async () => {
    const { deps, context } = fakeDeps();
    await ensureScriptBrowser('chat-1', deps);
    const events: string[] = [];
    const unsub = subscribeBrowserToolOpActivity((ev) => events.push(`${ev.type}:${ev.id}`));

    context.scriptOpens('http://localhost:4200/');

    expect(events).toEqual(['entered:script:chat-1', 'ended:script:chat-1']);
    expect(browserToolOpsInFlight('script:chat-1')).toBe(0);
    unsub();
  });

  it('drops the registry entry and its profile directory when the script closes Chromium', async () => {
    const { deps, context, removeUserDataDir } = fakeDeps();
    await ensureScriptBrowser('chat-1', deps);

    context.emit('close');
    await vi.waitFor(() => expect(getBrowserSession('script:chat-1')).toBeUndefined());
    await vi.waitFor(() =>
      expect(removeUserDataDir).toHaveBeenCalledWith('/tmp/fake-script-browser'),
    );
  });

  it('closes on request and starts fresh afterwards', async () => {
    const { deps, context, launchPersistentContext } = fakeDeps();
    await ensureScriptBrowser('chat-1', deps);

    expect(await closeScriptBrowser('chat-1')).toBe(true);
    expect(context.closeCalls).toBe(1);
    expect(getBrowserSession('script:chat-1')).toBeUndefined();

    const again = await ensureScriptBrowser('chat-1', deps);
    expect(again.started).toBe(true);
    expect(launchPersistentContext).toHaveBeenCalledTimes(2);
  });

  it('fails without registering anything when Chromium never reports its port', async () => {
    const { deps, context, removeUserDataDir } = fakeDeps({ readDevToolsPort: async () => null });

    await expect(ensureScriptBrowser('chat-1', deps)).rejects.toThrow(/DevTools port/);
    expect(getBrowserSession('script:chat-1')).toBeUndefined();
    expect(context.closeCalls).toBe(1);
    expect(removeUserDataDir).toHaveBeenCalled();
  });
});

describe('script browser idle close', () => {
  beforeEach(() => {
    __resetBrowserRegistryForTests();
    vi.useFakeTimers();
    __setBrowserIdleMsForTests(1_000);
  });
  afterEach(async () => {
    vi.useRealTimers();
    __setBrowserIdleMsForTests(null);
    await __resetBrowserScreencastForTests();
    __resetBrowserRegistryForTests();
  });

  it('closes after the script goes quiet even while a pane is still watching', async () => {
    const { deps, context } = fakeDeps();
    await ensureScriptBrowser('chat-1', deps);
    const states: ScreencastState[] = [];
    const detach = attachBrowserScreencastViewer('chat-1', {
      id: 'pane',
      onFrame: () => {},
      onState: (st) => states.push(st),
    });
    await vi.waitFor(() => expect(states.at(-1)?.status).toBe('live'));

    // The script runs, then disconnects; its last page stays open.
    context.scriptOpens('http://localhost:4200/series/3');
    await vi.advanceTimersByTimeAsync(900);
    expect(getBrowserSession('script:chat-1')).toBeDefined();

    await vi.advanceTimersByTimeAsync(1_500);
    expect(getBrowserSession('script:chat-1')).toBeUndefined();
    expect(context.closeCalls).toBe(1);
    detach();
  });
});

describe('script client lease', () => {
  beforeEach(() => {
    __resetBrowserRegistryForTests();
    vi.useFakeTimers();
    __setBrowserIdleMsForTests(1_000);
  });
  afterEach(() => {
    vi.useRealTimers();
    __setBrowserIdleMsForTests(null);
    __resetBrowserRegistryForTests();
  });

  it('hands out the proxy, not Chromium, and points the proxy at Chromium', async () => {
    const { deps, proxy } = fakeDeps();
    const handle = await ensureScriptBrowser('chat-1', deps);
    expect(handle.cdpUrl).toBe('http://127.0.0.1:50001');
    expect(proxy.target).toBe(43363);
  });

  it('protects a connected script from capacity eviction and idle close, then lets go', async () => {
    const { deps, proxy } = fakeDeps();
    await ensureScriptBrowser('chat-1', deps);
    expect(pickBrowserSessionToEvict()).toBe('script:chat-1');

    // The script connects and clicks around without navigating for a long time.
    proxy.hooks!.onOpen();
    expect(pickBrowserSessionToEvict()).toBeNull();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(getBrowserSession('script:chat-1')).toBeDefined();

    // It disconnects (or its process dies): normal aging resumes.
    proxy.hooks!.onClose();
    expect(pickBrowserSessionToEvict()).toBe('script:chat-1');
    await vi.advanceTimersByTimeAsync(1_500);
    expect(getBrowserSession('script:chat-1')).toBeUndefined();
    expect(proxy.closed).toBe(1);
  });

  it('stays protected until the last of several connections closes', async () => {
    const { deps, proxy } = fakeDeps();
    await ensureScriptBrowser('chat-1', deps);
    proxy.hooks!.onOpen();
    proxy.hooks!.onOpen();
    proxy.hooks!.onClose();
    expect(pickBrowserSessionToEvict()).toBeNull();
    proxy.hooks!.onClose();
    expect(pickBrowserSessionToEvict()).toBe('script:chat-1');
  });
});

describe('openDevToolsProxy', () => {
  it('relays bytes both ways and reports each connection opening and closing', async () => {
    const upstream = net.createServer((sock) => sock.on('data', (d) => sock.write(`echo:${d}`)));
    await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', () => r()));
    const target = (upstream.address() as net.AddressInfo).port;
    const events: string[] = [];
    const proxy = await openDevToolsProxy(target, {
      onOpen: () => events.push('open'),
      onClose: () => events.push('close'),
    });

    const client = net.connect(proxy.port, '127.0.0.1');
    const reply = await new Promise<string>((resolve) => {
      client.once('data', (d) => resolve(String(d)));
      client.write('ping');
    });
    expect(reply).toBe('echo:ping');
    expect(events).toEqual(['open']);

    client.destroy();
    await vi.waitFor(() => expect(events).toEqual(['open', 'close']));
    await proxy.close();
    await new Promise<void>((r) => upstream.close(() => r()));
  });
});

/** A context whose `close` event Chromium reports late, when the test says so. */
class LateCloseContext extends FakeContext {
  async close(): Promise<void> {
    this.closeCalls++;
  }
  reportClosed(): void {
    for (const p of this.pages()) (p as FakePage).close();
    this.emit('close');
  }
}

describe('a replaced script browser', () => {
  beforeEach(() => __resetBrowserRegistryForTests());
  afterEach(() => __resetBrowserRegistryForTests());

  function replacingDeps() {
    const contexts: LateCloseContext[] = [];
    const hooks: DevToolsProxyHooks[] = [];
    let port = 50000;
    const deps: ScriptBrowserDeps = {
      launchPersistentContext: async () => {
        const c = new LateCloseContext();
        contexts.push(c);
        return c;
      },
      readDevToolsPort: async () => 43363,
      makeUserDataDir: async () => '/tmp/fake-script-browser',
      removeUserDataDir: async () => {},
      resolveExecutablePath: async () => undefined,
      openProxy: async (_target, h) => {
        hooks.push(h);
        port++;
        return { port, close: async () => {} };
      },
    };
    return { deps, contexts, hooks };
  }

  it("ignores the old browser's late close, page and connection events", async () => {
    const { deps, contexts, hooks } = replacingDeps();
    await ensureScriptBrowser('chat-1', deps);
    const oldPage = contexts[0].scriptOpens('http://localhost:4200/old');
    await closeScriptBrowser('chat-1');
    const replacement = await ensureScriptBrowser('chat-1', deps);
    expect(replacement).toEqual({ cdpUrl: 'http://127.0.0.1:50002', started: true });

    const activity: string[] = [];
    const changed: string[] = [];
    const unsubA = subscribeBrowserToolOpActivity((ev) => activity.push(ev.type));
    const unsubB = subscribeBrowserSessionPageChanged((id) => changed.push(id));

    // Chromium reports the old context closed only now.
    oldPage.navigate('http://localhost:4200/late');
    contexts[0].reportClosed();
    hooks[0].onOpen();
    await new Promise((r) => setTimeout(r, 0));

    expect(getBrowserSession('script:chat-1')?.context).toBe(contexts[1]);
    expect(contexts[1].closeCalls).toBe(0);
    expect(activity).toEqual([]);
    expect(changed).toEqual([]);
    expect(pickBrowserSessionToEvict()).toBe('script:chat-1');
    const env: NodeJS.ProcessEnv = {};
    applyScriptBrowserSpawnEnv(env, { sessionId: 'chat-1', apiBase: 'http://127.0.0.1:3051' });
    expect(env.AGENT_HUB_SCRIPT_BROWSER_CDP_URL).toBe('http://127.0.0.1:50002');
    unsubA();
    unsubB();
  });

  it('does not let a stale registry close unregister the browser that replaced it', async () => {
    const launch = (tag: string) =>
      launchCustomBrowserSession('script:chat-2', async () => ({
        session: { page: undefined, context: { tag }, timeoutMs: 1000 },
        dispose: async () => {},
      }));
    const first = await launch('first');
    await first.close();
    const second = await launch('second');

    await first.close();

    expect(getBrowserSession('script:chat-2')).toBe(second);
  });
});

describe('scriptBrowserPromptParagraph', () => {
  it('tells the agent to connect over CDP instead of launching its own browser', () => {
    const text = scriptBrowserPromptParagraph();
    expect(text).toContain('script-browser.sh');
    expect(text).toContain('connectOverCDP');
    expect(text).toMatch(/do not `chromium\.launch\(\)`/);
  });
});
