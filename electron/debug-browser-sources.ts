/**
 * Maps between what a debug browser tab runs (script URL, line, column) and
 * the files of the session worktree, through the scripts' source maps.
 * Standalone so the debugger, console stacks and network initiators can all
 * use it.
 *
 * One resolver per tab: `addScript` is fed from `Debugger.scriptParsed`.
 * Maps load once per script (inline data: URLs decoded here, others through
 * the caller's `loadMap`, which uses the page's own network context), with a
 * size cap, and are cached across scripts by content hash and map URL.
 * Sources resolve to worktree paths with the same realpath containment rule
 * the editor bridge uses; anything outside the folder keeps its URL. A
 * script with no map whose own URL names a worktree file (a plain .js file a
 * dev server serves) maps to that file line for line.
 *
 * Lines and columns are 0-based here, as in the protocol.
 */
import {
  decodeDataUrl,
  isLibraryPath,
  parseSourceMap,
  resolveSourceMapUrl,
  sourceToWorktreeCandidates,
  type SourceMap,
  type WorktreeCandidate,
} from '../shared/utils/sourceMap.js';

/** Largest map read. */
export const SOURCE_MAP_MAX_BYTES = 20 * 1024 * 1024;
/** Maps kept in the shared cache. */
const MAP_CACHE_SIZE = 200;
/** Worktree path lookups at once while resolving one map's sources. */
const PATH_LOOKUP_CONCURRENCY = 8;
/** Maps loading at once per tab. */
const LOAD_CONCURRENCY = 4;

export interface ScriptInfo {
  scriptId: string;
  url: string;
  sourceMapURL: string;
  hash: string;
  startLine: number;
  startColumn: number;
  executionContextId: number | null;
  /** Parse order; later scripts win when several hold the same file. */
  order: number;
}

export interface LoadedMap {
  map: SourceMap;
  /** Worktree-relative path per source index; null when the source is not in the folder. */
  paths: Array<string | null>;
}

export interface OriginalLocation {
  /** Worktree-relative path, when the source is in the session folder. */
  path: string | null;
  /** The source's URL (from the map), or the script's own URL. */
  url: string;
  line: number;
  column: number;
  name: string | null;
  library: boolean;
}

export interface GeneratedLocation {
  script: ScriptInfo;
  line: number;
  column: number;
  /** The original line the location belongs to (a line with no code snaps forward). */
  originalLine: number;
}

export interface SourceResolverDeps {
  /** The text at an http(s) URL as the page would load it; null when it cannot be read. */
  loadMap(url: string, maxBytes: number): Promise<string | null>;
  /** The worktree-relative path a candidate names, after realpath containment; null when outside or missing. */
  resolveInWorktree(candidate: WorktreeCandidate): Promise<string | null>;
  log?(message: string): void;
  maxMapBytes?: number;
  now?: () => number;
}

type MapEntry = Promise<LoadedMap | null>;
type ParsedEntry = Promise<SourceMap | null>;

/**
 * Parsed maps by script hash and map URL, shared by every tab of the app.
 * Only the map itself: which worktree file a source names depends on the
 * session, so each resolver resolves paths against its own worktree.
 */
const mapCache = new Map<string, ParsedEntry>();
/** When each cached map came back empty (not loaded or not parsed), by cache key. */
const mapCacheFailedAt = new Map<string, number>();

/**
 * How long a map that could not be loaded or parsed stays a known miss.
 * After that the next lookup loads it again: a dev server restarting or a
 * rebuild in progress fails a map for a moment, and the script itself may
 * not change when it comes back.
 */
export const SOURCE_MAP_RETRY_MS = 2000;

function cacheGet(key: string, now: number): ParsedEntry | undefined {
  const failedAt = mapCacheFailedAt.get(key);
  if (failedAt !== undefined && now - failedAt >= SOURCE_MAP_RETRY_MS) {
    mapCache.delete(key);
    mapCacheFailedAt.delete(key);
    return undefined;
  }
  const hit = mapCache.get(key);
  if (hit) {
    mapCache.delete(key);
    mapCache.set(key, hit);
  }
  return hit;
}

function cachePut(key: string, value: ParsedEntry): void {
  mapCache.set(key, value);
  while (mapCache.size > MAP_CACHE_SIZE) {
    const oldest = mapCache.keys().next().value;
    if (oldest === undefined) break;
    mapCache.delete(oldest);
    mapCacheFailedAt.delete(oldest);
  }
}

/**
 * The text at `url` as the tab's page would load it, over the protocol
 * (`Network.loadNetworkResource` in the main frame, no credentials). Null
 * when the page cannot load it or it is larger than `maxBytes`; throws when
 * the protocol does.
 */
export async function loadThroughPage(
  command: (method: string, params?: object) => Promise<any>,
  url: string,
  maxBytes: number,
): Promise<string | null> {
  const tree = await command('Page.getFrameTree');
  const frameId = tree?.frameTree?.frame?.id;
  const res = await command('Network.loadNetworkResource', {
    ...(frameId ? { frameId } : {}),
    url,
    options: { disableCache: false, includeCredentials: false },
  });
  const r = res?.resource;
  if (!r?.success || !r.stream) return null;
  let text = '';
  try {
    for (;;) {
      const chunk = await command('IO.read', { handle: r.stream, size: 1 << 20 });
      const data = String(chunk?.data ?? '');
      text += chunk?.base64Encoded ? Buffer.from(data, 'base64').toString('utf8') : data;
      if (text.length > maxBytes) return null;
      if (chunk?.eof || !data) break;
    }
  } finally {
    await command('IO.close', { handle: r.stream }).catch(() => {});
  }
  return text;
}

/** For tests. */
export function clearSourceMapCache(): void {
  mapCache.clear();
  mapCacheFailedAt.clear();
}

export function createSourceResolver(deps: SourceResolverDeps) {
  const log = deps.log ?? (() => {});
  const maxBytes = deps.maxMapBytes ?? SOURCE_MAP_MAX_BYTES;
  const now = deps.now ?? (() => Date.now());
  /** When a script's map came back empty, by script id. */
  const mapFailedAt = new Map<string, number>();
  const scripts = new Map<string, ScriptInfo>();
  const maps = new Map<string, MapEntry>();
  const pathCache = new Map<string, Promise<string | null>>();
  let order = 0;
  let running = 0;
  const queue: Array<() => void> = [];

  async function limited<T>(fn: () => Promise<T>): Promise<T> {
    if (running >= LOAD_CONCURRENCY) await new Promise<void>((r) => queue.push(r));
    running++;
    try {
      return await fn();
    } finally {
      running--;
      queue.shift()?.();
    }
  }

  function worktreePathOf(sourceUrl: string): Promise<string | null> {
    const hit = pathCache.get(sourceUrl);
    if (hit) return hit;
    const p = (async () => {
      for (const c of sourceToWorktreeCandidates(sourceUrl)) {
        try {
          const rel = await deps.resolveInWorktree(c);
          if (rel) return rel;
        } catch {
          // try the next form
        }
      }
      return null;
    })();
    pathCache.set(sourceUrl, p);
    // A miss is not kept: the file may be created, checked out or moved into
    // the worktree before the next load. Hits go when the page's scripts do.
    void p.then((rel) => {
      if (rel === null && pathCache.get(sourceUrl) === p) pathCache.delete(sourceUrl);
    });
    return p;
  }

  async function parse(script: ScriptInfo): Promise<SourceMap | null> {
    const mapUrl = resolveSourceMapUrl(script.sourceMapURL, script.url);
    if (!mapUrl) return null;
    let text: string | null;
    if (mapUrl.startsWith('data:')) {
      text = mapUrl.length > maxBytes * 1.4 ? null : decodeDataUrl(mapUrl);
    } else if (/^https?:/i.test(mapUrl)) {
      text = await limited(() => deps.loadMap(mapUrl, maxBytes)).catch(() => null);
    } else {
      text = null;
    }
    if (text === null || text.length > maxBytes) {
      log(`[debugger] source map for ${script.url || script.scriptId} could not be read`);
      return null;
    }
    const parsed = parseSourceMap(text, { mapUrl, scriptUrl: script.url || null });
    if (!parsed.ok) {
      log(`[debugger] source map for ${script.url || script.scriptId}: ${parsed.error}`);
      return null;
    }
    return parsed.map;
  }

  async function withPaths(parsed: ParsedEntry): Promise<LoadedMap | null> {
    const map = await parsed;
    if (!map) return null;
    // Library sources (node_modules, Vite's prebundled deps) are never the
    // worktree's own code: no filesystem lookup for them. The rest are looked
    // up a few at a time, not all at once.
    const paths: Array<string | null> = new Array(map.sources.length).fill(null);
    let next = 0;
    const worker = async () => {
      while (next < map.sources.length) {
        const i = next++;
        const src = map.sources[i];
        if (map.ignored[i] || isLibraryPath(src)) continue;
        paths[i] = await worktreePathOf(src);
      }
    };
    await Promise.all(Array.from({ length: PATH_LOOKUP_CONCURRENCY }, worker));
    return { map, paths };
  }

  function mapOf(scriptId: string): MapEntry {
    const known = maps.get(scriptId);
    if (known) {
      // A miss is kept only for SOURCE_MAP_RETRY_MS, here and in the shared cache.
      const failedAt = mapFailedAt.get(scriptId);
      if (failedAt === undefined || now() - failedAt < SOURCE_MAP_RETRY_MS) return known;
      maps.delete(scriptId);
      mapFailedAt.delete(scriptId);
    }
    const script = scripts.get(scriptId);
    if (!script || !script.sourceMapURL) return Promise.resolve(null);
    const key = `${script.hash}|${script.url}|${script.sourceMapURL.slice(0, 512)}`;
    let parsed = script.hash ? cacheGet(key, now()) : undefined;
    if (!parsed) {
      const p = parse(script).catch(() => null);
      parsed = p;
      if (script.hash) {
        cachePut(key, p);
        void p.then((map) => {
          if (!map && mapCache.get(key) === p) mapCacheFailedAt.set(key, now());
        });
      }
    }
    const entry = withPaths(parsed).catch(() => null);
    maps.set(scriptId, entry);
    void entry.then((loaded) => {
      if (!loaded && maps.get(scriptId) === entry) mapFailedAt.set(scriptId, now());
    });
    return entry;
  }

  /** Inline scripts in an HTML page: protocol positions count from the page, maps from the script. */
  function toScriptRelative(s: ScriptInfo, line: number, column: number) {
    return {
      line: line - s.startLine,
      column: line === s.startLine ? column - s.startColumn : column,
    };
  }

  function fromScriptRelative(s: ScriptInfo, line: number, column: number) {
    return {
      line: line + s.startLine,
      column: line === 0 ? column + s.startColumn : column,
    };
  }

  function isLibrarySource(loaded: LoadedMap, idx: number): boolean {
    const path = loaded.paths[idx];
    return loaded.map.ignored[idx] || !path || isLibraryPath(path);
  }

  return {
    /** A script the page parsed. Its map starts loading now, unless the script is library code by URL. */
    addScript(info: Omit<ScriptInfo, 'order'>): ScriptInfo {
      const script: ScriptInfo = { ...info, order: order++ };
      scripts.set(script.scriptId, script);
      maps.delete(script.scriptId);
      mapFailedAt.delete(script.scriptId);
      if (script.sourceMapURL && !isLibraryPath(script.url)) void mapOf(script.scriptId);
      return script;
    },
    /** Scripts of a destroyed execution context, or every script when none is given. */
    clear(executionContextId?: number): void {
      // Every script going (a new document, the debugger off): resolve paths afresh.
      if (executionContextId === undefined) pathCache.clear();
      for (const [id, s] of scripts) {
        if (executionContextId === undefined || s.executionContextId === executionContextId) {
          scripts.delete(id);
          maps.delete(id);
          mapFailedAt.delete(id);
        }
      }
    },
    /** Drop one script and its map (a caller trimming what it keeps). */
    forget(scriptId: string): void {
      scripts.delete(scriptId);
      maps.delete(scriptId);
      mapFailedAt.delete(scriptId);
    },
    script: (scriptId: string): ScriptInfo | null => scripts.get(scriptId) ?? null,
    scripts: (): ScriptInfo[] => [...scripts.values()],
    mapOf,
    /** Where a running position comes from. Null for a script that is gone. */
    async originalLocation(
      scriptId: string,
      line: number,
      column: number,
    ): Promise<OriginalLocation | null> {
      const script = scripts.get(scriptId);
      if (!script) return null;
      const loaded = await mapOf(scriptId);
      if (loaded) {
        const rel = toScriptRelative(script, line, column);
        const o = loaded.map.originalFor(rel.line, rel.column);
        if (o) {
          return {
            path: loaded.paths[o.sourceIndex],
            url: o.source,
            line: o.line,
            column: o.column,
            name: o.name,
            library: isLibrarySource(loaded, o.sourceIndex),
          };
        }
      }
      // No map (or no mapping there): the script itself, when it is a worktree file.
      const path = !script.sourceMapURL && script.url ? await worktreePathOf(script.url) : null;
      return {
        path,
        url: script.url,
        line,
        column,
        name: null,
        library: !path || isLibraryPath(path),
      };
    },
    /**
     * Where a worktree file's line runs: one location per script that holds
     * code for it. Of scripts in one execution context with the same URL
     * apart from the query (a hot reloaded module, `a.ts?t=1` then
     * `a.ts?t=2`) only the latest counts.
     */
    async generatedLocations(
      path: string,
      line: number,
      column?: number,
    ): Promise<GeneratedLocation[]> {
      const found: GeneratedLocation[] = [];
      for (const script of scripts.values()) {
        const loaded = await mapOf(script.scriptId);
        if (loaded) {
          for (let i = 0; i < loaded.paths.length; i++) {
            if (loaded.paths[i] !== path) continue;
            const g = loaded.map.generatedFor(i, line, column);
            if (!g) continue;
            const abs = fromScriptRelative(script, g.line, g.column);
            found.push({
              script,
              line: abs.line,
              column: abs.column,
              originalLine: g.originalLine,
            });
          }
        } else if (
          !script.sourceMapURL &&
          script.url &&
          (await worktreePathOf(script.url)) === path
        ) {
          found.push({ script, line, column: column ?? 0, originalLine: line });
        }
      }
      const latest = new Map<string, GeneratedLocation>();
      for (const g of found) {
        // Per execution context: the same module in the page and in a same-site
        // iframe are two scripts that both run, and both need the breakpoint.
        const key = `${g.script.executionContextId ?? '-'}|${(g.script.url || g.script.scriptId).replace(/\?.*$/, '')}`;
        const prev = latest.get(key);
        if (
          !prev ||
          g.script.order > prev.script.order ||
          (g.script.order === prev.script.order &&
            (g.originalLine < prev.originalLine ||
              (g.originalLine === prev.originalLine && g.line < prev.line)))
        ) {
          latest.set(key, g);
        }
      }
      // Several sources of one script can resolve to the same file: keep the earliest original line.
      const best = Math.min(...[...latest.values()].map((g) => g.originalLine));
      return [...latest.values()]
        .filter((g) => g.originalLine === best)
        .sort((a, b) => a.script.order - b.script.order);
    },
    /**
     * Whether a whole script is library code (blackboxed when stepping):
     * by URL, every mapped source outside the worktree or ignore-listed, or
     * no map and not a worktree file. A bundle that mixes both gets the
     * generated ranges of its library code instead.
     */
    async libraryStatus(
      scriptId: string,
    ): Promise<{ all: boolean; ranges: Array<{ line: number; column: number }> }> {
      const script = scripts.get(scriptId);
      if (!script) return { all: false, ranges: [] };
      if (isLibraryPath(script.url)) return { all: true, ranges: [] };
      const loaded = await mapOf(scriptId);
      if (!loaded) {
        if (script.sourceMapURL) return { all: true, ranges: [] };
        const path = script.url ? await worktreePathOf(script.url) : null;
        return { all: !path || isLibraryPath(path), ranges: [] };
      }
      const lib = loaded.paths.map((_, i) => isLibrarySource(loaded, i));
      if (lib.every(Boolean)) return { all: true, ranges: [] };
      if (!lib.some(Boolean)) return { all: false, ranges: [] };
      const ranges = loaded.map
        .libraryRanges((i) => lib[i])
        .map((p) => fromScriptRelative(script, p.line, p.column))
        .map((p) => ({ line: p.line, column: p.column }));
      return { all: false, ranges };
    },
    /** A worktree path for a source URL, when it is in the folder. */
    worktreePathOf,
  };
}

export type SourceResolver = ReturnType<typeof createSourceResolver>;
