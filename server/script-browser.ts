/**
 * The script browser: a per-session Chromium the agent's own Playwright
 * scripts connect to (`chromium.connectOverCDP`) instead of launching a
 * private headless one, so the human watches the script run live in the
 * Agent browser pane.
 *
 * The Hub launches a persistent context with a loopback-only DevTools port
 * and holds its own Playwright client on it. Pages the script opens, in the
 * default context or in contexts it creates, show up in that client too
 * (Playwright files unknown contexts' pages under the default context), so
 * the screencast feed can stream whichever page the script used last.
 *
 * It adds no capability: the agent can launch any Chromium it likes from
 * Bash. It only makes that Chromium visible. The DevTools port is reachable
 * by local processes on the Hub host, the same processes that could already
 * read this session's worktree.
 *
 * Registered under `script:<chatId>` in the browser registry, so it shares
 * the host's concurrency cap, idle close and shutdown with the agent's other
 * browsers. The script's own activity (pages opening, navigating, closing)
 * keeps it open and pulls the pane onto it.
 */
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  bumpBrowserSessionActivity,
  closeBrowserSession,
  DEFAULT_CHROMIUM_ARGS,
  DEFAULT_TIMEOUT_MS,
  describeChromiumLaunchEnv,
  getBrowserSession,
  holdBrowserSessionOpen,
  incrementBrowserToolOpEntered,
  launchCustomBrowserSession,
  notifyBrowserSessionPageChanged,
  notifyBrowserToolOpEnded,
  resolveDefaultChromiumPath,
} from './browser.js';
import { scriptBrowserRegistryId } from './browser-screencast-target.js';

/** The slice of a Playwright Page the script browser uses. */
export interface ScriptBrowserPage {
  url(): string;
  isClosed?: () => boolean;
  mainFrame?: () => unknown;
  /** `close` (no argument) and `framenavigated` (the frame). */
  on(event: string, handler: (arg: never) => void): unknown;
}

/** The slice of a Playwright persistent BrowserContext the script browser uses. */
export interface ScriptBrowserContext {
  pages(): ScriptBrowserPage[];
  /** `page` (the new page) and `close` (no argument). */
  on(event: string, handler: (arg: never) => void): unknown;
  close(): Promise<void>;
  newCDPSession?: (page: unknown) => Promise<unknown>;
}

export interface ScriptBrowserLaunchOptions {
  headless: boolean;
  executablePath?: string;
  args: string[];
  viewport: null;
}

export interface ScriptBrowserDeps {
  launchPersistentContext: (
    userDataDir: string,
    opts: ScriptBrowserLaunchOptions,
  ) => Promise<ScriptBrowserContext>;
  /** Port Chromium bound for DevTools, or null when it never said. */
  readDevToolsPort: (userDataDir: string) => Promise<number | null>;
  makeUserDataDir: () => Promise<string>;
  removeUserDataDir: (dir: string) => Promise<void>;
  resolveExecutablePath: () => Promise<string | undefined>;
  /** Loopback proxy in front of Chromium's DevTools port (see {@link openDevToolsProxy}). */
  openProxy?: (targetPort: number, hooks: DevToolsProxyHooks) => Promise<DevToolsProxy>;
}

export interface DevToolsProxyHooks {
  /** A client connected (the script, or its `/json/version` lookup). */
  onOpen: () => void;
  /** That client's connection ended, however it ended. */
  onClose: () => void;
}

export interface DevToolsProxy {
  port: number;
  close: () => Promise<void>;
}

/**
 * A loopback TCP proxy to Chromium's DevTools port. The script's connection
 * goes through it, so the Hub knows exactly while a script is connected: the
 * WebSocket a `connectOverCDP` client holds lasts until it disconnects or its
 * process dies. Chromium builds the WebSocket URL it hands out from the Host
 * header, so the client's follow-up connection comes back through here too.
 */
export function openDevToolsProxy(
  targetPort: number,
  hooks: DevToolsProxyHooks,
): Promise<DevToolsProxy> {
  const sockets = new Set<net.Socket>();
  const server = net.createServer((client) => {
    sockets.add(client);
    hooks.onOpen();
    const upstream = net.connect(targetPort, '127.0.0.1');
    sockets.add(upstream);
    let closed = false;
    const end = () => {
      if (closed) return;
      closed = true;
      client.destroy();
      upstream.destroy();
      sockets.delete(client);
      sockets.delete(upstream);
      hooks.onClose();
    };
    client.on('error', end).on('close', end);
    upstream.on('error', end).on('close', end);
    client.pipe(upstream);
    upstream.pipe(client);
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      resolve({
        port,
        close: () =>
          new Promise<void>((done) => {
            for (const sock of sockets) sock.destroy();
            server.close(() => done());
          }),
      });
    });
  });
}

export interface ScriptBrowserHandle {
  /** Pass to `chromium.connectOverCDP(...)`. */
  cdpUrl: string;
  /** False when the browser was already running. */
  started: boolean;
}

const DEVTOOLS_PORT_WAIT_MS = 10_000;
const DEVTOOLS_PORT_POLL_MS = 50;

async function readDevToolsPortFromDir(userDataDir: string): Promise<number | null> {
  const deadline = Date.now() + DEVTOOLS_PORT_WAIT_MS;
  while (Date.now() < deadline) {
    try {
      const first = (await readFile(path.join(userDataDir, 'DevToolsActivePort'), 'utf8')).split(
        '\n',
      )[0];
      const port = Number(first);
      if (Number.isInteger(port) && port > 0) return port;
    } catch {
      /* not written yet */
    }
    await new Promise((r) => setTimeout(r, DEVTOOLS_PORT_POLL_MS));
  }
  return null;
}

export const defaultScriptBrowserDeps: ScriptBrowserDeps = {
  launchPersistentContext: async (userDataDir, opts) => {
    const pw = (await import('playwright')) as unknown as {
      chromium: {
        launchPersistentContext: (
          dir: string,
          o: ScriptBrowserLaunchOptions,
        ) => Promise<ScriptBrowserContext>;
      };
    };
    return pw.chromium.launchPersistentContext(userDataDir, opts);
  },
  readDevToolsPort: readDevToolsPortFromDir,
  makeUserDataDir: () => mkdtemp(path.join(tmpdir(), 'agent-hub-script-browser-')),
  removeUserDataDir: (dir) => rm(dir, { recursive: true, force: true }),
  resolveExecutablePath: resolveDefaultChromiumPath,
};

/** Chromium flags for the script browser: the agent browser's, plus DevTools on loopback. */
export function scriptBrowserChromiumArgs(): string[] {
  return [
    ...DEFAULT_CHROMIUM_ARGS,
    '--remote-debugging-address=127.0.0.1',
    '--remote-debugging-port=0',
  ];
}

/**
 * One launched script browser. Every callback it sets up (context close,
 * page activity, its CDP address) checks it is still the browser registered
 * under its id: a teardown that finishes after a replacement registered must
 * never act on the replacement.
 */
interface ScriptBrowserInstance {
  context: ScriptBrowserContext;
  cdpUrl: string;
}

const instances = new Map<string, ScriptBrowserInstance>();

function isRegistered(id: string, context: ScriptBrowserContext): boolean {
  return getBrowserSession(id)?.context === context;
}

/** The registered browser's instance under `id`, if the registry still holds it. */
function currentInstance(id: string): ScriptBrowserInstance | undefined {
  const inst = instances.get(id);
  return inst && isRegistered(id, inst.context) ? inst : undefined;
}

/**
 * The pages the script has open, most recently used last. The pane shows
 * the last one; when it closes, the one before it.
 */
class PageTracker {
  private readonly order: ScriptBrowserPage[] = [];

  constructor(
    private readonly registryId: string,
    private readonly context: ScriptBrowserContext,
  ) {
    for (const p of context.pages()) this.watch(p, false);
    context.on('page', (p: ScriptBrowserPage) => this.watch(p, true));
  }

  active(): ScriptBrowserPage | undefined {
    for (let i = this.order.length - 1; i >= 0; i--) {
      const p = this.order[i];
      if (!p.isClosed?.()) return p;
    }
    return undefined;
  }

  private watch(page: ScriptBrowserPage, announce: boolean): void {
    this.order.push(page);
    page.on('close', () => {
      const i = this.order.indexOf(page);
      if (i < 0) return;
      const wasActive = i === this.order.length - 1;
      this.order.splice(i, 1);
      this.onActivity(wasActive);
    });
    page.on('framenavigated', (frame: unknown) => {
      if (page.mainFrame && frame !== page.mainFrame()) return;
      const wasActive = this.active() === page;
      const i = this.order.indexOf(page);
      if (i >= 0 && i !== this.order.length - 1) {
        this.order.splice(i, 1);
        this.order.push(page);
      }
      this.onActivity(!wasActive);
    });
    if (announce) this.onActivity(true);
  }

  /**
   * The script did something: keep the browser open, and pull the pane onto
   * this surface with a zero-length agent op (the pane follows the surface
   * an agent op last ran on).
   */
  private onActivity(pageChanged: boolean): void {
    if (!isRegistered(this.registryId, this.context)) return;
    if (pageChanged) notifyBrowserSessionPageChanged(this.registryId);
    incrementBrowserToolOpEntered(this.registryId);
    notifyBrowserToolOpEnded(this.registryId);
    bumpBrowserSessionActivity(this.registryId);
  }
}

/**
 * Keeps the browser out of idle close and capacity eviction while any script
 * client is connected through the proxy, and lets it age normally once the
 * last one is gone, whatever the script did or did not do in between.
 */
class ScriptClientLease {
  private connected = 0;
  private release: (() => void) | null = null;

  constructor(
    private readonly registryId: string,
    /** Whether this lease's browser is still the one registered under the id. */
    private readonly isCurrent: () => boolean,
  ) {}

  readonly hooks: DevToolsProxyHooks = {
    onOpen: () => {
      this.connected++;
      if (this.isCurrent()) this.release ??= holdBrowserSessionOpen(this.registryId);
    },
    onClose: () => {
      this.connected = Math.max(0, this.connected - 1);
      if (this.connected > 0) return;
      const release = this.release;
      this.release = null;
      release?.();
    },
  };

  reset(): void {
    this.connected = 0;
    const release = this.release;
    this.release = null;
    release?.();
  }
}

/**
 * Start (or reuse) the script browser for `chatSessionId` and return its
 * DevTools address. Throws when Chromium cannot start or never reports its
 * port.
 */
export async function ensureScriptBrowser(
  chatSessionId: string,
  deps: ScriptBrowserDeps = defaultScriptBrowserDeps,
): Promise<ScriptBrowserHandle> {
  const id = scriptBrowserRegistryId(chatSessionId);
  const known = currentInstance(id);
  if (known) {
    bumpBrowserSessionActivity(id);
    return { cdpUrl: known.cdpUrl, started: false };
  }
  let started = false;
  const session = await launchCustomBrowserSession(id, async () => {
    started = true;
    const executablePath = await deps.resolveExecutablePath();
    const userDataDir = await deps.makeUserDataDir();
    let context: ScriptBrowserContext | undefined;
    let proxy: DevToolsProxy | undefined;
    let instance: ScriptBrowserInstance | undefined;
    const lease = new ScriptClientLease(id, () => !!instance && isRegistered(id, instance.context));
    try {
      context = await deps.launchPersistentContext(userDataDir, {
        headless: true,
        executablePath,
        args: scriptBrowserChromiumArgs(),
        // The script sets its own viewport per context; a default here would
        // override it on every page the Hub's client attaches to.
        viewport: null,
      });
      const port = await deps.readDevToolsPort(userDataDir);
      if (!port) throw new Error('Chromium did not report a DevTools port');
      proxy = await (deps.openProxy ?? openDevToolsProxy)(port, lease.hooks);
      instance = { context, cdpUrl: `http://127.0.0.1:${proxy.port}` };
    } catch (err) {
      await proxy?.close().catch(() => {});
      await context?.close().catch(() => {});
      await deps.removeUserDataDir(userDataDir).catch(() => {});
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(
        `Script browser failed to start: ${msg}. ${describeChromiumLaunchEnv(executablePath)}`,
      );
    }
    const ctx = context;
    const liveProxy = proxy as DevToolsProxy;
    const own = instance as ScriptBrowserInstance;
    instances.set(id, own);
    const tracker = new PageTracker(id, ctx);
    // The script may close Chromium itself (Browser.close over CDP). Only
    // while this browser is the registered one: its close event can land
    // after a replacement took the id.
    ctx.on('close', () => {
      if (isRegistered(id, ctx)) void closeBrowserSession(id).catch(() => {});
    });
    return {
      session: {
        get page() {
          return tracker.active();
        },
        context: ctx,
        timeoutMs: DEFAULT_TIMEOUT_MS,
      },
      dispose: async () => {
        if (instances.get(id) === own) instances.delete(id);
        await liveProxy.close().catch(() => {});
        lease.reset();
        await ctx.close().catch(() => {});
        await deps.removeUserDataDir(userDataDir).catch(() => {});
      },
    };
  });
  const inst = instances.get(id);
  if (!inst || inst.context !== session.context || !isRegistered(id, inst.context)) {
    throw new Error('Script browser closed while starting');
  }
  return { cdpUrl: inst.cdpUrl, started };
}

/**
 * Spawn env for a session whose agent has the browser tools on.
 * `AGENT_HUB_SCRIPT_BROWSER_ENDPOINT` is the REST address that starts (or
 * reuses) the browser and returns its DevTools URL; a spawn does not start
 * Chromium itself, since most turns never run a script. When the browser is
 * already running, `AGENT_HUB_SCRIPT_BROWSER_CDP_URL` carries its address so
 * a script can connect without the extra call.
 */
export function applyScriptBrowserSpawnEnv(
  env: NodeJS.ProcessEnv,
  opts: { sessionId: string; apiBase: string },
): void {
  env.AGENT_HUB_SCRIPT_BROWSER_ENDPOINT = `${opts.apiBase.replace(/\/+$/, '')}/api/sessions/${encodeURIComponent(opts.sessionId)}/script-browser`;
  const id = scriptBrowserRegistryId(opts.sessionId);
  const live = currentInstance(id)?.cdpUrl;
  if (live) env.AGENT_HUB_SCRIPT_BROWSER_CDP_URL = live;
  else delete env.AGENT_HUB_SCRIPT_BROWSER_CDP_URL;
}

/** Close the session's script browser, if it has one. */
export function closeScriptBrowser(chatSessionId: string): Promise<boolean> {
  return closeBrowserSession(scriptBrowserRegistryId(chatSessionId));
}

/**
 * Prompt paragraph for agents with the browser tools on. Appended to the
 * browser section, not a section of its own.
 */
export function scriptBrowserPromptParagraph(): string {
  return `\n\n**Playwright scripts run in a browser the human can watch.** When you write a Playwright script (a repro loop, a scripted walkthrough), do not \`chromium.launch()\` a private headless browser. Run \`script-browser.sh\` (on PATH; it POSTs to \`$AGENT_HUB_SCRIPT_BROWSER_ENDPOINT\`) to get this session's script browser address, then connect to it: \`const browser = await chromium.connectOverCDP(process.env.CDP_URL)\` with \`CDP_URL=$(script-browser.sh)\`, and create your context and pages as usual. The human watches it live in the **Agent browser** pane (badge \`script\`). \`browser.close()\` only disconnects you. If \`script-browser.sh\` fails, fall back to \`launch()\`. Never put passwords on the command line or in the script; read them from the environment or an \`agenthub:credential-request\`.`;
}
