/**
 * Stack frames of recorded console messages, exceptions and request
 * initiators, resolved to files of the session worktree. The agent's
 * observations and the Browser view's Problems drawer both go through
 * `mapRecordFrames`, so they always agree on where a frame points.
 *
 * Mapping happens at read time, never while recording, and within a time
 * budget: a frame whose script map has not loaded when the budget runs out
 * is returned unmapped and counted, and its lookup keeps going so the next
 * read finds it cached. How a position is located (fetching scripts and
 * maps, checking a path is inside the worktree) is the caller's `locate`, so
 * any browser that can do that can use this.
 */
import type {
  CaptureFrameSource,
  CaptureRecord,
  CaptureStackFrame,
  ExceptionRecord,
  NetworkInitiator,
} from './devtoolsCapture.js';

/** Where a generated position comes from. Lines and columns are 1-based. */
export interface FrameLocation {
  /** Worktree-relative path; null when the source is not in the session folder. */
  path: string | null;
  line: number;
  column: number;
  name: string | null;
  /** Library code: node_modules, bundler runtime, ignore-listed, or not in the worktree. */
  library: boolean;
}

/** 1-based position in, 1-based location out; null when nothing is known. */
export type FrameLocator = (
  url: string,
  line: number,
  column: number,
) => Promise<FrameLocation | null>;

/** How long one agent read waits for maps before answering with what it has. */
export const FRAME_MAP_BUDGET_MS = 1500;
/** Distinct positions looked up per read; the rest stay unmapped. */
export const FRAME_MAP_MAX_POSITIONS = 400;

export interface FrameMapOptions {
  budgetMs?: number;
  maxPositions?: number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

export interface FrameMapResult<T> {
  records: T[];
  /** Positions not resolved within the budget, or past the position cap. */
  unmapped: number;
  /**
   * Of `unmapped`, the lookups still running when the budget ran out: only
   * these can improve after `settled`. Positions past the cap are never looked up.
   */
  pending: number;
  /** Resolves once every lookup this call started has finished. */
  settled: Promise<void>;
}

const positionKey = (url: string, line: number, column: number) => `${line}:${column}:${url}`;

/** A position worth looking up: a web script URL and a real line. */
function mappable(url: string | null | undefined, line: number | null | undefined): url is string {
  return !!url && typeof line === 'number' && line > 0 && /^https?:\/\//i.test(url);
}

function framesOf(rec: CaptureRecord): CaptureStackFrame[] {
  if (rec.kind === 'console' || rec.kind === 'exception') return rec.stack ?? [];
  if (rec.kind === 'network') return rec.initiator?.stack ?? [];
  return [];
}

function topPosition(
  rec: CaptureRecord,
): { url: string | null; line: number | null; column: number | null } | null {
  if (rec.kind === 'exception') return rec;
  if (rec.kind === 'network' && rec.initiator) return rec.initiator;
  return null;
}

function toSource(loc: FrameLocation): CaptureFrameSource {
  return { path: loc.path!, line: loc.line, column: loc.column, name: loc.name };
}

/**
 * Copies of `records` with their stack frames (and an exception's or
 * initiator's own position) resolved to worktree files where they map.
 * Frames that do not map keep only their URL. Never rejects.
 */
export async function mapRecordFrames<T extends CaptureRecord>(
  records: readonly T[],
  locate: FrameLocator,
  opts: FrameMapOptions = {},
): Promise<FrameMapResult<T>> {
  const budgetMs = opts.budgetMs ?? FRAME_MAP_BUDGET_MS;
  const maxPositions = opts.maxPositions ?? FRAME_MAP_MAX_POSITIONS;
  const setTimer = opts.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = opts.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));

  const wanted = new Map<string, { url: string; line: number; column: number }>();
  const skipped = new Set<string>();
  const want = (url: string | null | undefined, line: number | null, column: number | null) => {
    if (!mappable(url, line)) return;
    const col = column && column > 0 ? column : 1;
    const key = positionKey(url, line!, col);
    if (wanted.has(key)) return;
    if (wanted.size >= maxPositions) {
      skipped.add(key);
      return;
    }
    wanted.set(key, { url, line: line!, column: col });
  };
  // Newest (highest id) first, whatever order the caller lists records in, so
  // a cap or a short budget favours the records people read first.
  for (const rec of [...records].sort((a, b) => b.id - a.id)) {
    for (const f of framesOf(rec)) want(f.url, f.line, f.column);
    const top = topPosition(rec);
    if (top) want(top.url, top.line, top.column);
  }

  const found = new Map<string, FrameLocation | null>();
  const lookups = [...wanted].map(([key, p]) =>
    locate(p.url, p.line, p.column)
      .then((loc) => {
        found.set(key, loc);
      })
      .catch(() => {
        found.set(key, null);
      }),
  );
  const settled = Promise.all(lookups).then(() => {});
  if (lookups.length) {
    let timer: unknown;
    await Promise.race([
      settled,
      new Promise<void>((resolve) => {
        timer = setTimer(resolve, Math.max(0, budgetMs));
      }),
    ]);
    clearTimer(timer);
  }

  const lookup = (url: string | null, line: number | null, column: number | null) => {
    if (!mappable(url, line)) return undefined;
    return found.get(positionKey(url, line!, column && column > 0 ? column : 1));
  };
  const frame = (f: CaptureStackFrame): CaptureStackFrame => {
    const loc = lookup(f.url, f.line, f.column);
    if (!loc) return f;
    return {
      ...f,
      ...(loc.path ? { source: toSource(loc) } : {}),
      ...(loc.library ? { library: true } : {}),
    };
  };
  const stack = (frames: CaptureStackFrame[] | null) => (frames ? frames.map(frame) : null);
  const withTop = <
    P extends {
      url: string | null;
      line: number | null;
      column: number | null;
      source?: CaptureFrameSource;
    },
  >(
    p: P,
  ): P => {
    const loc = lookup(p.url, p.line, p.column);
    return loc?.path ? { ...p, source: toSource(loc) } : p;
  };

  const out = records.map((rec): T => {
    switch (rec.kind) {
      case 'console':
        return rec.stack ? { ...rec, stack: stack(rec.stack) } : rec;
      case 'exception':
        return withTop<ExceptionRecord>({ ...rec, stack: stack(rec.stack) }) as T;
      case 'network':
        return rec.initiator
          ? {
              ...rec,
              initiator: withTop<NetworkInitiator>({
                ...rec.initiator,
                stack: stack(rec.initiator.stack),
              }),
            }
          : rec;
      default:
        return rec;
    }
  });
  let pending = 0;
  for (const key of wanted.keys()) if (!found.has(key)) pending++;
  return { records: out, unmapped: skipped.size + pending, pending, settled };
}

// ------------------------------------------------------------- formatting

/** `fn (src/App.tsx:42:17)` for a mapped frame, the generated URL otherwise. */
export function formatFrame(f: CaptureStackFrame): string {
  const name = f.source?.name || f.functionName;
  const where = f.source
    ? `${f.source.path}:${f.source.line}:${f.source.column}`
    : f.url
      ? `${f.url}:${f.line}:${f.column}`
      : `<anonymous>:${f.line}:${f.column}`;
  return name ? `${name} (${where})` : where;
}

/** The code that ran the stack: the first frame in the worktree that is not library code, else the first frame. */
export function topUserFrame(
  frames: readonly CaptureStackFrame[] | null | undefined,
): CaptureStackFrame | null {
  if (!frames?.length) return null;
  return (
    frames.find((f) => f.source && !f.library) ?? frames.find((f) => f.source) ?? frames[0] ?? null
  );
}

/**
 * Stack lines for an observation: user frames as they are, each run of
 * library frames collapsed to a count (a run that holds the only frames
 * shown stays visible), async boundaries marked, at most `max` frames shown.
 */
export function stackLines(
  frames: readonly CaptureStackFrame[] | null | undefined,
  max: number,
  indent = '    ',
): string[] {
  if (!frames?.length) return [];
  const anyUser = frames.some((f) => !f.library);
  const lines: string[] = [];
  let shown = 0;
  let collapsed = 0;
  const flush = () => {
    if (collapsed) lines.push(`${indent}… ${collapsed} library frame${collapsed === 1 ? '' : 's'}`);
    collapsed = 0;
  };
  let i = 0;
  for (; i < frames.length && shown < max; i++) {
    const f = frames[i];
    if (f.asyncBoundary) {
      flush();
      lines.push(`${indent}-- async: ${f.asyncBoundary} --`);
    }
    if (f.library && anyUser) {
      collapsed++;
      continue;
    }
    flush();
    lines.push(`${indent}at ${formatFrame(f)}`);
    shown++;
  }
  flush();
  if (i < frames.length) lines.push(`${indent}… ${frames.length - i} more`);
  return lines;
}

/** A position (exception or initiator) shown worktree-first. */
export function formatPosition(p: {
  url: string | null;
  line: number | null;
  column: number | null;
  source?: CaptureFrameSource;
}): string {
  if (p.source) return `${p.source.path}:${p.source.line}:${p.source.column}`;
  return `${p.url ?? ''}:${p.line ?? 0}:${p.column ?? 0}`;
}
