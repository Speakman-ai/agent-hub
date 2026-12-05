/**
 * Source map (version 3, ECMA-426) parsing and location mapping in both
 * directions, with no dependencies: Electron main imports it, and the
 * libraries in the repo's tree are dev-only there.
 *
 * Positions are 0-based lines and columns, as in the DevTools protocol and
 * the source map format. Index maps (`sections`) with embedded maps are
 * flattened into one; sections that point at another map by `url` are
 * skipped (no tool emits them for the browser).
 *
 * `sourceToWorktreeCandidates` turns a source URL from a map (webpack://,
 * Vite's /src/... and /@fs/..., file://, plain paths) into paths to try in
 * the session folder; the caller checks them on disk.
 */

/** A parsed map: sources resolved to absolute URLs, mappings decoded. */
export interface SourceMap {
  /** Each source as an absolute URL (or the original string when it has its own scheme). */
  readonly sources: readonly string[];
  /** Embedded source text by source index, when the map carries it. */
  readonly sourcesContent: readonly (string | null)[];
  /** Sources the map lists in `ignoreList` / `x_google_ignoreList` (library code). */
  readonly ignored: readonly boolean[];
  /** Generated lines with at least one mapping. */
  readonly mappedLines: number;
  /** The original position of a generated one, or null when nothing maps there. */
  originalFor(line: number, column: number): OriginalPosition | null;
  /**
   * The first generated position of an original line, snapping forward up to
   * `snapLines` lines when that line has no code (a comment, a blank line).
   */
  generatedFor(
    sourceIndex: number,
    line: number,
    column?: number,
    snapLines?: number,
  ): GeneratedPosition | null;
  /** Index of a source by its resolved URL, or -1. */
  sourceIndexOf(url: string): number;
  /**
   * Generated positions where code switches between sources `isLibrary`
   * accepts and the rest, in order, starting with a library span: the shape
   * `Debugger.setBlackboxedRanges` takes. Segments with no source continue
   * the span they are in.
   */
  libraryRanges(
    isLibrary: (sourceIndex: number) => boolean,
  ): Array<{ line: number; column: number }>;
}

export interface OriginalPosition {
  sourceIndex: number;
  source: string;
  line: number;
  column: number;
  name: string | null;
}

export interface GeneratedPosition {
  line: number;
  column: number;
  /** The original line the position belongs to (after snapping forward). */
  originalLine: number;
}

export type ParseSourceMapResult = { ok: true; map: SourceMap } | { ok: false; error: string };

/** Lines a breakpoint on a line without code moves forward to find code. */
export const SOURCE_MAP_SNAP_LINES = 20;

/**
 * Work a map may cause, whatever its byte size: a few bytes of `sections`
 * can name an offset billions of lines down, and the mapping arrays are
 * built synchronously (in Electron main, which also runs the debugger's
 * auto-resume timers). A map over any of these is refused.
 */
export const SOURCE_MAP_MAX_LINES = 2_000_000;
export const SOURCE_MAP_MAX_SEGMENTS = 2_000_000;
export const SOURCE_MAP_MAX_COLUMN = 10_000_000;
export const SOURCE_MAP_MAX_SECTIONS = 10_000;
/** Sources across all sections; each one costs a URL parse and, in the app, a worktree lookup. */
export const SOURCE_MAP_MAX_SOURCES = 20_000;
export const SOURCE_MAP_MAX_NAMES = 1_000_000;

// ------------------------------------------------------------- VLQ

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const B64_VALUE = new Int8Array(128).fill(-1);
for (let i = 0; i < B64.length; i++) B64_VALUE[B64.charCodeAt(i)] = i;

/**
 * Decode a `mappings` string into, per generated line, a flat array of
 * segments of four numbers: generated column, source index, original line,
 * original column (source index -1 for a segment that maps to nothing).
 * Name indexes are decoded into the second array, aligned per segment.
 */
export function decodeMappings(
  mappings: string,
  budget: { lines: number; segments: number } = {
    lines: SOURCE_MAP_MAX_LINES,
    segments: SOURCE_MAP_MAX_SEGMENTS,
  },
): {
  lines: number[][];
  names: number[][];
} {
  let segmentCount = 0;
  const lines: number[][] = [];
  const names: number[][] = [];
  let line: number[] = [];
  let lineNames: number[] = [];
  let genCol = 0;
  let src = 0;
  let srcLine = 0;
  let srcCol = 0;
  let name = 0;
  const fields: number[] = [];
  let value = 0;
  let shift = 0;
  const flushSegment = () => {
    if (!fields.length) return;
    if (++segmentCount > budget.segments) throw new Error('source map has too many mappings');
    genCol += fields[0];
    if (fields.length >= 4) {
      src += fields[1];
      srcLine += fields[2];
      srcCol += fields[3];
      line.push(genCol, src, srcLine, srcCol);
      if (fields.length >= 5) {
        name += fields[4];
        lineNames.push(name);
      } else {
        lineNames.push(-1);
      }
    } else {
      line.push(genCol, -1, 0, 0);
      lineNames.push(-1);
    }
    fields.length = 0;
  };
  for (let i = 0; i <= mappings.length; i++) {
    const c = i < mappings.length ? mappings.charCodeAt(i) : 59; /* ; */
    if (c === 59 /* ; */ || c === 44 /* , */) {
      if (shift !== 0) throw new Error('source map mappings end inside a number');
      flushSegment();
      if (c === 59) {
        if (lines.length >= budget.lines) throw new Error('source map maps too many lines');
        lines.push(line);
        names.push(lineNames);
        line = [];
        lineNames = [];
        genCol = 0;
      }
      continue;
    }
    const digit = c < 128 ? B64_VALUE[c] : -1;
    if (digit < 0) throw new Error(`source map mappings hold an invalid character at ${i}`);
    value += (digit & 31) * 2 ** shift;
    if (digit & 32) {
      shift += 5;
      if (shift > 35) throw new Error('source map mappings hold a number that is too large');
      continue;
    }
    const negative = value % 2 === 1;
    const magnitude = Math.floor(value / 2);
    fields.push(negative ? -magnitude : magnitude);
    value = 0;
    shift = 0;
  }
  // The loop pushed one line for the virtual trailing `;`.
  return { lines, names };
}

// ------------------------------------------------------------- URLs

const SCHEME_RE = /^[a-z][a-z0-9+.-]*:/i;

/** The text of a `data:` URL (base64 or percent-encoded), or null when it is not one. */
export function decodeDataUrl(url: string): string | null {
  const m = /^data:([^,]*),(.*)$/s.exec(url);
  if (!m) return null;
  const meta = m[1];
  const body = m[2];
  try {
    if (/;base64$/i.test(meta)) {
      const bin = atob(body.replace(/\s+/g, ''));
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      return new TextDecoder().decode(bytes);
    }
    return decodeURIComponent(body);
  } catch {
    return null;
  }
}

/** Resolve `ref` against `base` when both allow it; null when it cannot be resolved. */
function resolveUrl(ref: string, base: string | null): string | null {
  if (SCHEME_RE.test(ref)) return ref;
  if (!base || base.startsWith('data:')) return null;
  try {
    return new URL(ref, base).href;
  } catch {
    return null;
  }
}

/** The absolute URL of a script's map (`sourceMapURL` is relative to the script). */
export function resolveSourceMapUrl(sourceMapURL: string, scriptUrl: string): string | null {
  if (!sourceMapURL) return null;
  if (sourceMapURL.startsWith('data:')) return sourceMapURL;
  return resolveUrl(sourceMapURL, scriptUrl);
}

/**
 * A source's URL as the spec resolves it: `sourceRoot` joined in front, then
 * resolved against the map's URL (the script's URL for an inline map). A
 * source that already has a scheme (webpack://, file://) is kept as given.
 */
export function resolveSourceUrl(
  source: string,
  sourceRoot: string | undefined,
  mapUrl: string | null,
  scriptUrl: string | null,
): string {
  let s = source;
  if (sourceRoot && !SCHEME_RE.test(s) && !s.startsWith('/')) {
    s = sourceRoot.endsWith('/') ? `${sourceRoot}${s}` : `${sourceRoot}/${s}`;
  } else if (sourceRoot && s.startsWith('/') && SCHEME_RE.test(sourceRoot)) {
    s = `${sourceRoot.replace(/\/+$/, '')}${s}`;
  }
  if (SCHEME_RE.test(s)) return s;
  const base = mapUrl && !mapUrl.startsWith('data:') ? mapUrl : scriptUrl;
  return resolveUrl(s, base) ?? s;
}

// ------------------------------------------------------------- parse

interface RawMap {
  version?: unknown;
  sources?: unknown;
  sourcesContent?: unknown;
  sourceRoot?: unknown;
  names?: unknown;
  mappings?: unknown;
  sections?: unknown;
  ignoreList?: unknown;
  x_google_ignoreList?: unknown;
}

interface Builder {
  sources: string[];
  content: (string | null)[];
  ignored: boolean[];
  names: string[];
  /** Per generated line: flat segments of five numbers (genCol, src, line, col, name). */
  lines: number[][];
  /** Segments added so far, against SOURCE_MAP_MAX_SEGMENTS across all sections. */
  segments: number;
  /** Index of each source URL in `sources`: dedup in constant time, never a scan. */
  sourceIndex: Map<string, number>;
  sections: number;
}

function boundedOffset(v: unknown, max: number, what: string): number {
  if (v === undefined) return 0;
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0 || v > max) {
    throw new Error(`source map section ${what} offset is out of range`);
  }
  return v;
}

function addMap(
  b: Builder,
  raw: RawMap,
  offsetLine: number,
  offsetCol: number,
  mapUrl: string | null,
  scriptUrl: string | null,
  depth: number,
): void {
  if (Array.isArray(raw.sections)) {
    if (depth > 2) throw new Error('source map sections nest too deep');
    for (const sec of raw.sections as Array<Record<string, unknown>>) {
      if (++b.sections > SOURCE_MAP_MAX_SECTIONS)
        throw new Error('source map has too many sections');
      const off = (sec?.offset ?? {}) as { line?: unknown; column?: unknown };
      const line = boundedOffset(off.line, SOURCE_MAP_MAX_LINES, 'line');
      const col = boundedOffset(off.column, SOURCE_MAP_MAX_COLUMN, 'column');
      if (offsetLine + line > SOURCE_MAP_MAX_LINES) {
        throw new Error('source map section offset is out of range');
      }
      if (!sec?.map || typeof sec.map !== 'object') continue;
      addMap(
        b,
        sec.map as RawMap,
        offsetLine + line,
        line === 0 ? offsetCol + col : col,
        mapUrl,
        scriptUrl,
        depth + 1,
      );
    }
    return;
  }
  if (raw.version !== undefined && raw.version !== 3 && raw.version !== '3') {
    throw new Error(`source map version ${String(raw.version)} is not supported`);
  }
  if (!Array.isArray(raw.sources)) throw new Error('source map has no sources');
  if (typeof raw.mappings !== 'string') throw new Error('source map has no mappings');
  if (b.sources.length + raw.sources.length > SOURCE_MAP_MAX_SOURCES) {
    throw new Error('source map lists too many sources');
  }
  if (Array.isArray(raw.names) && b.names.length + raw.names.length > SOURCE_MAP_MAX_NAMES) {
    throw new Error('source map lists too many names');
  }
  const root = typeof raw.sourceRoot === 'string' && raw.sourceRoot ? raw.sourceRoot : undefined;
  const contents = Array.isArray(raw.sourcesContent) ? raw.sourcesContent : [];
  const ignoreRaw = Array.isArray(raw.ignoreList)
    ? raw.ignoreList
    : Array.isArray(raw.x_google_ignoreList)
      ? raw.x_google_ignoreList
      : [];
  const ignoreSet = new Set(ignoreRaw.filter((n): n is number => typeof n === 'number'));
  // Local source index to the combined one; one URL listed twice shares an entry.
  const srcMap: number[] = [];
  raw.sources.forEach((s, i) => {
    const url = resolveSourceUrl(typeof s === 'string' ? s : '', root, mapUrl, scriptUrl);
    let idx = b.sourceIndex.get(url) ?? -1;
    if (idx < 0) {
      idx = b.sources.length;
      b.sourceIndex.set(url, idx);
      b.sources.push(url);
      b.content.push(typeof contents[i] === 'string' ? (contents[i] as string) : null);
      b.ignored.push(ignoreSet.has(i));
    } else if (!ignoreSet.has(i)) {
      b.ignored[idx] = false;
    }
    srcMap[i] = idx;
  });
  const nameBase = b.names.length;
  if (Array.isArray(raw.names)) {
    for (const n of raw.names) b.names.push(typeof n === 'string' ? n : '');
  }
  const decoded = decodeMappings(raw.mappings, {
    lines: SOURCE_MAP_MAX_LINES - offsetLine,
    segments: SOURCE_MAP_MAX_SEGMENTS - b.segments,
  });
  for (const l of decoded.lines) b.segments += l.length / 4;
  decoded.lines.forEach((segs, li) => {
    if (!segs.length) return;
    const gl = offsetLine + li;
    const target = (b.lines[gl] ??= []);
    const segNames = decoded.names[li];
    for (let k = 0; k < segs.length; k += 4) {
      const col = segs[k] + (li === 0 ? offsetCol : 0);
      const local = segs[k + 1];
      const src = local >= 0 ? (srcMap[local] ?? -1) : -1;
      const nm = segNames[k / 4];
      target.push(col, src, segs[k + 2], segs[k + 3], nm >= 0 ? nameBase + nm : -1);
    }
  });
}

/** Sort one line's five-number segments by generated column. */
function sortLine(segs: number[]): number[] {
  let sorted = true;
  for (let k = 5; k < segs.length; k += 5) {
    if (segs[k] < segs[k - 5]) {
      sorted = false;
      break;
    }
  }
  if (sorted) return segs;
  const tuples: number[][] = [];
  for (let k = 0; k < segs.length; k += 5) tuples.push(segs.slice(k, k + 5));
  tuples.sort((a, b) => a[0] - b[0]);
  return tuples.flat();
}

/**
 * Parse a map from its JSON text or object. `mapUrl` is where it was loaded
 * from (a data: URL for an inline map) and `scriptUrl` the script it belongs
 * to; relative sources resolve against them.
 */
export function parseSourceMap(
  input: string | object,
  opts: { mapUrl: string | null; scriptUrl: string | null },
): ParseSourceMapResult {
  let raw: RawMap;
  try {
    let text = input;
    if (typeof text === 'string') {
      // XSSI guard some servers put in front of maps.
      if (text.startsWith(")]}'")) text = text.slice(text.indexOf('\n') + 1);
      raw = JSON.parse(text) as RawMap;
    } else {
      raw = text as RawMap;
    }
    if (!raw || typeof raw !== 'object') return { ok: false, error: 'not a source map object' };
    const b: Builder = {
      sources: [],
      content: [],
      ignored: [],
      names: [],
      lines: [],
      segments: 0,
      sourceIndex: new Map(),
      sections: 0,
    };
    addMap(b, raw, 0, 0, opts.mapUrl, opts.scriptUrl, 0);
    return { ok: true, map: buildMap(b) };
  } catch (err) {
    return { ok: false, error: (err as Error).message || 'invalid source map' };
  }
}

function buildMap(b: Builder): SourceMap {
  const lines = b.lines.map((l) => (l ? sortLine(l) : []));
  // Reverse index, built on first use: per source, [origLine, origCol, genLine, genCol] sorted.
  let reverse: Map<number, number[][]> | null = null;
  const reverseIndex = () => {
    if (reverse) return reverse;
    reverse = new Map();
    lines.forEach((segs, gl) => {
      for (let k = 0; k < segs.length; k += 5) {
        const src = segs[k + 1];
        if (src < 0) continue;
        let list = reverse!.get(src);
        if (!list) reverse!.set(src, (list = []));
        list.push([segs[k + 2], segs[k + 3], gl, segs[k]]);
      }
    });
    for (const list of reverse.values()) {
      list.sort((a, c) => a[0] - c[0] || a[2] - c[2] || a[3] - c[3]);
    }
    return reverse;
  };
  const mappedLines = lines.reduce((n, l) => n + (l.length ? 1 : 0), 0);
  return {
    sources: b.sources,
    sourcesContent: b.content,
    ignored: b.ignored,
    mappedLines,
    sourceIndexOf: (url) => b.sourceIndex.get(url) ?? -1,
    libraryRanges(isLibrary) {
      const out: Array<{ line: number; column: number }> = [];
      let inLibrary = false;
      lines.forEach((segs, gl) => {
        for (let k = 0; k < segs.length; k += 5) {
          const src = segs[k + 1];
          if (src < 0) continue;
          const lib = isLibrary(src);
          if (lib !== inLibrary) {
            out.push({ line: gl, column: segs[k] });
            inLibrary = lib;
          }
        }
      });
      return out;
    },
    originalFor(line, column) {
      const segs = lines[line];
      if (!segs || !segs.length) return null;
      // Last segment starting at or before the column.
      let lo = 0;
      let hi = segs.length / 5 - 1;
      let found = -1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (segs[mid * 5] <= column) {
          found = mid;
          lo = mid + 1;
        } else {
          hi = mid - 1;
        }
      }
      if (found < 0) return null;
      const k = found * 5;
      const src = segs[k + 1];
      if (src < 0) return null;
      return {
        sourceIndex: src,
        source: b.sources[src],
        line: segs[k + 2],
        column: segs[k + 3],
        name: segs[k + 4] >= 0 ? (b.names[segs[k + 4]] ?? null) : null,
      };
    },
    generatedFor(sourceIndex, line, column, snapLines = SOURCE_MAP_SNAP_LINES) {
      const list = reverseIndex().get(sourceIndex);
      if (!list || !list.length) return null;
      // First entry with origLine >= line.
      let lo = 0;
      let hi = list.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (list[mid][0] < line) lo = mid + 1;
        else hi = mid;
      }
      if (lo >= list.length) return null;
      const targetLine = list[lo][0];
      if (targetLine - line > snapLines) return null;
      // Among that line's entries: the one at or after `column` when given,
      // else the earliest generated position.
      let best: number[] | null = null;
      for (let i = lo; i < list.length && list[i][0] === targetLine; i++) {
        const e = list[i];
        if (column !== undefined && targetLine === line && e[1] < column) continue;
        if (!best || e[2] < best[2] || (e[2] === best[2] && e[3] < best[3])) best = e;
      }
      if (!best) best = list[lo];
      return { line: best[2], column: best[3], originalLine: targetLine };
    },
  };
}

// ------------------------------------------------------------- worktree paths

export type WorktreeCandidate =
  | { kind: 'relative'; path: string }
  | { kind: 'absolute'; path: string };

function cleanRelative(p: string): string | null {
  const parts: string[] = [];
  for (const seg of p.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') return null;
    parts.push(seg);
  }
  return parts.length ? parts.join('/') : null;
}

function decodePath(p: string): string {
  try {
    return decodeURIComponent(p);
  } catch {
    return p;
  }
}

/** `/C:/x` (a Windows path in a URL) to `C:/x`; other paths unchanged. */
function fromUrlPath(p: string): string {
  return /^\/[A-Za-z]:[\\/]/.test(p) ? p.slice(1) : p;
}

function pushPathForms(out: WorktreeCandidate[], p: string): void {
  if (/^[A-Za-z]:[\\/]/.test(p)) {
    out.push({ kind: 'absolute', path: p });
    return;
  }
  if (p.startsWith('/')) out.push({ kind: 'absolute', path: p });
  const rel = cleanRelative(p);
  if (rel) out.push({ kind: 'relative', path: rel });
}

/**
 * Paths a source URL may name in the session folder, most likely first.
 * The caller tries each against the folder (realpath containment); a source
 * none of them finds stays an URL. Query and hash are dropped (Vite's `?t=`,
 * webpack's `?hash`).
 */
export function sourceToWorktreeCandidates(source: string): WorktreeCandidate[] {
  const out: WorktreeCandidate[] = [];
  const bare = source.replace(/[?#].*$/s, '');
  if (!bare) return out;
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(bare)?.[1]?.toLowerCase();
  if (!scheme) {
    pushPathForms(out, decodePath(bare));
    return out;
  }
  if (scheme === 'webpack' || scheme === 'webpack-internal' || scheme === 'turbopack') {
    // webpack://<namespace>/<path>: the namespace (package name) is dropped.
    const m = /^[a-z-]+:\/\/([^/]*)(\/.*)?$/is.exec(bare);
    if (!m) return out;
    const p = decodePath(m[2] ?? '');
    // `webpack:///home/u/app/src/a.ts` (no namespace) may hold an absolute path; `/./src` does not.
    if (!m[1] && p.startsWith('/') && !p.startsWith('/./')) {
      out.push({ kind: 'absolute', path: fromUrlPath(p) });
    }
    const rel = cleanRelative(p.replace(/^\/\(webpack\)\//, '/'));
    if (rel && !/^webpack\/(bootstrap|runtime)/.test(rel))
      out.push({ kind: 'relative', path: rel });
    return out;
  }
  if (scheme === 'file') {
    let p: string;
    try {
      p = decodePath(new URL(bare).pathname);
    } catch {
      return out;
    }
    out.push({ kind: 'absolute', path: fromUrlPath(p) });
    return out;
  }
  if (scheme === 'http' || scheme === 'https') {
    let p: string;
    try {
      p = decodePath(new URL(bare).pathname);
    } catch {
      return out;
    }
    // Vite: files outside its root as /@fs/<absolute path>; virtual modules as /@id/.
    if (p.startsWith('/@fs/')) {
      out.push({ kind: 'absolute', path: fromUrlPath(p.slice(4)) });
      return out;
    }
    if (p.startsWith('/@id/') || p.startsWith('/@vite/') || p === '/@react-refresh') return out;
    const rel = cleanRelative(p);
    if (rel) out.push({ kind: 'relative', path: rel });
    return out;
  }
  return out;
}

/** Library code by path: anything under node_modules, or Vite's prebundled deps. */
export function isLibraryPath(pathOrUrl: string): boolean {
  return /(^|\/)node_modules\/|\/\.vite\/deps\//.test(pathOrUrl.replace(/\\/g, '/'));
}
