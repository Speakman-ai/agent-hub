/**
 * Where the debug browser's recorded stack frames are in the session
 * worktree. Console messages, exceptions and request initiators carry frames
 * by script URL only (the recorder never turns the Debugger domain on), so
 * this looks scripts up by URL: it loads a script's text through the tab's
 * own network context, finds its `sourceMappingURL` and hands it to a
 * source resolver (debug-browser-sources.ts), the same one the debugger
 * uses, which loads, caches and applies the map and checks every path stays
 * inside the worktree.
 *
 * One mapper per window, one resolver per tab, replaced when the tab's main
 * document changes. Only scripts on a loopback origin or on the tab's own
 * origin are loaded: a third-party script's frame keeps its URL. Nothing here
 * runs while recording; mapping starts when someone reads.
 */
import { createHash } from 'crypto';
import {
  createSourceResolver,
  loadThroughPage,
  SOURCE_MAP_MAX_BYTES,
  type SourceResolver,
} from './debug-browser-sources.js';
import { resolveWorktreePath, type WorktreePathResult } from './code-mode-worktree-path.js';
import {
  mapRecordFrames,
  type FrameLocator,
  type FrameMapOptions,
  type FrameMapResult,
} from '../shared/utils/devtoolsFrames.js';
import type { CaptureRecord } from '../shared/utils/devtoolsCapture.js';
import { webOriginOf } from '../shared/utils/devtoolsTool.js';

/** Scripts remembered per tab before its state starts over. */
const MAX_SCRIPTS_PER_TAB = 500;
/** Script loads at once per tab. */
const LOAD_CONCURRENCY = 4;
/**
 * How long a finished check of a script's content stands before a read
 * checks again. Reads in that window reuse it, so a check slower than a
 * read's budget is finished once and then used, instead of started again by
 * every read that gave up waiting for it.
 */
export const SCRIPT_CHECK_FRESH_MS = 2000;
/**
 * How long a read waits for a re-check of a script it already has a map
 * for. Past this it uses that map, and `onScriptChanged` reports a change the
 * check finds later, so a slow dev server never leaves a read unmapped.
 */
export const SCRIPT_RECHECK_WAIT_MS = 300;

export interface FrameMapperCapture {
  command(tabId: number, method: string, params?: object): Promise<any>;
  /** The navigation buffer's latest id tells a new document from the old one. */
  query(tabId: number, buffer: 'navigations', q: object, as: 'human'): { lastId: number } | null;
}

export interface FrameMapperDeps {
  capture: FrameMapperCapture;
  /** The session's worktree on this machine; null maps nothing. */
  worktree(): string | null;
  /** The tab's page URL (or document origin), whose scripts may be loaded. */
  tabUrl(tabId: number): string | null;
  resolvePath?: (worktree: string, requested: string) => Promise<WorktreePathResult>;
  /** A script's text; through the tab's page by default. */
  loadText?: (tabId: number, url: string, maxBytes: number) => Promise<string | null>;
  maxBytes?: number;
  now?: () => number;
  /** A re-check found new content for a script of the tab: what was shown may be stale. */
  onScriptChanged?(tabId: number): void;
  log?(message: string): void;
}

/**
 * The map URL a script names in its last `sourceMappingURL` comment, or ''
 * when it names none. Only the end of the text is searched: the comment is
 * the last line of a script, and a string in the middle that looks like one
 * is not it.
 */
export function sourceMappingUrlOf(text: string): string {
  // A data: URL map can be long; look at a generous tail.
  const tail = text.length > 4_000_000 ? text.slice(-4_000_000) : text;
  const re = /\/\/[#@][ \t]*sourceMappingURL=[ \t]*(\S+)[ \t]*$/gm;
  let last = '';
  for (let m = re.exec(tail); m; m = re.exec(tail)) last = m[1];
  if (!last) {
    // A CSS-style block comment, as some tools emit for scripts too.
    const block = /\/\*[#@][ \t]*sourceMappingURL=[ \t]*(\S+?)[ \t]*\*\/\s*$/.exec(tail);
    if (block) last = block[1];
  }
  return last;
}

function isLoopbackUrl(url: string): boolean {
  try {
    const h = new URL(url).hostname.toLowerCase().replace(/^\[|\]$/g, '');
    return h === 'localhost' || h.endsWith('.localhost') || h === '::1' || /^127\./.test(h);
  } catch {
    return false;
  }
}

/** The content check of one script URL, shared by every read of the tab. */
interface ScriptCheck {
  /** Content hash registered with the resolver; null when it could not be read. */
  hash: string | null;
  /** When the last check finished; null before the first one has. */
  checkedAt: number | null;
  /** The check running now, which every read joins. */
  inflight: Promise<boolean> | null;
}

interface TabFrames {
  mark: number;
  resolver: SourceResolver;
  /** By script URL: what was last learned of its content. */
  scripts: Map<string, ScriptCheck>;
  running: number;
  queue: Array<() => void>;
}

export function createFrameMapper(deps: FrameMapperDeps) {
  const log = deps.log ?? (() => {});
  const maxBytes = deps.maxBytes ?? SOURCE_MAP_MAX_BYTES;
  const resolvePath = deps.resolvePath ?? resolveWorktreePath;
  const now = deps.now ?? (() => Date.now());
  const loadText =
    deps.loadText ??
    ((tabId: number, url: string, max: number) =>
      loadThroughPage((method, params) => deps.capture.command(tabId, method, params), url, max));
  const tabs = new Map<number, TabFrames>();

  const navMark = (tabId: number) =>
    deps.capture.query(tabId, 'navigations', {}, 'human')?.lastId ?? 0;

  function tabState(tabId: number): TabFrames {
    const mark = navMark(tabId);
    const known = tabs.get(tabId);
    if (known && known.mark === mark) return known;
    const t: TabFrames = {
      mark,
      resolver: createSourceResolver({
        loadMap: (url, max) =>
          isAllowed(tabId, url) ? loadText(tabId, url, max) : Promise.resolve(null),
        resolveInWorktree: async (c) => {
          const root = deps.worktree();
          if (!root) return null;
          const r = await resolvePath(root, c.path);
          return r.ok ? r.relative : null;
        },
        log,
        maxMapBytes: maxBytes,
        now,
      }),
      scripts: new Map(),
      running: 0,
      queue: [],
    };
    tabs.set(tabId, t);
    return t;
  }

  /** Loopback, or the tab's own origin: anything else is a site the page merely used. */
  function isAllowed(tabId: number, url: string): boolean {
    const origin = webOriginOf(url);
    if (!origin) return false;
    if (isLoopbackUrl(url)) return true;
    const page = deps.tabUrl(tabId);
    return !!page && webOriginOf(page) === origin;
  }

  async function limited<T>(t: TabFrames, fn: () => Promise<T>): Promise<T> {
    if (t.running >= LOAD_CONCURRENCY) await new Promise<void>((r) => t.queue.push(r));
    t.running++;
    try {
      return await fn();
    } finally {
      t.running--;
      t.queue.shift()?.();
    }
  }

  /**
   * Make sure the resolver holds `url` as the page serves it now. A script
   * can change at the same URL without a navigation (a bundle rebuilt in
   * place), so its text is loaded again and compared by hash: the same
   * content keeps the parsed map, new content replaces the script and drops
   * its map. The check belongs to the URL, not to a read: reads join one
   * that is running and reuse one that finished in the last
   * SCRIPT_CHECK_FRESH_MS, so a read that gave up waiting never restarts it.
   * A re-check of a script that already has a map holds a read up for at
   * most SCRIPT_RECHECK_WAIT_MS; a change it finds later is reported.
   */
  function ensureScript(t: TabFrames, tabId: number, url: string): Promise<boolean> {
    let st = t.scripts.get(url);
    if (st) {
      // Most recently used last, so trimming drops the scripts no read named for longest.
      t.scripts.delete(url);
      t.scripts.set(url, st);
    } else {
      st = { hash: null, checkedAt: null, inflight: null };
      t.scripts.set(url, st);
      trim(t);
    }
    if (!st.inflight) {
      if (st.checkedAt !== null && now() - st.checkedAt < SCRIPT_CHECK_FRESH_MS) {
        return Promise.resolve(st.hash !== null);
      }
      st.inflight = check(t, tabId, url, st);
    }
    // With a map in hand, a slow re-check does not hold the read up.
    if (st.hash !== null && t.resolver.script(url)) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      return Promise.race([
        st.inflight,
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(true), SCRIPT_RECHECK_WAIT_MS);
        }),
      ]).finally(() => clearTimeout(timer));
    }
    return st.inflight;
  }

  /** Keep at most MAX_SCRIPTS_PER_TAB scripts; a running check is never dropped. */
  function trim(t: TabFrames): void {
    for (const [url, st] of t.scripts) {
      if (t.scripts.size <= MAX_SCRIPTS_PER_TAB) break;
      if (st.inflight) continue;
      t.scripts.delete(url);
      t.resolver.forget(url);
    }
  }

  function check(t: TabFrames, tabId: number, url: string, st: ScriptCheck): Promise<boolean> {
    return (async () => {
      const text = await limited(t, () => loadText(tabId, url, maxBytes)).catch((err: unknown) => {
        log(`[frames] loading ${url} failed: ${(err as Error)?.message ?? err}`);
        return null;
      });
      if (text === null) {
        // What cannot be read is not mapped; a read after the window tries again.
        st.hash = null;
        return false;
      }
      const hash = createHash('sha1').update(text).digest('hex');
      if (st.hash !== hash || !t.resolver.script(url)) {
        const replaced = st.hash !== null;
        t.resolver.addScript({
          scriptId: url,
          url,
          sourceMapURL: sourceMappingUrlOf(text),
          hash,
          startLine: 0,
          startColumn: 0,
          executionContextId: null,
        });
        st.hash = hash;
        if (replaced && tabs.get(tabId) === t) deps.onScriptChanged?.(tabId);
      }
      return true;
    })().finally(() => {
      st.checkedAt = now();
      st.inflight = null;
    });
  }

  /** A lookup for one read of the tab. */
  function locator(tabId: number): FrameLocator {
    const t = tabState(tabId);
    return async (url, line, column) => {
      if (!deps.worktree() || !isAllowed(tabId, url)) return null;
      if (!(await ensureScript(t, tabId, url))) return null;
      const o = await t.resolver.originalLocation(url, line - 1, Math.max(0, column - 1));
      if (!o) return null;
      return {
        path: o.path,
        line: o.line + 1,
        column: o.column + 1,
        name: o.name,
        library: o.library,
      };
    };
  }

  return {
    locator,
    /** `records` with their frames mapped to the worktree, within `opts.budgetMs`. */
    map<T extends CaptureRecord>(
      tabId: number,
      records: readonly T[],
      opts?: FrameMapOptions,
    ): Promise<FrameMapResult<T>> {
      return mapRecordFrames(records, locator(tabId), opts);
    },
    tabClosed(tabId: number): void {
      tabs.delete(tabId);
    },
    dispose(): void {
      tabs.clear();
    },
  };
}

export type FrameMapper = ReturnType<typeof createFrameMapper>;
