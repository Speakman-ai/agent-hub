/**
 * Persistence for the Slack inbox. Every read and write is keyed by the owning
 * Hub user, so an id from another user never resolves.
 */
import { v4 as uuidv4 } from 'uuid';
import { getOrgsDb } from './orgs.js';
import { decryptSecret, encryptSecret } from './secret-crypto.js';
import type { SlackConnectionWire, SlackDraftWire } from '../shared/utils/slackInbox.js';

interface ConnectionRow {
  id: string;
  team_id: string;
  team_name: string;
  team_url: string;
  slack_user_id: string;
  slack_user_name: string;
  token_enc: string;
}

export interface SlackConnection extends SlackConnectionWire {
  token: string;
}

function toWire(row: ConnectionRow): SlackConnectionWire {
  return {
    id: row.id,
    teamId: row.team_id,
    teamName: row.team_name,
    teamUrl: row.team_url,
    slackUserId: row.slack_user_id,
    slackUserName: row.slack_user_name,
  };
}

export function listSlackConnections(userId: string): SlackConnectionWire[] {
  const rows = getOrgsDb()
    .prepare('SELECT * FROM slack_connections WHERE user_id = ? ORDER BY created_at, rowid')
    .all(userId) as ConnectionRow[];
  return rows.map(toWire);
}

export function getSlackConnection(id: string, userId: string): SlackConnection | null {
  const row = getOrgsDb()
    .prepare('SELECT * FROM slack_connections WHERE id = ? AND user_id = ?')
    .get(id, userId) as ConnectionRow | undefined;
  return row ? { ...toWire(row), token: decryptSecret(row.token_enc) } : null;
}

/**
 * Link a workspace, or replace its token. Linking it as a different Slack user
 * starts over: held replies were written for the previous identity.
 */
export function saveSlackConnection(
  userId: string,
  input: Omit<SlackConnection, 'id'>,
): SlackConnectionWire {
  const db = getOrgsDb();
  return db.transaction((): SlackConnectionWire => {
    db.prepare(
      'DELETE FROM slack_connections WHERE user_id = ? AND team_id = ? AND slack_user_id != ?',
    ).run(userId, input.teamId, input.slackUserId);
    db.prepare(
      `INSERT INTO slack_connections
         (id, user_id, team_id, team_name, team_url, slack_user_id, slack_user_name, token_enc)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(user_id, team_id) DO UPDATE SET
         team_name = excluded.team_name, team_url = excluded.team_url,
         slack_user_name = excluded.slack_user_name, token_enc = excluded.token_enc`,
    ).run(
      uuidv4(),
      userId,
      input.teamId,
      input.teamName,
      input.teamUrl,
      input.slackUserId,
      input.slackUserName,
      encryptSecret(input.token),
    );
    return toWire(
      db
        .prepare('SELECT * FROM slack_connections WHERE user_id = ? AND team_id = ?')
        .get(userId, input.teamId) as ConnectionRow,
    );
  })();
}

export function deleteSlackConnection(id: string, userId: string): boolean {
  return (
    getOrgsDb()
      .prepare('DELETE FROM slack_connections WHERE id = ? AND user_id = ?')
      .run(id, userId).changes > 0
  );
}

/** Channel ids shown in the inbox for a connection the caller already resolved. */
export function listInboxChannels(connectionId: string): Set<string> {
  const rows = getOrgsDb()
    .prepare('SELECT channel_id FROM slack_inbox_channels WHERE connection_id = ?')
    .all(connectionId) as Array<{ channel_id: string }>;
  return new Set(rows.map((r) => r.channel_id));
}

export function setInboxChannel(connectionId: string, channelId: string, inInbox: boolean): void {
  getOrgsDb()
    .prepare(
      inInbox
        ? 'INSERT OR IGNORE INTO slack_inbox_channels (connection_id, channel_id) VALUES (?, ?)'
        : 'DELETE FROM slack_inbox_channels WHERE connection_id = ? AND channel_id = ?',
    )
    .run(connectionId, channelId);
}

interface DraftRow {
  id: string;
  user_id: string;
  connection_id: string;
  session_id: string;
  channel_id: string;
  channel_name: string | null;
  thread_ts: string | null;
  text: string;
  revision: number;
  status: SlackDraftWire['status'];
  error: string | null;
  created_at: string;
  team_name: string;
}

function toDraft(row: DraftRow): SlackDraftWire {
  return {
    id: row.id,
    connectionId: row.connection_id,
    sessionId: row.session_id,
    channelId: row.channel_id,
    channelName: row.channel_name,
    teamName: row.team_name,
    threadTs: row.thread_ts,
    text: row.text,
    revision: row.revision,
    status: row.status,
    error: row.error,
    createdAt: row.created_at,
  };
}

let bootId = uuidv4();

/** Simulate a server restart: every in-flight send is abandoned. */
export function restartSlackDraftAttemptsForTests(): void {
  bootId = uuidv4();
}

export const SLACK_UNCONFIRMED_ERROR =
  'Slack did not confirm this message, so it may have posted. Check the conversation before sending it again.';

function recoverAbandonedSends(userId: string): void {
  getOrgsDb()
    .prepare(
      `UPDATE slack_reply_drafts
       SET status = 'unconfirmed', error = ?, attempt_owner = NULL, revision = revision + 1
       WHERE user_id = ? AND status = 'sending' AND attempt_owner IS NOT ?`,
    )
    .run(SLACK_UNCONFIRMED_ERROR, userId, bootId);
}

const SELECT_DRAFT = `SELECT d.*, c.team_name FROM slack_reply_drafts d
  JOIN slack_connections c ON c.id = d.connection_id`;

export function getSlackDraft(id: string, userId: string): SlackDraftWire | null {
  recoverAbandonedSends(userId);
  const row = getOrgsDb()
    .prepare(`${SELECT_DRAFT} WHERE d.id = ? AND d.user_id = ?`)
    .get(id, userId) as DraftRow | undefined;
  return row ? toDraft(row) : null;
}

/** Drafts still needing the owner, oldest first. */
export function listOpenSlackDrafts(userId: string, sessionId?: string): SlackDraftWire[] {
  recoverAbandonedSends(userId);
  const rows = getOrgsDb()
    .prepare(
      `${SELECT_DRAFT}
       WHERE d.user_id = ? AND d.status IN ('pending','sending','unconfirmed')
         AND (? IS NULL OR d.session_id = ?)
       ORDER BY d.created_at, d.rowid LIMIT 200`,
    )
    .all(userId, sessionId ?? null, sessionId ?? null) as DraftRow[];
  return rows.map(toDraft);
}

export function createSlackDraft(input: {
  userId: string;
  connectionId: string;
  sessionId: string;
  channelId: string;
  channelName: string | null;
  threadTs: string | null;
  text: string;
}): SlackDraftWire {
  const id = uuidv4();
  getOrgsDb()
    .prepare(
      `INSERT INTO slack_reply_drafts
         (id, user_id, connection_id, session_id, channel_id, channel_name, thread_ts, text)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      input.userId,
      input.connectionId,
      input.sessionId,
      input.channelId,
      input.channelName,
      input.threadTs,
      input.text,
    );
  return getSlackDraft(id, input.userId) as SlackDraftWire;
}

/**
 * Claim a draft for one send. The status and revision guard is the single
 * claim: two approvals, or an approval of text changed elsewhere, cannot both
 * go out. Null when the draft is no longer what the owner reviewed.
 */
export function claimSlackDraft(
  id: string,
  userId: string,
  revision: number,
  text?: string,
): SlackDraftWire | null {
  recoverAbandonedSends(userId);
  const claimed = getOrgsDb()
    .prepare(
      `UPDATE slack_reply_drafts
       SET status = 'sending', text = COALESCE(?, text), error = NULL,
           attempt_owner = ?, revision = revision + 1
       WHERE id = ? AND user_id = ? AND revision = ? AND status IN ('pending','unconfirmed')`,
    )
    .run(text ?? null, bootId, id, userId, revision);
  return claimed.changes ? getSlackDraft(id, userId) : null;
}

export function finishSlackDraft(
  claimed: SlackDraftWire,
  userId: string,
  status: 'sent' | 'pending' | 'unconfirmed',
  error: string | null = null,
): SlackDraftWire | null {
  getOrgsDb()
    .prepare(
      `UPDATE slack_reply_drafts
       SET status = ?, error = ?, attempt_owner = NULL, revision = revision + 1
       WHERE id = ? AND user_id = ? AND revision = ? AND status = 'sending'`,
    )
    .run(status, error, claimed.id, userId, claimed.revision);
  return getSlackDraft(claimed.id, userId);
}

export function discardSlackDraft(
  id: string,
  userId: string,
  revision: number,
): SlackDraftWire | null {
  recoverAbandonedSends(userId);
  const done = getOrgsDb()
    .prepare(
      `UPDATE slack_reply_drafts SET status = 'discarded', revision = revision + 1
       WHERE id = ? AND user_id = ? AND revision = ? AND status IN ('pending','unconfirmed')`,
    )
    .run(id, userId, revision);
  return done.changes ? getSlackDraft(id, userId) : null;
}
