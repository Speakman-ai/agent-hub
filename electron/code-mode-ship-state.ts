/**
 * Ship state feed: Electron main follows each Code mode window's session on
 * its Hub (the bundled local server or a remote Hub) and pushes the session's
 * Finalize state to the editor extension over the loopback bridge.
 *
 * Main polls `GET /api/sessions/:id/finalize-ship-state` with the credential
 * it already holds. The Hub's WebSocket does not take a personal key, so this
 * is a poll: every few seconds while a run is working, backing off while
 * idle, and further while the Hub cannot be reached (logged once each way).
 *
 * What reaches the extension is rebuilt field by field from the Hub's answer:
 * no key, no Hub URL, no absolute path. Each file path is mapped onto the
 * local session folder by its repo-relative path and kept only when the
 * realpath containment check puts it inside the folder; otherwise the item
 * keeps everything but its location.
 *
 * A state is pushed only when it differs from the last one pushed, at most
 * one push in flight per session, and the current state is pushed again when
 * the extension reconnects or asks.
 */
import { resolveWorktreePath, type WorktreePathResult } from './code-mode-worktree-path.js';
import {
  isPlainWebUrl,
  parseShipDiffOnlyReason,
  withOnDemandDiffOnly,
  FINDING_REPLY_MAX,
  isRelativeWorktreePath,
  SHIP_BASE_SOURCES,
  withBaseRemote,
  SHIP_FINDING_REPLY_KINDS,
  SHIP_FINDING_REPLY_OUTCOMES,
  SHIP_FAILURE_KINDS,
  SHIP_FINDING_STATUSES,
  SHIP_JOB_STATUSES,
  SHIP_ON_DEMAND_STATUSES,
  SHIP_PR_MERGE_STATES,
  SHIP_STATE_VERSION,
  shipRunAwaitingMerge,
  type EditorBridgeEventBody,
  type ShipBaseSource,
  type ShipFailure,
  type ShipFailureKind,
  type ShipFinding,
  type ShipFindingReply,
  type ShipFindingReplyKind,
  type ShipFindingReplyOutcome,
  type ShipFindingStatus,
  type ShipJob,
  type ShipJobStatus,
  type ShipLocation,
  type ShipOnDemandReview,
  type ShipOnDemandStatus,
  type ShipPrMerge,
  type ShipPrMergeState,
  parseShipReviewEngine,
  type ShipReviewEngine,
  type ShipRun,
  type ShipRunOutcome,
  type ShipState,
} from './code-mode-editor-protocol.js';
import type { EditorBridgeTarget, EditorPushResult } from './code-mode-editor-bridge.js';

export const SHIP_STATE_POLL = {
  /** While a run is working. */
  activeMs: 3_000,
  /** Idle: starts here after a change, doubles up to idleMaxMs. */
  idleMinMs: 10_000,
  idleMaxMs: 60_000,
  /** A pushed Auto Merge run whose PR is still open: checked at idleMinMs this long after the push. */
  mergeWatchMs: 2 * 60 * 60_000,
  /** Hub unreachable: starts here, doubles up to offlineMaxMs. */
  offlineMinMs: 5_000,
  offlineMaxMs: 120_000,
} as const;

export type ShipStatePoll = { [K in keyof typeof SHIP_STATE_POLL]: number };

type ResolvePath = (folder: string, requested: string) => Promise<WorktreePathResult>;

// ── Mapping ─────────────────────────────────────────────────────────────────

function rec(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
}

function str(value: unknown, max = 64 * 1024): string | null {
  return typeof value === 'string' && value.length <= max ? value : null;
}

function int(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) ? value : null;
}

function positive(value: unknown): number | undefined {
  const n = int(value);
  return n !== null && n >= 1 ? n : undefined;
}

function iso(ms: unknown): string | null {
  const n = int(ms);
  if (n === null || n < 0) return null;
  const d = new Date(n);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function isAbsoluteAnywhere(p: string): boolean {
  return p.startsWith('/') || p.startsWith('\\') || /^[A-Za-z]:[\\/]/.test(p);
}

/**
 * Maps one Hub path onto the session folder. A repo-relative path is looked
 * up under the folder; an absolute one counts only when it already names a
 * file inside this folder on this machine. Either way the result must pass
 * the realpath containment check, so `..` and symlinks that lead out are
 * dropped. Returns the worktree-relative path, or null.
 */
export async function mapShipPath(
  folder: string,
  raw: string,
  resolve: ResolvePath = resolveWorktreePath,
): Promise<string | null> {
  if (!raw || raw.length > 4096 || raw.includes('\0')) return null;
  if (!isAbsoluteAnywhere(raw)) {
    const rel = raw.replace(/\\/g, '/').replace(/^\.\//, '');
    if (!isRelativeWorktreePath(rel)) return null;
    const resolved = await resolve(folder, rel);
    return resolved.ok ? resolved.relative : null;
  }
  // A Windows path from another machine never names a file here on a POSIX box,
  // and a POSIX path never does on Windows; resolve refuses both as outside.
  const resolved = await resolve(folder, raw);
  return resolved.ok ? resolved.relative : null;
}

function outcomeOf(status: string, active: boolean): ShipRunOutcome | null {
  if (active) return null;
  if (status === 'pushed' || status === 'succeeded' || status === 'ready_to_push') return 'passed';
  if (status === 'cancelled') return 'cancelled';
  if (status === 'disputed') return 'disputed';
  return 'failed';
}

/** Only a plain http(s) link reaches the extension: no credentials, no other scheme. */
function webUrl(value: unknown): string | null {
  const url = str(value, 2048);
  return url && isPlainWebUrl(url) ? url : null;
}

/**
 * The PR's merge state; null without a PR. A Hub that sends no merge state
 * (older than the field) reads as `unknown`, so the editor keeps the
 * notify-at-push behavior instead of waiting on a merge it cannot see.
 */
function mapPrMerge(raw: unknown, hasPr: boolean): ShipPrMerge | null {
  if (!hasPr) return null;
  const r = rec(raw);
  const state = (SHIP_PR_MERGE_STATES as readonly string[]).includes(r.state as string)
    ? (r.state as ShipPrMergeState)
    : 'unknown';
  const number = positive(r.number) ?? null;
  const refusal = str(r.refusal, 2048);
  return {
    state,
    number,
    at: state === 'merged' || state === 'closed' ? iso(r.at) : null,
    refusal: state === 'merged' || state === 'closed' ? null : refusal,
  };
}

function withReviewEngine(raw: unknown): { reviewEngine?: ShipReviewEngine } {
  const reviewEngine = parseShipReviewEngine(raw);
  return reviewEngine ? { reviewEngine } : {};
}

function withDiffOnly(raw: unknown): Pick<ShipRun, 'reviewerDiffOnly'> {
  const reason = parseShipDiffOnlyReason(raw);
  return reason ? { reviewerDiffOnly: reason } : {};
}

function mapRun(raw: unknown): ShipRun | null {
  if (raw === null || raw === undefined) return null;
  const r = rec(raw);
  const id = str(r.id, 128);
  const status = str(r.status, 64);
  const startedAt = iso(r.startedAt);
  if (!id || !status || !startedAt) return null;
  const active = r.active === true;
  return {
    id,
    status,
    phase: str(r.phase, 64),
    level: str(r.level, 32) ?? 'manual',
    startedAt,
    finishedAt: iso(r.endedAt),
    active,
    outcome: outcomeOf(status, active),
    failureReason: str(r.failureReason, 2048),
    prUrl: webUrl(r.prUrl),
    reviewerVerdict: str(r.reviewerVerdict, 64),
    ...withDiffOnly(r.reviewerDiffOnly),
    pushedLevel: str(r.pushedLevel, 32),
    ranOn: str(r.ranOn, 255),
    ...(r.handingOff === true ? { handingOff: true } : {}),
    ...(str(r.phaseDetail, 255) ? { phaseDetail: str(r.phaseDetail, 255)! } : {}),
    ...withReviewEngine(r.reviewEngine),
    // A Hub-hosted PR link is a Hub route, not a web URL, so it can be dropped
    // above while the PR still exists.
    prMerge: mapPrMerge(r.prMerge, str(r.prUrl, 2048) !== null),
  };
}

function mapJob(raw: unknown): ShipJob | null {
  const r = rec(raw);
  const name = str(r.jobId, 256);
  if (!name) return null;
  const status = (SHIP_JOB_STATUSES as readonly string[]).includes(r.state as string)
    ? (r.state as ShipJobStatus)
    : null;
  if (!status) return null;
  const started = int(r.startedAt);
  const ended = int(r.endedAt);
  const step = int(r.logStepIndex);
  const job: ShipJob = {
    name,
    shard: str(r.matrixKey, 256) ?? '',
    status,
    durationMs: started !== null && ended !== null && ended >= started ? ended - started : null,
    logStepIndex: step !== null && step >= 0 ? step : null,
  };
  if (r.failuresCapped === true) job.failuresCapped = true;
  return job;
}

async function mapLocation(
  folder: string | null,
  r: Record<string, unknown>,
  resolve: ResolvePath,
  lineKey: string,
  endKey: string | null,
): Promise<ShipLocation | undefined> {
  const raw = str(r.path, 4096);
  if (!folder || !raw) return undefined;
  const mapped = await mapShipPath(folder, raw, resolve);
  if (!mapped) return undefined;
  const loc: ShipLocation = { path: mapped };
  const line = positive(r[lineKey]);
  const column = positive(r.column);
  const end = endKey ? positive(r[endKey]) : undefined;
  if (line !== undefined) loc.line = line;
  if (column !== undefined && line !== undefined) loc.column = column;
  if (end !== undefined && line !== undefined && end > line) loc.endLine = end;
  return loc;
}

async function mapFailure(
  raw: unknown,
  folder: string | null,
  resolve: ResolvePath,
): Promise<ShipFailure | null> {
  const r = rec(raw);
  const message = str(r.message);
  if (message === null) return null;
  const kind = (SHIP_FAILURE_KINDS as readonly string[]).includes(r.kind as string)
    ? (r.kind as ShipFailureKind)
    : 'other';
  const failure: ShipFailure = {
    job: str(r.jobId, 256),
    shard: str(r.matrixKey, 256),
    kind,
    message,
  };
  const test = str(r.testName, 1024);
  if (test) failure.test = test;
  const location = await mapLocation(folder, r, resolve, 'line', null);
  if (location) failure.location = location;
  return failure;
}

async function mapFinding(
  raw: unknown,
  folder: string | null,
  resolve: ResolvePath,
): Promise<ShipFinding | null> {
  const r = rec(raw);
  const id = str(r.id, 128);
  const body = str(r.body);
  if (!id || body === null) return null;
  const status = (SHIP_FINDING_STATUSES as readonly string[]).includes(r.status as string)
    ? (r.status as ShipFindingStatus)
    : 'open';
  const severity = int(r.severity);
  const round = int(r.round);
  const finding: ShipFinding = {
    id,
    severity: severity !== null && severity >= 0 ? severity : null,
    body,
    status,
    round: round !== null && round >= 0 ? round : null,
    replies: (Array.isArray(r.replies) ? r.replies.slice(0, 500) : [])
      .map(mapFindingReply)
      .filter((x): x is ShipFindingReply => x !== null),
  };
  const commit = str(r.commit, 64);
  if (commit && /^[0-9a-f]{7,64}$/.test(commit)) finding.commit = commit;
  const location = await mapLocation(folder, r, resolve, 'line', 'endLine');
  if (location) finding.location = location;
  if (r.onDemand === true) finding.onDemand = true;
  return finding;
}

/** The Hub's latest on-demand review; null when it reports none (or is older than the field). */
function mapOnDemandReview(raw: unknown): ShipOnDemandReview | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = rec(raw);
  const id = str(r.id, 128);
  const status = (SHIP_ON_DEMAND_STATUSES as readonly string[]).includes(r.status as string)
    ? (r.status as ShipOnDemandStatus)
    : null;
  const startedAt = iso(r.startedAt);
  if (!id || !status || !startedAt) return null;
  const count = int(r.findingCount);
  return {
    id,
    status,
    verdict: str(r.verdict, 64),
    startedAt,
    finishedAt: iso(r.endedAt),
    baseBranch: str(r.baseBranch, 256),
    ...withBaseSource(r.baseSource),
    ...withBaseRemote(r.baseRemote),
    message: str(r.message, 4096),
    ranOn: str(r.ranOn, 255),
    findingCount: count !== null && count >= 0 ? count : 0,
    partial: r.partial === true,
    changesInProgress: r.changesInProgress === true,
    ...withEngineChoices(r.engineChoices),
    ...withOnDemandDiffOnly(r.diffOnly),
  };
}
/** Where the review's base came from; nothing when absent or unknown. */
function withBaseSource(raw: unknown): { baseSource?: ShipBaseSource } {
  return (SHIP_BASE_SOURCES as readonly unknown[]).includes(raw)
    ? { baseSource: raw as ShipBaseSource }
    : {};
}
/** Engine ids for Review with another engine; nothing when absent or malformed. */
function withEngineChoices(raw: unknown): { engineChoices?: string[] } {
  if (!Array.isArray(raw)) return {};
  return {
    engineChoices: raw
      .filter((e): e is string => typeof e === 'string' && /^[a-z0-9-]{1,40}$/.test(e))
      .slice(0, 8),
  };
}

function mapFindingReply(raw: unknown): ShipFindingReply | null {
  const r = rec(raw);
  const id = str(r.id, 128);
  const body = str(r.body, FINDING_REPLY_MAX);
  const createdAt = iso(r.createdAt);
  const kind = (SHIP_FINDING_REPLY_KINDS as readonly string[]).includes(r.kind as string)
    ? (r.kind as ShipFindingReplyKind)
    : null;
  if (!id || !body || !createdAt || !kind) return null;
  const outcome = (SHIP_FINDING_REPLY_OUTCOMES as readonly string[]).includes(r.outcome as string)
    ? (r.outcome as ShipFindingReplyOutcome)
    : null;
  return {
    id,
    kind,
    body,
    author: str(r.author, 256) ?? '',
    createdAt,
    ...(outcome ? { outcome } : {}),
  };
}

async function mapList<T>(raw: unknown, map: (item: unknown) => Promise<T | null>): Promise<T[]> {
  if (!Array.isArray(raw)) return [];
  const out: Array<T | null> = await Promise.all(raw.slice(0, 500).map(map));
  return out.filter((item): item is T => item !== null);
}

/**
 * Builds the extension's ship state from the Hub's `finalize-ship-state`
 * answer. `folder` is the session's local folder; null drops every location.
 */
export async function mapHubShipState(
  hub: unknown,
  ctx: { sessionId: string; folder: string | null; resolvePath?: ResolvePath },
): Promise<ShipState> {
  const resolve = ctx.resolvePath ?? resolveWorktreePath;
  // One realpath lookup per distinct path in this answer.
  const cache = new Map<string, Promise<WorktreePathResult>>();
  const cached: ResolvePath = (folder, requested) => {
    let hit = cache.get(requested);
    if (!hit) {
      hit = resolve(folder, requested);
      cache.set(requested, hit);
    }
    return hit;
  };
  const r = rec(hub);
  const state: ShipState = {
    version: SHIP_STATE_VERSION,
    sessionId: ctx.sessionId,
    hubReachable: true,
    run: mapRun(r.run),
    jobs: (Array.isArray(r.jobs) ? r.jobs.slice(0, 500) : [])
      .map(mapJob)
      .filter((j): j is ShipJob => j !== null),
    failures: await mapList(r.failures, (f) => mapFailure(f, ctx.folder, cached)),
    findings: await mapList(r.findings, (f) => mapFinding(f, ctx.folder, cached)),
  };
  const onDemandReview = mapOnDemandReview(r.onDemandReview);
  if (onDemandReview) state.onDemandReview = onDemandReview;
  return scrubShipState(state, ctx.folder);
}

// ── Text scrubbing ──────────────────────────────────────────────────────────
//
// Locations are mapped above, but free text from the Hub (failure messages,
// test names, finding bodies, failure reasons, job names) can quote paths
// too: a stack frame, `ENOENT: open '/runner/work/repo/x.ts'`. Every string
// in the state goes through scrubPaths before it reaches the extension.
//
// The rule is deny by default: every absolute path token is rewritten unless
// it is positively known not to be a filesystem path. Only two things are:
// a URL (`https://host/a/b`; a `file://` URL is a path and is rewritten), and
// a Hub API route (`/api/...`). A token counts as absolute wherever it
// starts after something that is not part of a word or a relative path, so
// `Error:/home/x`, `(C:\x)` and `\\server\share` are all caught, while
// `src/a.ts`, `and/or`, `7/10` and `#/settings` are not paths at all.

const URL_RE = /[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s'"<>`]*/g;
// Characters that end a path token. `:` ends one so a `:line:col` suffix stays outside.
const STOP = String.raw`\s'"()\[\]{}<>` + '`' + String.raw`,;:|*?`;
// What may come right before an absolute path: not a word character, not
// part of a relative path (`.`, `/`, `\`, `~`, `-`), not a hash route (`#`),
// and not the `…` a rewritten path starts with.
const LEAD = String.raw`(^|[^\w./\\~#…-])`;
const UNC_PATH = new RegExp(`${LEAD}(\\\\\\\\[^${STOP}\\\\]+(?:\\\\[^${STOP}\\\\]*)*)`, 'g');
const DRIVE_PATH = new RegExp(`${LEAD}([A-Za-z]:[\\\\/][^${STOP}]*)`, 'g');
const POSIX_PATH = new RegExp(`${LEAD}(\\/[^${STOP}]+)`, 'g');

function folderPrefixes(folder: string | null): string[] {
  if (!folder) return [];
  const f = folder.replace(/\\/g, '/').replace(/\/+$/, '');
  return f ? [`${f}/`] : [];
}

/** One absolute path made worktree-relative when it is under `folder`, else shortened to its tail. */
function scrubOnePath(raw: string, prefixes: string[]): string {
  const p = raw.replace(/\\/g, '/');
  for (const prefix of prefixes) {
    if (p.startsWith(prefix) && p.length > prefix.length) return p.slice(prefix.length);
  }
  const segs = p.split('/').filter((x) => x && !/^[A-Za-z]:$/.test(x));
  return segs.length ? `…/${segs.slice(-2).join('/')}` : '…';
}

function scrubSegment(text: string, prefixes: string[]): string {
  const fix = (_m: string, lead: string, p: string) => `${lead}${scrubOnePath(p, prefixes)}`;
  return text
    .replace(UNC_PATH, fix)
    .replace(DRIVE_PATH, fix)
    .replace(POSIX_PATH, (m: string, lead: string, p: string) =>
      p === '/api' || p.startsWith('/api/') ? m : fix(m, lead, p),
    );
}

/**
 * Replaces every absolute path in `text`: inside the session folder it
 * becomes worktree-relative, anywhere else (a runner, the Hub, another
 * laptop) it becomes `…/<last two segments>`, which still names the file
 * without saying where it lived. URLs and `/api/` routes are kept.
 */
export function scrubPaths(text: string, folder: string | null): string {
  const prefixes = folderPrefixes(folder);
  let out = '';
  let last = 0;
  for (const m of text.matchAll(URL_RE)) {
    const at = m.index ?? 0;
    out += scrubSegment(text.slice(last, at), prefixes);
    const url = m[0];
    if (/^file:\/\//i.test(url)) {
      // file:///abs, file://localhost/abs, file:///C:/abs: the rest is a local path.
      let p = url.replace(/^file:\/\/(localhost)?/i, '');
      if (/^\/[A-Za-z]:/.test(p)) p = p.slice(1);
      out += p ? scrubSegment(p, prefixes) : '';
    } else {
      // Keep scheme, host and path; a query or fragment can carry a path value.
      const cut = url.search(/[?#]/);
      out += cut < 0 ? url : url.slice(0, cut) + scrubSegment(url.slice(cut), prefixes);
    }
    last = at + url.length;
  }
  return out + scrubSegment(text.slice(last), prefixes);
}

function scrubValue<T>(value: T, folder: string | null, key = ''): T {
  // Mapped locations are already worktree-relative and checked; a PR link is a URL.
  if (key === 'location' || key === 'prUrl') return value;
  if (typeof value === 'string') return scrubPaths(value, folder) as T;
  if (Array.isArray(value)) return value.map((v) => scrubValue(v, folder)) as T;
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = scrubValue(v, folder, k);
    return out as T;
  }
  return value;
}

/** Every string field of the state through {@link scrubPaths}. */
export function scrubShipState(state: ShipState, folder: string | null): ShipState {
  return scrubValue(state, folder);
}

// ── Fetching ────────────────────────────────────────────────────────────────

/** Reads the session's ship state from its Hub with the key main holds for that Hub. */
export function createHubShipStateFetcher(deps: {
  getKey(hubUrl: string): string;
  fetch?: typeof fetch;
  timeoutMs?: number;
}) {
  const fetchImpl = deps.fetch ?? fetch;
  const timeoutMs = deps.timeoutMs ?? 10_000;
  return async function fetchShipState(target: EditorBridgeTarget): Promise<unknown> {
    const url = `${target.hubUrl.replace(/\/+$/, '')}/api/sessions/${encodeURIComponent(
      target.sessionId,
    )}/finalize-ship-state`;
    const res = await fetchImpl(url, {
      headers: { Accept: 'application/json', 'X-API-Key': deps.getKey(target.hubUrl) },
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status} from ${new URL(url).host}`);
    return (await res.json()) as unknown;
  };
}

// ── Following ───────────────────────────────────────────────────────────────

export interface ShipStateFollowersDeps {
  fetchShipState(target: EditorBridgeTarget): Promise<unknown>;
  /** The session's local folder, for mapping paths; null drops locations. */
  folderOf(sessionId: string): string | null;
  push(sessionId: string, body: EditorBridgeEventBody): Promise<EditorPushResult>;
  resolvePath?: ResolvePath;
  poll?: Partial<ShipStatePoll>;
  log?: (message: string) => void;
}

interface Follower {
  target: EditorBridgeTarget;
  stopped: boolean;
  timer: ReturnType<typeof setTimeout> | null;
  /** The poll running now, if any. */
  inFlight: Promise<void> | null;
  /** Last state built; null before the first answer. */
  state: ShipState | null;
  /** JSON of the last state pushed (or being pushed). */
  pushedJson: string | null;
  pushing: boolean;
  /** A newer state arrived during a push, or a replay was asked for. */
  pushAgain: boolean;
  reachable: boolean;
  idleDelay: number;
  offlineDelay: number;
  /** Counts answers from the Hub that became `state`, so refresh can tell a fresh one from the last one. */
  answers: number;
}

export function createShipStateFollowers(deps: ShipStateFollowersDeps) {
  const log = deps.log ?? (() => {});
  const poll: ShipStatePoll = { ...SHIP_STATE_POLL, ...deps.poll };
  const followers = new Map<string, Follower>();

  function schedule(f: Follower, ms: number): void {
    if (f.stopped) return;
    if (f.timer) clearTimeout(f.timer);
    f.timer = setTimeout(() => {
      f.timer = null;
      void runPoll(f);
    }, ms);
    f.timer.unref?.();
  }

  function sendLatest(f: Follower, force = false): void {
    if (f.stopped || !f.state) return;
    if (f.pushing) {
      f.pushAgain = f.pushAgain || force || JSON.stringify(f.state) !== f.pushedJson;
      return;
    }
    const json = JSON.stringify(f.state);
    if (!force && json === f.pushedJson) return;
    f.pushing = true;
    f.pushAgain = false;
    f.pushedJson = json;
    const state = f.state;
    void deps
      .push(f.target.sessionId, { type: 'shipState', state })
      .catch((err: unknown) => ({ ok: false as const, error: errorText(err) }))
      .then((result) => {
        f.pushing = false;
        // Not delivered: the extension reconnecting replays it.
        if (!result.ok)
          log(`[ship-state] ${f.target.sessionId}: push not delivered (${result.error})`);
        if (f.pushAgain) sendLatest(f, true);
      });
  }

  async function pollOnce(f: Follower): Promise<void> {
    let raw: unknown;
    try {
      raw = await deps.fetchShipState(f.target);
    } catch (err) {
      if (f.stopped) return;
      if (f.reachable) {
        f.reachable = false;
        f.offlineDelay = poll.offlineMinMs;
        log(`[ship-state] ${f.target.sessionId}: Hub unreachable (${errorText(err)}); retrying`);
        // Before any answer there is no run to show, only that the Hub is down.
        f.state = f.state
          ? { ...f.state, hubReachable: false }
          : {
              version: SHIP_STATE_VERSION,
              sessionId: f.target.sessionId,
              hubReachable: false,
              run: null,
              jobs: [],
              failures: [],
              findings: [],
            };
        sendLatest(f);
      } else {
        f.offlineDelay = Math.min(f.offlineDelay * 2, poll.offlineMaxMs);
      }
      schedule(f, f.offlineDelay);
      return;
    }
    if (f.stopped) return;
    if (!f.reachable) {
      f.reachable = true;
      log(`[ship-state] ${f.target.sessionId}: Hub reachable again`);
    }
    const state = await mapHubShipState(raw, {
      sessionId: f.target.sessionId,
      folder: deps.folderOf(f.target.sessionId),
      ...(deps.resolvePath ? { resolvePath: deps.resolvePath } : {}),
    });
    if (f.stopped) return;
    const changed = JSON.stringify(state) !== JSON.stringify(f.state);
    f.state = state;
    f.answers++;
    sendLatest(f);
    if (state.run?.active || state.onDemandReview?.status === 'running') {
      f.idleDelay = poll.idleMinMs;
      schedule(f, poll.activeMs);
    } else if (state.run && watchingMerge(state.run, poll.mergeWatchMs)) {
      f.idleDelay = poll.idleMinMs;
      schedule(f, poll.idleMinMs);
    } else {
      f.idleDelay = changed ? poll.idleMinMs : Math.min(f.idleDelay * 2, poll.idleMaxMs);
      schedule(f, f.idleDelay);
    }
  }

  function runPoll(f: Follower): Promise<void> {
    if (f.stopped) return Promise.resolve();
    if (f.inFlight) return f.inFlight;
    if (f.timer) {
      clearTimeout(f.timer);
      f.timer = null;
    }
    const p = pollOnce(f)
      .catch((err: unknown) => {
        log(`[ship-state] ${f.target.sessionId}: ${errorText(err)}`);
        schedule(f, poll.idleMaxMs);
      })
      .finally(() => {
        f.inFlight = null;
      });
    f.inFlight = p;
    return p;
  }

  /** Start following a window's session; a second start for the same session is a no-op. */
  function start(target: EditorBridgeTarget): void {
    if (followers.has(target.sessionId)) return;
    const f: Follower = {
      target,
      stopped: false,
      timer: null,
      inFlight: null,
      state: null,
      pushedJson: null,
      pushing: false,
      pushAgain: false,
      reachable: true,
      idleDelay: poll.idleMinMs,
      offlineDelay: poll.offlineMinMs,
      answers: 0,
    };
    followers.set(target.sessionId, f);
    void runPoll(f);
  }

  /** The window closed: stop polling and forget the state. */
  function stop(sessionId: string): void {
    const f = followers.get(sessionId);
    if (!f) return;
    f.stopped = true;
    if (f.timer) clearTimeout(f.timer);
    f.timer = null;
    followers.delete(sessionId);
  }

  /**
   * The current state, for the extension's `shipState` request. Waits for the
   * first answer when none has come yet; null when the session is not followed.
   */
  async function current(sessionId: string): Promise<ShipState | null> {
    const f = followers.get(sessionId);
    if (!f) return null;
    if (!f.state) await runPoll(f);
    return f.state;
  }

  /**
   * Poll now and return the state the Hub just answered. A poll already
   * running may predate the caller's change, so this waits for it and polls
   * again. Null when this poll got no answer (the Hub is unreachable, or the
   * session is not followed): the last state seen is not returned in its
   * place, because callers decide on it before changing the session.
   */
  async function refresh(sessionId: string): Promise<ShipState | null> {
    const f = followers.get(sessionId);
    if (!f) return null;
    if (f.inFlight) await f.inFlight;
    f.idleDelay = poll.idleMinMs;
    const before = f.answers;
    await runPoll(f);
    return f.answers > before && f.state?.hubReachable ? f.state : null;
  }

  /** The extension (re)connected: push the current state again. */
  function replay(sessionId: string): void {
    const f = followers.get(sessionId);
    if (f) sendLatest(f, true);
  }

  function stopAll(): void {
    for (const id of [...followers.keys()]) stop(id);
  }

  return {
    start,
    stop,
    current,
    refresh,
    replay,
    stopAll,
    sessions: () => [...followers.keys()],
  };
}

export type ShipStateFollowers = ReturnType<typeof createShipStateFollowers>;

/** Keep checking a PR waiting to merge without backing off, for a while after the push. */
function watchingMerge(run: ShipRun, windowMs: number): boolean {
  if (!shipRunAwaitingMerge(run)) return false;
  const pushedAt = run.finishedAt ? Date.parse(run.finishedAt) : NaN;
  return Number.isNaN(pushedAt) || Date.now() - pushedAt < windowMs;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
