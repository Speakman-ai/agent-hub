/**
 * Which username and password a QA run signed in with, per test account.
 *
 * An account can be edited while a run goes on, and a result only says something
 * about the login that was tried. The password is filled in by the host each time
 * it is typed. The username is text the agent types itself: the one it was given
 * when the run started, until it types the one the account has now, which it can
 * look up with `qa.sh env list`. The fingerprint of an attempt is made of both.
 *
 * A run goes on without any of this: a failure is logged, and the account's saved
 * login stands in for the one that was tried.
 */
import { getDb, getStmts } from './db.js';
import { qaBestEffort } from './qa-best-effort.js';
import {
  finalizeQaCredentials,
  finalizeQaLogins,
  qaCredentialsFingerprint,
  type QaTypedLogin,
} from './qa-environments.js';
import type { QaRunRow } from './types.js';

const UPSERT = `INSERT INTO qa_run_credentials (run_id, account_id, given, username, credentials)
  VALUES (@run, @account, @username, @username, @credentials)
  ON CONFLICT (run_id, account_id) DO UPDATE SET
    username = excluded.username, credentials = excluded.credentials`;

interface RunCredentialsRow {
  account_id: string;
  /** The username in the first message of the run. */
  given: string;
  /** The one last typed, or else `given`. */
  username: string;
  credentials: string;
}

/** Remember the accounts as the agent is given them. */
export function startQaRunCredentials(runId: string, projectId: string): void {
  qaBestEffort('storing the logins of a run', () => {
    const save = getDb().prepare(UPSERT);
    for (const { accountId, username, passwordEnc } of finalizeQaLogins(projectId)) {
      const credentials = qaCredentialsFingerprint(username, passwordEnc);
      save.run({ run: runId, account: accountId, username, credentials });
    }
  });
}

/**
 * The host typed `text` for the QA session `sessionId`, with the passwords of
 * `typed` in it. In the run's database.
 */
export function noteTypedText(
  sessionId: string,
  text: string,
  typed: readonly QaTypedLogin[],
): void {
  qaBestEffort('storing a typed login', () => storeTypedText(sessionId, text, typed));
}

function storeTypedText(sessionId: string, text: string, typed: readonly QaTypedLogin[]): void {
  const run = getStmts().getQaRunBySession.get(sessionId);
  if (!run) return;
  const rows = getDb()
    .prepare('SELECT * FROM qa_run_credentials WHERE run_id = ?')
    .all(run.id) as RunCredentialsRow[];
  const save = getDb().prepare(UPSERT);
  for (const t of typed) {
    const username = rows.find((r) => r.account_id === t.accountId)?.username ?? t.username;
    const credentials = qaCredentialsFingerprint(username, t.passwordEnc);
    save.run({ run: run.id, account: t.accountId, username, credentials });
  }
  if (typed.length === 0) noteTypedUsername(run, text.trim(), rows);
}

/** Text that is no username of an account belongs to another field. */
function noteTypedUsername(
  run: QaRunRow,
  text: string,
  rows: ReadonlyArray<RunCredentialsRow>,
): void {
  if (!text) return;
  const logins = finalizeQaLogins(getStmts().getQaPlan.get(run.plan_id)!.project_id);
  for (const row of rows) {
    const now = logins.find((l) => l.accountId === row.account_id);
    if (text === row.username || (text !== now?.username && text !== row.given)) continue;
    // A password typed before can still stand in its field. One that was changed
    // since matches no login of now, with whatever username.
    const current =
      now && row.credentials === qaCredentialsFingerprint(row.username, now.passwordEnc);
    const credentials = current ? qaCredentialsFingerprint(text, now.passwordEnc) : row.credentials;
    getDb()
      .prepare(UPSERT)
      .run({ run: run.id, account: row.account_id, username: text, credentials });
  }
}

/** What the run last signed in with; '' for an account that is gone. */
export function qaRunCredentials(runId: string, projectId: string, accountId: string): string {
  const row = qaBestEffort(
    'reading the logins of a run',
    () =>
      getDb()
        .prepare('SELECT credentials FROM qa_run_credentials WHERE run_id = ? AND account_id = ?')
        .get(runId, accountId) as { credentials: string } | undefined,
  );
  return row?.credentials ?? finalizeQaCredentials(projectId).get(accountId) ?? '';
}
