/**
 * A person's desktop machines are theirs: the Hub never tells another user
 * which machine a session, an epic or a Finalize run runs on.
 *
 * Every REST JSON response (`machinePrivacyMiddleware`) and every WebSocket
 * event (`websocket.ts`) is rewritten per viewer in two layers:
 *
 * 1. Machine fields (`RULES`), everywhere: a row that names a machine in any
 *    of its machine fields (snake_case rows, or `machineId` / `machineName`
 *    objects such as a preview's `runsOn`), whose machine is not the
 *    viewer's, has the id dropped and the name replaced with "another
 *    person's computer". Ownership comes from the row's owner field, or from
 *    the machine id; an owner that cannot be found counts as someone else.
 * 2. Prose about one session, only there: a response under a session path
 *    (`SESSION_PATHS`: the session, its messages' events, its tasks, its
 *    Finalize runs and starting Finalize), a session row (`id` with its agent and owner), an
 *    event carrying a `sessionId`, a row carrying a `session_id` (a
 *    message, a Finalize run), or an object whose nested
 *    objects name one session (a notification's `data.sessionId`) is about
 *    that session. For a viewer who may not read some of the machines that
 *    session can name (where it ran, its Finalize runs, its epic's target
 *    and workers, now or before), those are replaced in every string of the
 *    payload except values under structural keys (`isStructuralKey`), and
 *    streamed pieces are withheld (`FRAGMENT_FIELDS`). Text with no such
 *    provenance (notes, wiki pages, card descriptions) is never rewritten.
 */
import type { NextFunction, Request, Response } from 'express';
import type { AuthenticatedRequest } from '../auth.js';
import { isLocalBundledServer } from '../auth.js';
import { getDb } from '../db.js';
import { desktopRunnerRegistry } from './registry.js';

export const OTHER_PERSONS_COMPUTER = "another person's computer";

/** A viewer id that matches no user: owns no machine, so every machine is withheld. */
export const NO_VIEWER = '\u0000nobody';

const MAX_DEPTH = 12;

type Obj = Record<string, unknown>;

const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v);

/** A machine the Hub knows of, and whose it is (null when no owner is known). */
export interface KnownMachine {
  userId: string | null;
  machineId: string | null;
  machineName: string | null;
}

/** What one viewer may know. */
interface ViewerContext {
  viewer: string;
  /** Owner of each known machine id (`AMBIGUOUS` when more than one user reported it). */
  ownerOf: ReadonlyMap<string, string>;
  /**
   * Owner of the session the current row is about, when it is about one
   * (null when that session has no known owner); undefined otherwise.
   */
  sessionOwner?: string | null;
  /** Machine names and ids to replace in prose, when the payload is about another person's session. */
  scoped: Redaction | null;
  /** Looks up the session a row belongs to (`session_id` / `sessionId`); null to skip. */
  scopeOf: ((sessionId: string) => SessionScope | null) | null;
  /** Per-call cache of the session scope by session id. */
  scopedBySession: Map<string, { scoped: Redaction | null; owner: string | null }>;
}

/** Owner of a machine id that more than one user reported: matches no viewer. */
const AMBIGUOUS = '\u0000ambiguous';

/**
 * One kind of payload row that can name a machine. A row is rewritten when
 * ANY of its `identifying` fields is set and the machine is not the
 * viewer's, so a name or id left behind after the main field was cleared
 * (a handed-off session keeps its machine name, a cleared card wait keeps
 * its machine) is withheld too.
 */
interface MachineRule {
  /** Fields that name or identify the machine. */
  identifying: readonly string[];
  /** Fields holding whose machine it is, the first present wins. */
  owner: string | readonly string[];
  /** Field holding the machine id, to find the owner when the row has no owner field. */
  machineId: string | null;
  redact(o: Obj): Obj;
}

const str = (v: unknown): string => (typeof v === 'string' ? v : '');

/** Replace a machine's name and id in display text with the neutral label. */
export function scrubMachine(text: string, ...names: Array<string | null | undefined>): string {
  let out = text;
  for (const name of names) {
    const n = name?.trim();
    if (n) out = out.split(n).join(OTHER_PERSONS_COMPUTER);
  }
  return out;
}

/** Wait text for a machine that is not the viewer's: its own machine scrubbed, or replaced whole. */
function scrubWait(o: Obj, field: string, ...names: string[]): Obj {
  const text = str(o[field]);
  if (!text) return {};
  if (names.some((n) => n.trim())) return { [field]: scrubMachine(text, ...names) };
  return { [field]: `Waiting for ${OTHER_PERSONS_COMPUTER}` };
}

const RULES: readonly MachineRule[] = [
  {
    // Sessions run on their owner's machine; Finalize runs carry the same
    // fields without an owner.
    identifying: ['runner_machine_id', 'runner_machine_name'],
    owner: 'owner_user_id',
    machineId: 'runner_machine_id',
    redact: (o) => ({
      ...o,
      runner_machine_id: null,
      runner_machine_name: OTHER_PERSONS_COMPUTER,
      runner_machine_other_person: true,
    }),
  },
  {
    // Epics: where the workers run.
    identifying: ['run_target_machine_id', 'run_target_machine_name', 'run_target_wait'],
    owner: 'run_target_user_id',
    machineId: null,
    redact: (o) => ({
      ...o,
      run_target_machine_id: null,
      // Only a set target reads as one; a leftover name or wait alone does not.
      ...(str(o.run_target_machine_id)
        ? { run_target_machine_name: OTHER_PERSONS_COMPUTER, run_target_other_person: true }
        : { run_target_machine_name: null }),
      ...scrubWait(
        o,
        'run_target_wait',
        str(o.run_target_machine_name),
        str(o.run_target_machine_id),
      ),
    }),
  },
  {
    // Epics: the offline machine the manager session waits for.
    identifying: ['manager_waiting_for_machine'],
    owner: 'manager_waiting_for_machine_user_id',
    machineId: null,
    redact: (o) => ({ ...o, manager_waiting_for_machine: OTHER_PERSONS_COMPUTER }),
  },
  {
    // Cards: why the card waits on its epic's or worker's machine.
    identifying: ['machine_wait', 'machine_wait_machine_id', 'machine_wait_machine_name'],
    owner: 'machine_wait_user_id',
    machineId: 'machine_wait_machine_id',
    redact: (o) => ({
      ...o,
      ...scrubWait(
        o,
        'machine_wait',
        str(o.machine_wait_machine_name),
        str(o.machine_wait_machine_id),
      ),
      machine_wait_machine_id: null,
      machine_wait_machine_name: null,
    }),
  },
  {
    // Objects that name a machine directly: a preview's `runsOn`, an epic's
    // run target, a machine in a picker or a runner listing.
    identifying: ['machineId', 'machineName'],
    // A runner status event names its owner as `ownerUserId`.
    owner: ['userId', 'ownerUserId'],
    machineId: 'machineId',
    redact: (o) => ({
      ...o,
      machineId: null,
      machineName: OTHER_PERSONS_COMPUTER,
      otherPerson: true,
    }),
  },
];

/** Every field that can name a machine, for the serialized pre-check. */
export const MACHINE_IDENTIFYING_FIELDS: readonly string[] = RULES.flatMap((r) => r.identifying);

/** The text fields of a streamed piece (a partial or thinking frame), withheld whole. */
const TEXT_FIELDS: ReadonlySet<string> = new Set([
  'content',
  'message',
  'error',
  'detail',
  'reason',
  'note',
  'summary',
  'text',
  'machine',
  'ranOn',
  'phaseDetail',
  'failureReason',
  'failure_reason',
  'logTail',
]);

/**
 * In a payload about a session the viewer may not fully read, every string
 * is scrubbed of that session's other-people machines, whatever its key, so
 * a new shape (a poller's `machine.name`, a skip reason) is covered without
 * being listed. Values under structural keys are never rewritten: ids,
 * types and kinds, statuses, enums, timestamps, URLs, paths, branches,
 * hashes. A machine named like one of those values ("cloud") cannot change
 * them.
 */
const STRUCTURAL_KEY =
  /^(?:id|ids|type|kind|status|state|role|engine|model|mode|phase|level|seq|timestamp|url|path|branch|sha|hash|cwd|color|icon|source|trigger|verdict|op|action|method|event_type|parent_kind)$|(?:_id|Id|_ids|Ids|_at|At|_url|Url|_path|Path|_kind|Kind|_type|Type|_status|Status|_state|State|_mode|Mode|_sha|Sha|_branch|Branch|_engine|Engine|_model|Model|_level|Level|_phase|Phase|_key|Key)$/;

export function isStructuralKey(key: string): boolean {
  return STRUCTURAL_KEY.test(key);
}

/**
 * Stored as JSON strings (message metadata, a Finalize run's phase detail, a
 * stored stream event's payload):
 * read, rewritten like any payload, and written back.
 */
const JSON_TEXT_FIELDS: ReadonlySet<string> = new Set(['metadata', 'phase_detail', 'payload']);

/**
 * Whose machine a row names: its own owner field; else the owner of the
 * session the row is about (a session runs, previews and finalizes on its
 * owner's machine); else the machine id's owner when only one user has
 * reported that id. Anything else is unknown and counts as someone else's.
 */
function ownerOfRow(o: Obj, rule: MachineRule, ctx: ViewerContext): string | null | undefined {
  for (const field of typeof rule.owner === 'string' ? [rule.owner] : rule.owner) {
    if (field in o) return (o[field] as string | null | undefined) ?? null;
  }
  if (ctx.sessionOwner !== undefined) return ctx.sessionOwner;
  const id = rule.machineId ? str(o[rule.machineId]) : '';
  return id ? ctx.ownerOf.get(id) : undefined;
}

function applyRule(o: Obj, rule: MachineRule, ctx: ViewerContext): Obj | null {
  if (!rule.identifying.some((f) => str(o[f]))) return null;
  // Unknown owner (no owner field, machine not known) counts as someone else.
  if (ownerOfRow(o, rule, ctx) === ctx.viewer) return null;
  return rule.redact(o);
}

const escapeRe = (t: string) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Whole-word matcher for these names and ids (no letter or digit right before or after). */
function wholeWords(terms: Iterable<string>): RegExp | null {
  const set = new Set<string>();
  for (const raw of terms) {
    const t = raw.trim();
    if (!t) continue;
    set.add(t);
    // As it appears inside serialized JSON.
    set.add(JSON.stringify(t).slice(1, -1));
  }
  if (set.size === 0) return null;
  const sorted = [...set].sort((a, b) => b.length - a.length).map(escapeRe);
  return new RegExp(`(?<![\\p{L}\\p{N}_])(?:${sorted.join('|')})(?![\\p{L}\\p{N}_])`, 'gu');
}

function scrubProse(text: string, re: RegExp): string {
  re.lastIndex = 0;
  if (!re.test(text)) return text;
  re.lastIndex = 0;
  return text.replace(re, OTHER_PERSONS_COMPUTER);
}

/**
 * A stored JSON string is a payload like any other: always parsed and
 * walked, never judged by whether it contains a whole machine name, since a
 * stored partial event holds only a piece of one and its machine fields
 * need the same rules as live ones.
 */
function scrubJsonText(text: string, ctx: ViewerContext): string {
  const head = text.trimStart()[0];
  if (head !== '{' && head !== '[') {
    return ctx.scoped ? scrubProse(text, ctx.scoped.re) : text;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return ctx.scoped ? scrubProse(text, ctx.scoped.re) : text;
  }
  const next = walk(parsed, ctx, 0);
  return next === parsed ? text : JSON.stringify(next);
}

function scrubProseValue(value: unknown, re: RegExp): unknown {
  if (typeof value === 'string') return scrubProse(value, re);
  if (!Array.isArray(value)) return value;
  let copy: unknown[] | null = null;
  value.forEach((v, i) => {
    if (typeof v !== 'string') return;
    const next = scrubProse(v, re);
    if (next !== v) {
      copy ??= value.slice();
      copy[i] = next;
    }
  });
  return copy ?? value;
}

/** What one viewer must not read in a session's text: other people's machines. */
interface Redaction {
  /** Their names and ids as whole words. */
  re: RegExp;
  /** The same names and ids, for holding back a trailing partial name. */
  terms: string[];
}

const scopeWords = new WeakMap<SessionScope, Map<string, Redaction | null>>();

/**
 * The machines a session's prose may name that `viewer` does not own;
 * compiled once per scope and viewer, null when there are none. A machine
 * with no known owner counts as someone else's.
 */
function scopedRegex(scope: SessionScope | null | undefined, viewer: string): Redaction | null {
  if (!scope) return null;
  let byViewer = scopeWords.get(scope);
  if (!byViewer) {
    byViewer = new Map();
    scopeWords.set(scope, byViewer);
  }
  if (!byViewer.has(viewer)) {
    const terms = scope.machines
      .filter((m) => m.userId !== viewer)
      .flatMap((m) => m.terms)
      .map((t) => t.trim())
      .filter(Boolean);
    const re = wholeWords(terms);
    byViewer.set(viewer, re ? { re, terms } : null);
  }
  return byViewer.get(viewer) ?? null;
}

/**
 * Streamed text arrives in pieces, so a machine name can be split across
 * events. For a viewer who must not read it: a piece on its own (`chunk`,
 * the text of a `partial` or `thinking` event) is withheld, since no piece
 * can be judged alone; streaming cumulative text (`content` of a `stream`
 * event) is scrubbed and loses any trailing text that could be the start of
 * a withheld name, which the next event completes and scrubs. Complete text
 * (final frames, stored messages) is scrubbed as usual.
 */
const FRAGMENT_FIELDS: ReadonlySet<string> = new Set(['chunk']);

function isFragmentEvent(o: Obj): boolean {
  return o.partial === true || o.type === 'thinking';
}

/** Drop a trailing piece of `text` that starts a whole word and could begin one of `terms`. */
export function holdBackPartialName(text: string, terms: readonly string[]): string {
  let cut = text.length;
  for (const term of terms) {
    const max = Math.min(term.length - 1, text.length);
    for (let n = max; n > 0; n--) {
      const start = text.length - n;
      if (start >= cut) continue;
      if (!term.startsWith(text.slice(start))) continue;
      const before = start > 0 ? text[start - 1] : '';
      if (before && /[\p{L}\p{N}_]/u.test(before)) continue;
      cut = start;
      break;
    }
  }
  return cut === text.length ? text : text.slice(0, cut);
}

function scopedFor(
  sessionId: string,
  ctx: ViewerContext,
): { scoped: Redaction | null; owner: string | null } {
  let hit = ctx.scopedBySession.get(sessionId);
  if (!hit) {
    const scope = ctx.scopeOf?.(sessionId) ?? null;
    hit = { scoped: scopedRegex(scope, ctx.viewer), owner: scope?.ownerUserId ?? null };
    ctx.scopedBySession.set(sessionId, hit);
  }
  return hit;
}

/**
 * A sessions row (as the session list, a session read or a session-updated
 * event carries it): identified by `id`, with its agent and owner columns.
 */
function isSessionRow(o: Obj): boolean {
  return !!str(o.id) && !!str(o.agent_id) && 'owner_user_id' in o;
}

/** The session an object is about by itself: a session row, or a row naming its session. */
function ownSessionId(o: Obj): string {
  return str(o.session_id) || str(o.sessionId) || (isSessionRow(o) ? str(o.id) : '');
}

const NESTED_SESSION_DEPTH = 3;

/**
 * The one session named inside an object's nested objects (not lists), or
 * ''. A notification carries its session in `data.sessionId` beside the
 * title and body that describe it, so the whole notification is about that
 * session. A list may hold rows of many sessions; each row scopes itself.
 */
function nestedSessionId(o: Obj, depth: number): string {
  if (depth >= NESTED_SESSION_DEPTH) return '';
  let found = '';
  for (const child of Object.values(o)) {
    if (!isObj(child)) continue;
    const id = ownSessionId(child) || nestedSessionId(child, depth + 1);
    if (!id) continue;
    if (found && found !== id) return '';
    found = id;
  }
  return found;
}

function walk(value: unknown, ctx: ViewerContext, depth: number): unknown {
  if (depth > MAX_DEPTH || !value || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    let copy: unknown[] | null = null;
    for (let i = 0; i < value.length; i++) {
      const next = walk(value[i], ctx, depth + 1);
      if (next !== value[i]) {
        copy ??= value.slice();
        copy[i] = next;
      }
    }
    return copy ?? value;
  }
  if (!isObj(value)) return value;
  // Dates, Buffers and other class instances are not payload rows.
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return value;
  // A row that says which session it belongs to (a message, a Finalize run)
  // is about that session, wherever it appears.
  const rowSession = ownSessionId(value) || nestedSessionId(value, 0);
  if (rowSession && ctx.scopeOf) {
    const { scoped, owner } = scopedFor(rowSession, ctx);
    ctx = { ...ctx, scoped, sessionOwner: owner };
  }
  let obj: Obj = value;
  for (const rule of RULES) obj = applyRule(obj, rule, ctx) ?? obj;
  const fragment = isFragmentEvent(obj);
  const streaming = obj.type === 'stream';
  let copy: Obj | null = obj === value ? null : obj;
  for (const key of Object.keys(obj)) {
    const child = obj[key];
    let next: unknown = child;
    const prose =
      typeof child === 'string' ||
      (Array.isArray(child) && child.every((v) => typeof v === 'string'));
    const red = ctx.scoped;
    if (
      red &&
      typeof child === 'string' &&
      (FRAGMENT_FIELDS.has(key) || (fragment && TEXT_FIELDS.has(key)))
    ) {
      next = '';
    } else if (red && streaming && key === 'content' && typeof child === 'string') {
      next = holdBackPartialName(scrubProse(child, red.re), red.terms);
    } else if (typeof child === 'string' && JSON_TEXT_FIELDS.has(key)) {
      next = scrubJsonText(child, ctx);
    } else if (prose && red && !isStructuralKey(key)) {
      next = scrubProseValue(child, red.re);
    } else if (child && typeof child === 'object' && !prose) {
      next = walk(child, ctx, depth + 1);
    }
    if (next !== child) {
      copy ??= { ...obj };
      copy[key] = next;
    }
  }
  return copy ?? value;
}

/** Whose session a payload is about, and the machines it ran on. */
export interface SessionScope {
  ownerUserId: string | null;
  /**
   * Every machine the session's text may name, each with its owner: where it
   * runs and where its Finalize runs ran, and for a session tied to an epic
   * (its manager, a session linked to it, a worker on one of its cards) the
   * epic's run target, its cards' machine waits and its workers' machines.
   */
  machines: Array<{ userId: string | null; terms: string[] }>;
}

/*
 * Caches of the machine-owner index and of session scopes, one set per
 * database handle (each organization has its own database, and two can hold
 * the same version number). They hold only while that database's
 * `machine_privacy_version` is unchanged: the triggers that record machines
 * and session/epic ties bump it in the same transaction (db.ts), so a write
 * anywhere invalidates them without any caller having to. Connected runners
 * are not in the database; a connect drops every set.
 */
type Db = ReturnType<typeof getDb>;
interface Caches {
  version: number | null;
  index: Map<string, string> | null;
  scopes: Map<string, SessionScope | null>;
}
let caches = new WeakMap<Db, Caches>();
const MAX_CACHED_SCOPES = 2_000;

/** Drop cached machines and sessions for every database. */
export function invalidateMachineIndex(): void {
  caches = new WeakMap();
}

desktopRunnerRegistry.on('connect', invalidateMachineIndex);

/** The triggers' write counter, or null when it cannot be read (then nothing is cached). */
function privacyVersion(db: Db): number | null {
  try {
    const row = db.prepare('SELECT v FROM machine_privacy_version LIMIT 1').get() as
      | { v: number }
      | undefined;
    return row ? row.v : null;
  } catch {
    return null;
  }
}

/** This database's caches, emptied when it recorded a change since they were filled; null when uncacheable. */
function freshCaches(db: Db): Caches | null {
  const v = privacyVersion(db);
  if (v === null) return null;
  let c = caches.get(db);
  if (!c || c.version !== v) {
    c = { version: v, index: null, scopes: new Map() };
    caches.set(db, c);
  }
  return c;
}

function loadKnownMachines(db: Db): KnownMachine[] {
  const out: KnownMachine[] = desktopRunnerRegistry.listAllMachines();
  try {
    const rows = db
      .prepare(
        `SELECT owner_user_id AS userId, runner_machine_id AS machineId, runner_machine_name AS machineName
           FROM sessions WHERE runner_machine_id IS NOT NULL
         UNION SELECT run_target_user_id, run_target_machine_id, run_target_machine_name
           FROM kanban_epics WHERE run_target_machine_id IS NOT NULL
         UNION SELECT machine_wait_user_id, machine_wait_machine_id, machine_wait_machine_name
           FROM kanban_cards WHERE machine_wait_machine_id IS NOT NULL
         UNION SELECT s.owner_user_id, f.runner_machine_id, f.runner_machine_name
           FROM finalize_runs f LEFT JOIN sessions s ON s.id = f.session_id
          WHERE f.runner_machine_id IS NOT NULL
         UNION SELECT NULLIF(user_id, ''), machine_id, NULLIF(machine_name, '')
           FROM machine_mentions WHERE machine_id != ''`,
      )
      .all() as KnownMachine[];
    out.push(...rows);
  } catch (err) {
    console.error('[machine-privacy] could not list known machines:', (err as Error).message);
  }
  return out;
}

function ownerMap(machines: readonly KnownMachine[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const m of machines) {
    if (!m.machineId || !m.userId) continue;
    const seen = map.get(m.machineId);
    map.set(m.machineId, seen === undefined || seen === m.userId ? m.userId : AMBIGUOUS);
  }
  return map;
}

/**
 * Owner per machine id. Machine ids come from each desktop app, so two users
 * can report the same one; such an id gets `AMBIGUOUS` and fails closed.
 */
function ownersOf(
  machines: readonly KnownMachine[] | undefined,
  db: Db,
): ReadonlyMap<string, string> {
  if (machines) return ownerMap(machines);
  const c = freshCaches(db);
  if (c?.index) return c.index;
  const built = ownerMap(loadKnownMachines(db));
  if (c) c.index = built;
  return built;
}

/**
 * The session a payload is about, read from `db` (the active organization's
 * database by default), cached until that database records a change.
 */
export function sessionScope(sessionId: string, db: Db = getDb()): SessionScope | null {
  const c = freshCaches(db);
  if (c?.scopes.has(sessionId)) return c.scopes.get(sessionId) ?? null;
  let scope: SessionScope | null;
  try {
    scope = readSessionScope(sessionId, db);
  } catch (err) {
    console.error('[machine-privacy] could not read a session:', (err as Error).message);
    return null;
  }
  if (!c) return scope;
  if (c.scopes.size >= MAX_CACHED_SCOPES) c.scopes.clear();
  c.scopes.set(sessionId, scope);
  return scope;
}

type MachineRow = {
  user_id: string | null;
  machine_id: string | null;
  machine_name: string | null;
};

function readSessionScope(sessionId: string, db: Db): SessionScope | null {
  const row = db
    .prepare(
      `SELECT owner_user_id, runner_machine_id, runner_machine_name, linked_epic_id, worker_card_id
         FROM sessions WHERE id = ?`,
    )
    .get(sessionId) as
    | {
        owner_user_id: string | null;
        runner_machine_id: string | null;
        runner_machine_name: string | null;
        linked_epic_id: string | null;
        worker_card_id: string | null;
      }
    | undefined;
  if (!row) return null;
  const rows: MachineRow[] = [
    {
      user_id: row.owner_user_id,
      machine_id: row.runner_machine_id,
      machine_name: row.runner_machine_name,
    },
  ];
  // Finalize runs of the session ran on its owner's machine.
  rows.push(
    ...(db
      .prepare(
        `SELECT DISTINCT ? AS user_id, runner_machine_id AS machine_id, runner_machine_name AS machine_name
           FROM finalize_runs
          WHERE session_id = ? AND (runner_machine_id IS NOT NULL OR runner_machine_name IS NOT NULL)`,
      )
      .all(row.owner_user_id, sessionId) as MachineRow[]),
  );
  // The epics the session's text can talk about, now or at any time before.
  const epicIds = (
    db
      .prepare(
        `SELECT id FROM kanban_epics WHERE manager_session_id = ?
         UNION SELECT id FROM kanban_epics WHERE id = ?
         UNION SELECT epic_id FROM kanban_cards WHERE id = ? AND epic_id IS NOT NULL
         UNION SELECT epic_id FROM session_epic_links WHERE session_id = ?`,
      )
      .all(sessionId, row.linked_epic_id, row.worker_card_id, sessionId) as Array<{ id: string }>
  ).map((r) => r.id);
  for (const epicId of epicIds) {
    rows.push(
      ...(db
        .prepare(
          `SELECT run_target_user_id AS user_id, run_target_machine_id AS machine_id,
                  run_target_machine_name AS machine_name
             FROM kanban_epics WHERE id = ? AND run_target_machine_id IS NOT NULL
           UNION SELECT machine_wait_user_id, machine_wait_machine_id, machine_wait_machine_name
             FROM kanban_cards WHERE epic_id = ? AND machine_wait_machine_id IS NOT NULL
           UNION SELECT s.owner_user_id, s.runner_machine_id, s.runner_machine_name
             FROM sessions s JOIN kanban_cards c ON s.worker_card_id = c.id
            WHERE c.epic_id = ? AND (s.runner_machine_id IS NOT NULL OR s.runner_machine_name IS NOT NULL)`,
        )
        .all(epicId, epicId, epicId) as MachineRow[]),
    );
  }
  // Every machine the session or those epics were ever tied to: text written
  // while a machine was current keeps naming it after the target changes.
  const mentions = db.prepare(
    `SELECT NULLIF(user_id, '') AS user_id, NULLIF(machine_id, '') AS machine_id,
            NULLIF(machine_name, '') AS machine_name
       FROM machine_mentions WHERE scope_kind = ? AND scope_id = ?`,
  );
  rows.push(...(mentions.all('session', sessionId) as MachineRow[]));
  for (const epicId of epicIds) rows.push(...(mentions.all('epic', epicId) as MachineRow[]));
  const machines = rows
    .map((r) => ({
      userId: r.user_id,
      terms: [r.machine_id, r.machine_name].filter((t): t is string => !!t?.trim()),
    }))
    .filter((m) => m.terms.length > 0);
  return { ownerUserId: row.owner_user_id, machines };
}

/**
 * REST paths whose resource belongs to one session, and how to find it:
 * the session itself, or a row that names its session. A response under any
 * of them is about that session. Add a path here when a route serves a
 * session's text under another id.
 */
const SESSION_PATHS: ReadonlyArray<{ re: RegExp; lookup: string | null }> = [
  { re: /^\/api\/sessions\/([^/]+)/, lookup: null },
  // A message's events and its legacy delegations.
  {
    re: /^\/api\/(?:messages|delegations)\/([^/]+)/,
    lookup: 'SELECT session_id FROM messages WHERE id = ?',
  },
  { re: /^\/api\/tasks\/([^/]+)/, lookup: 'SELECT session_id FROM background_tasks WHERE id = ?' },
  {
    re: /^\/api\/(?:finalize-runs|projects\/[^/]+\/finalize)\/([^/]+)/,
    lookup: 'SELECT session_id FROM finalize_runs WHERE id = ?',
  },
  // Starting Finalize: its refusals say where the session runs.
  { re: /^\/api\/projects\/[^/]+\/sessions\/([^/]+)\/finalize\/?$/, lookup: null },
  {
    re: /^\/api\/projects\/[^/]+\/cards\/([^/]+)\/finalize\/?$/,
    lookup: 'SELECT session_id FROM kanban_cards WHERE id = ?',
  },
];

/**
 * The session a REST path is about: `undefined` when the path is not about a
 * session, null when it is but the session cannot be found (fails closed).
 */
export function sessionIdFromPath(path: string): string | null | undefined {
  for (const { re, lookup } of SESSION_PATHS) {
    const m = re.exec(path);
    if (!m) continue;
    let id: string;
    try {
      id = decodeURIComponent(m[1]);
    } catch {
      return null;
    }
    if (!lookup) return id;
    try {
      const row = getDb().prepare(lookup).get(id) as { session_id: string | null } | undefined;
      return row?.session_id ?? null;
    } catch {
      return null;
    }
  }
  return undefined;
}

export interface RedactOptions {
  /** Machines and owners to judge by; defaults to every machine the Hub knows of. */
  machines?: readonly KnownMachine[];
  /** The session the payload is about, when it is about one. */
  scope?: SessionScope | null;
  /** Finds the session of a row that names one; defaults to the database. */
  scopeOf?: ((sessionId: string) => SessionScope | null) | null;
  /** The database the payload came from; defaults to the active organization's. */
  db?: Db;
}

function contextFor(viewer: string, opts: RedactOptions): ViewerContext {
  const db = opts.db ?? getDb();
  return {
    viewer,
    ownerOf: ownersOf(opts.machines, db),
    scoped: scopedRegex(opts.scope, viewer),
    ...(opts.scope !== undefined ? { sessionOwner: opts.scope?.ownerUserId ?? null } : {}),
    scopeOf: opts.scopeOf === undefined ? (id: string) => sessionScope(id, db) : opts.scopeOf,
    scopedBySession: new Map(),
  };
}

/**
 * The payload as `viewerUserId` may see it. Unchanged objects are returned
 * as-is (copy on write). A null viewer (no signed-in user: the global key,
 * no-auth installs) sees everything.
 */
export function redactForeignMachines<T>(
  value: T,
  viewerUserId: string | null | undefined,
  opts: RedactOptions = {},
): T {
  if (!viewerUserId) return value;
  return walk(value, contextFor(viewerUserId, opts), 0) as T;
}

// Also inside a JSON string (`\"machineId\":\"`).
const MACHINE_FIELD = new RegExp(
  `\\\\?"(?:${RULES.flatMap((r) => r.identifying).join('|')})\\\\?":\\\\?"`,
);

const SESSION_ROW_FIELD = /"owner_user_id":/;
const SESSION_ID_FIELD = /"(?:session_id|sessionId)":"((?:[^"\\]|\\.)*)"/g;

/**
 * Cheap pre-check on a serialized payload before walking it for one viewer:
 * it holds a machine field, or some row in it, at any depth, is about a
 * session that can name a machine the viewer does not own.
 */
export function mayNameMachine(
  serialized: string,
  viewerUserId?: string | null,
  scopeOf: ((sessionId: string) => SessionScope | null) | null = sessionScope,
): boolean {
  if (MACHINE_FIELD.test(serialized)) return true;
  // Session rows name their session as `id`; walk any payload carrying them.
  if (viewerUserId && SESSION_ROW_FIELD.test(serialized)) return true;
  if (!viewerUserId || !scopeOf) return false;
  const seen = new Set<string>();
  SESSION_ID_FIELD.lastIndex = 0;
  for (let m = SESSION_ID_FIELD.exec(serialized); m; m = SESSION_ID_FIELD.exec(serialized)) {
    let id: string;
    try {
      id = JSON.parse(`"${m[1]}"`) as string;
    } catch {
      continue;
    }
    if (seen.has(id)) continue;
    seen.add(id);
    // Any event about a session whose text this viewer may not fully read
    // is walked: a name may be split across streamed events, so its absence
    // from this one proves nothing.
    if (scopedRegex(scopeOf(id), viewerUserId)) return true;
  }
  return false;
}

/**
 * Rewrites `res.json` bodies for the signed-in caller. The desktop app's own
 * server skips it: every machine there is its user's, and payloads it relays
 * from a Hub were already rewritten by that Hub for the same person.
 */
export function machinePrivacyMiddleware(
  isLocal: () => boolean = isLocalBundledServer,
  scopeOf: (sessionId: string) => SessionScope | null = sessionScope,
): (req: Request, res: Response, next: NextFunction) => void {
  return (req, res, next) => {
    if (isLocal()) return next();
    const json = res.json.bind(res);
    res.json = ((body: unknown) => {
      const viewer = (req as AuthenticatedRequest).authUserId ?? null;
      if (!viewer) return json(body);
      const sessionId = sessionIdFromPath((req.originalUrl ?? req.url ?? '').split('?')[0] ?? '');
      return json(
        // Not about a session: no provenance (undefined), so a machine's owner
        // comes from the row or the machine-id index. About a session that
        // cannot be found: null scope, unknown owner, fails closed.
        redactForeignMachines(
          body,
          viewer,
          sessionId === undefined ? {} : { scope: sessionId ? scopeOf(sessionId) : null },
        ),
      );
    }) as typeof res.json;
    next();
  };
}
