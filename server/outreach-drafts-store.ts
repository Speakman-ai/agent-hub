/** Rows of the outreach agent (`outreach-schema.ts`). No decisions: see `outreach-send.ts`. */
import { randomBytes, randomUUID } from 'crypto';
import { getDb } from './db.js';
import { addressKey, nameKey } from './outreach-rules.js';
import type { OutreachContactRow, OutreachDraftRow, OutreachRunRow } from './outreach-schema.js';
import type {
  OutreachForm,
  OutreachKind,
  OutreachRules,
  OutreachSendable,
  OutreachTarget,
} from '../shared/utils/outreach.js';

const DAY = 86_400_000;

// Names of columns come from the code, never from input.
function insert(table: 'outreach_runs' | 'outreach_drafts', row: object): void {
  const columns = Object.keys(row);
  getDb()
    .prepare(
      `INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns.map((c) => `@${c}`).join(', ')})`,
    )
    .run(row);
}

function patch(table: 'outreach_runs' | 'outreach_drafts', id: string, change: object): void {
  const sets = Object.keys(change).map((c) => `${c} = @${c}`);
  getDb()
    .prepare(`UPDATE ${table} SET ${sets.join(', ')} WHERE id = @_id`)
    .run({ ...change, _id: id });
}

// --- Runs -------------------------------------------------------------------

export const getOutreachRun = (id: string): OutreachRunRow | null =>
  (getDb().prepare('SELECT * FROM outreach_runs WHERE id = ?').get(id) as
    | OutreachRunRow
    | undefined) ?? null;

export const openOutreachRun = (projectId: string): OutreachRunRow | null =>
  (getDb()
    .prepare(`SELECT * FROM outreach_runs WHERE project_id = ? AND state = 'drafting'`)
    .get(projectId) as OutreachRunRow | undefined) ?? null;

/** Newest first. */
export const listOutreachRuns = (projectId: string, limit = 50): OutreachRunRow[] =>
  getDb()
    .prepare(
      `SELECT * FROM outreach_runs WHERE project_id = ?
        ORDER BY created_at DESC, rowid DESC LIMIT ?`,
    )
    .all(projectId, limit) as OutreachRunRow[];

export function insertOutreachRun(
  row: Pick<OutreachRunRow, 'project_id' | 'trigger' | 'created_at'> & Partial<OutreachRunRow>,
): OutreachRunRow {
  const full = { id: randomUUID(), state: 'drafting', ...row };
  insert('outreach_runs', full);
  return getOutreachRun(full.id)!;
}

export const patchOutreachRun = (id: string, change: Partial<Omit<OutreachRunRow, 'id'>>): void =>
  patch('outreach_runs', id, change);

/** The run this session writes drafts for now. */
export const outreachRunIn = (sessionId: string | null | undefined): OutreachRunRow | null =>
  sessionId
    ? ((getDb()
        .prepare(`SELECT * FROM outreach_runs WHERE session_id = ? AND state = 'drafting'`)
        .get(sessionId) as OutreachRunRow | undefined) ?? null)
    : null;

// --- When it runs -----------------------------------------------------------

/** Since when the schedule counts: from the first time the project was looked at. */
export function outreachSince(projectId: string, now: number): { since: number; first: boolean } {
  const db = getDb();
  const { changes } = db
    .prepare(
      'INSERT INTO outreach_projects (project_id, since) VALUES (?, ?) ON CONFLICT DO NOTHING',
    )
    .run(projectId, now);
  const since = db
    .prepare('SELECT since FROM outreach_projects WHERE project_id = ?')
    .pluck()
    .get(projectId) as number;
  return { since, first: changes === 1 };
}

export interface ShippedEpicRow {
  epic_id: string;
  project_id: string;
  completed_at: number;
  run_id: string | null;
}

export const shippedEpics = (projectId: string): ShippedEpicRow[] =>
  getDb()
    .prepare('SELECT * FROM outreach_epics WHERE project_id = ? ORDER BY completed_at')
    .all(projectId) as ShippedEpicRow[];

/** `runId` is set for one that shipped before there was an outreach agent. */
export const noteShippedEpic = (
  projectId: string,
  epicId: string,
  now: number,
  runId: string | null = null,
): void =>
  void getDb()
    .prepare(
      `INSERT INTO outreach_epics (epic_id, project_id, completed_at, run_id) VALUES (?, ?, ?, ?)
       ON CONFLICT(epic_id) DO NOTHING`,
    )
    .run(epicId, projectId, now, runId);

export const forgetShippedEpic = (epicId: string): void =>
  void getDb().prepare('DELETE FROM outreach_epics WHERE epic_id = ?').run(epicId);

/** This run follows every epic that shipped since the last one. */
export const claimShippedEpics = (projectId: string, runId: string): void =>
  void getDb()
    .prepare('UPDATE outreach_epics SET run_id = ? WHERE project_id = ? AND run_id IS NULL')
    .run(runId, projectId);

// --- Drafts -----------------------------------------------------------------

export const targetOf = (row: OutreachDraftRow): OutreachTarget =>
  JSON.parse(row.target_json) as OutreachTarget;
export const rulesOf = (row: OutreachDraftRow): OutreachRules | null =>
  row.rules_json ? (JSON.parse(row.rules_json) as OutreachRules) : null;
export const formOf = (row: OutreachDraftRow): OutreachForm | null =>
  row.form_json ? (JSON.parse(row.form_json) as OutreachForm) : null;

const CAMPAIGN_KIND: Record<OutreachKind, string> = {
  community_post: 'post',
  message: 'message',
  directory: 'directory',
  announcement: 'news',
};
/** Short enough that the visit counter does not take it for a name that stands for a person. */
export const newCampaign = (kind: OutreachKind): string =>
  `outreach-${CAMPAIGN_KIND[kind]}-${randomBytes(3).toString('hex')}`;

export const getDraft = (id: string): OutreachDraftRow | null =>
  (getDb().prepare('SELECT * FROM outreach_drafts WHERE id = ?').get(id) as
    | OutreachDraftRow
    | undefined) ?? null;

/** The draft an announcement of the app's email is from, while it is on its way. */
export const draftOfAnnouncement = (
  projectId: string,
  announcementId: string,
): OutreachDraftRow | null =>
  (getDb()
    .prepare(
      `SELECT * FROM outreach_drafts
        WHERE project_id = ? AND announcement_id = ? AND state = 'approved'`,
    )
    .get(projectId, announcementId) as OutreachDraftRow | undefined) ?? null;

/** Newest first. */
export const listDrafts = (projectId: string, limit = 200): OutreachDraftRow[] =>
  getDb()
    .prepare(
      `SELECT * FROM outreach_drafts WHERE project_id = ?
        ORDER BY created_at DESC, rowid DESC LIMIT ?`,
    )
    .all(projectId, limit) as OutreachDraftRow[];

/** Oldest first: what the Hub may still have to ask about or send. */
export const undecidedDrafts = (projectId: string): OutreachDraftRow[] =>
  getDb()
    .prepare(
      `SELECT * FROM outreach_drafts
        WHERE project_id = ? AND state IN ('drafted','approved') AND kind != 'community_post'
        ORDER BY created_at, rowid`,
    )
    .all(projectId) as OutreachDraftRow[];

export const communityPostsSince = (projectId: string, since: number): OutreachDraftRow[] =>
  getDb()
    .prepare(
      `SELECT * FROM outreach_drafts
        WHERE project_id = ? AND kind = 'community_post' AND created_at >= ?`,
    )
    .all(projectId, since) as OutreachDraftRow[];

/** The agent's drafts only: with `runId` those of one run. */
export const countDrafts = (projectId: string, by: { since: number } | { runId: string }): number =>
  getDb()
    .prepare(
      `SELECT COUNT(*) FROM outreach_drafts WHERE project_id = ? AND run_id IS NOT NULL AND
        ${'runId' in by ? 'run_id = ?' : 'created_at >= ?'}`,
    )
    .pluck()
    .get(projectId, 'runId' in by ? by.runId : by.since) as number;

/** Neither approved nor settled. Not all of them need a person: see `outreach-attention.ts`. */
export const openDrafts = (projectId: string): OutreachDraftRow[] =>
  getDb()
    .prepare(
      `SELECT * FROM outreach_drafts WHERE project_id = ? AND state IN ('drafted','unconfirmed')`,
    )
    .all(projectId) as OutreachDraftRow[];

export function insertDraft(
  row: Pick<
    OutreachDraftRow,
    'project_id' | 'kind' | 'target_json' | 'reason' | 'body' | 'campaign' | 'created_at'
  > &
    Partial<OutreachDraftRow>,
): OutreachDraftRow {
  const full = { id: randomUUID(), state: 'drafted', ...row };
  insert('outreach_drafts', full);
  return getDraft(full.id)!;
}

export const patchDraft = (id: string, change: Partial<Omit<OutreachDraftRow, 'id'>>): void =>
  patch('outreach_drafts', id, change);

/** False when it was not in that state, or not in that revision, any more. */
export function moveDraft(
  row: Pick<OutreachDraftRow, 'id' | 'revision'>,
  from: readonly OutreachDraftRow['state'][],
  change: Partial<Omit<OutreachDraftRow, 'id'>>,
): boolean {
  const sets = Object.keys(change).map((c) => `${c} = @${c}`);
  const { changes } = getDb()
    .prepare(
      `UPDATE outreach_drafts SET ${sets.join(', ')}
        WHERE id = @_id AND revision = @_revision AND sending_at IS NULL
          AND state IN (${from.map((s) => `'${s}'`).join(',')})`,
    )
    .run({ ...change, _id: row.id, _revision: row.revision });
  return changes === 1;
}

/**
 * Everything of a kind that left or may have left since midnight UTC, whoever approved it, and
 * what is on its way since an earlier day. `exceptId` is the draft that is about to leave.
 */
export function sentToday(
  projectId: string,
  kind: OutreachSendable,
  now: number,
  exceptId = '',
): number {
  const day = Math.floor(now / DAY) * DAY;
  return getDb()
    .prepare(
      `SELECT COUNT(*) FROM outreach_drafts
        WHERE project_id = @projectId AND kind = @kind AND id != @exceptId
          AND (tried_at >= @day OR (state = 'sent_by_hub' AND sent_at >= @day)
               OR (state = 'approved' AND sending_at IS NOT NULL))`,
    )
    .pluck()
    .get({ projectId, kind, exceptId, day }) as number;
}

/** Approved and not on its way yet, so it still counts toward the limit of today. */
export const approvedNotSent = (projectId: string, kind: OutreachSendable): number =>
  getDb()
    .prepare(
      `SELECT COUNT(*) FROM outreach_drafts
        WHERE project_id = ? AND kind = ? AND state = 'approved' AND sending_at IS NULL`,
    )
    .pluck()
    .get(projectId, kind) as number;

// --- People -----------------------------------------------------------------

/** The row that forbids writing to this person, by address or else by name. */
export function contactOf(
  projectId: string,
  person: { address: string; name: string },
): OutreachContactRow | null {
  const rows = getDb()
    .prepare(
      `SELECT * FROM outreach_contacts
        WHERE project_id = ? AND (address_key = ? OR name_key = ?)
        ORDER BY opted_out_at IS NULL, address_key = ? DESC`,
    )
    .all(
      projectId,
      addressKey(person.address),
      nameKey(person.name),
      addressKey(person.address),
    ) as OutreachContactRow[];
  return rows[0] ?? null;
}

/** False when this project knows the address already: nobody is written to twice. */
export const claimContact = (
  projectId: string,
  person: { address: string; name: string },
  draftId: string,
  now: number,
): boolean =>
  getDb()
    .prepare(
      `INSERT INTO outreach_contacts (project_id, address_key, name_key, draft_id, messaged_at)
       VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
    )
    .run(projectId, addressKey(person.address), nameKey(person.name), draftId, now).changes === 1;

/** The message surely did not leave. */
export const releaseContact = (projectId: string, draftId: string): void =>
  void getDb()
    .prepare(
      'DELETE FROM outreach_contacts WHERE project_id = ? AND draft_id = ? AND opted_out_at IS NULL',
    )
    .run(projectId, draftId);

/** Kept for good: also for somebody who was never written to. */
export const optOut = (
  projectId: string,
  person: { address: string; name: string },
  now: number,
): void =>
  void getDb()
    .prepare(
      `INSERT INTO outreach_contacts (project_id, address_key, name_key, opted_out_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT DO UPDATE SET opted_out_at = COALESCE(opted_out_at, excluded.opted_out_at)`,
    )
    .run(projectId, addressKey(person.address), nameKey(person.name), now);

// --- Refusals and pages -----------------------------------------------------

export const noteRefusal = (row: {
  projectId: string;
  runId: string | null;
  what: string;
  reason: string;
  at: number;
}): void =>
  void getDb()
    .prepare(
      `INSERT INTO outreach_refusals (project_id, run_id, what, reason, at)
       VALUES (@projectId, @runId, @what, @reason, @at)`,
    )
    .run({ ...row, reason: row.reason.slice(0, 1000) });

export const listRefusals = (
  projectId: string,
  from: number,
  to: number,
): Array<{ what: string; reason: string; at: number }> =>
  getDb()
    .prepare(
      `SELECT what, reason, at FROM outreach_refusals
        WHERE project_id = ? AND at >= ? AND at < ? ORDER BY at DESC`,
    )
    .all(projectId, from, to) as Array<{ what: string; reason: string; at: number }>;

export const countRefusals = (runId: string): number =>
  getDb()
    .prepare('SELECT COUNT(*) FROM outreach_refusals WHERE run_id = ?')
    .pluck()
    .get(runId) as number;

export const notePage = (projectId: string, runId: string, cardId: string, now: number): void =>
  void getDb()
    .prepare(
      'INSERT INTO outreach_pages (card_id, project_id, run_id, created_at) VALUES (?, ?, ?, ?)',
    )
    .run(cardId, projectId, runId, now);

export const countPages = (runId: string): number =>
  getDb()
    .prepare('SELECT COUNT(*) FROM outreach_pages WHERE run_id = ?')
    .pluck()
    .get(runId) as number;

export function deleteOutreachRows(projectId: string): void {
  for (const table of [
    ...(['outreach_runs', 'outreach_epics', 'outreach_projects', 'outreach_drafts'] as const),
    ...(['outreach_contacts', 'outreach_refusals', 'outreach_pages'] as const),
  ]) {
    getDb().prepare(`DELETE FROM ${table} WHERE project_id = ?`).run(projectId);
  }
}
