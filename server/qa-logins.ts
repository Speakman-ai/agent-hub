/**
 * Whether the test accounts of Finalize QA can sign in. The QA agent reports each
 * account it tries (`qa.sh login`); this module decides whether the report
 * counts, and keeps what is known per account between runs.
 *
 * A report is checked against what the browser recorded:
 *
 *   | reported    | the app answered       | what happens                         |
 *   | ----------- | ---------------------- | ------------------------------------ |
 *   | `signed_in` | anything               | recorded, and settles a refusal      |
 *   | `refused`   | no, or unknown         | recorded against the account         |
 *   | `refused`   | a server error         | try again: the app may be starting   |
 *   | `broken`    | no to the account      | not accepted: it is a refusal        |
 *   | `broken`    | anything else          | try again once, then recorded        |
 *
 * What the app answered goes by its last sign-in request, and by the page only
 * when that was not a server error.
 *
 * Only a refusal is about the account. A broken login is about the app: see
 * `brokenLoginVerdict`, and the table in `finalize/qa-verdict-policy.ts`.
 *
 * A refusal stands until the account signs in, its username or password is saved
 * again, or it is removed. The last two are not events: the row is compared with
 * the stored credentials whenever it is read. A report about credentials that were
 * changed since stays in its run and says nothing about the account.
 */
import { currentDbHandle, getDb, getStmts, withDbHandle } from './db.js';
import { qaBestEffort } from './qa-best-effort.js';
import { previewBrowserSessionId, resolvePreviewDriveOrigin } from './preview/preview-react.js';
import {
  finalizeQaCredentials,
  listFinalizeQaAccounts,
  loadQaProjectPasswords,
} from './qa-environments.js';
import { redactQaSecrets } from './qa-secret-redaction.js';
import { qaRunCredentials } from './qa-run-credentials.js';
import { resolveSessionPreviewTarget } from './qa-run-preview-target.js';
import type { QaLoginBlockReason, QaSignInResult } from './qa-schema.js';
import {
  collectSignInEvidence,
  diagnoseSignIn,
  signInAnswer,
  type SignInEvidence,
} from './qa-sign-in-diagnosis.js';
import type { QaResultRow, QaRunRow } from './types.js';
import { mainQaAccount } from '../shared/utils/qaEnvironments.js';

/** A login that is still starting gets this long before "broken" is believed. */
export const QA_LOGIN_RETRY_MS = 45_000;
/** With this many accounts refused and none signed in, the login fails for everyone. */
export const QA_LOGIN_GIVE_UP_AFTER = 3;
const DETAIL_CHARS = 500;

export type QaLoginErrorCode =
  | 'unknown_account'
  | 'not_finalize_run'
  | 'login_retry'
  | 'login_was_refused'
  | 'login_not_reported'
  | 'login_changed'
  | 'try_another_account'
  | 'login_works';

/** Written for the QA agent: says what to do instead. */
export class QaLoginError extends Error {
  readonly status: 400 | 409;
  constructor(
    readonly code: QaLoginErrorCode,
    message: string,
  ) {
    super(message);
    this.status = code === 'unknown_account' || code === 'not_finalize_run' ? 400 : 409;
  }
}

interface SignInRow {
  run_id: string;
  account_id: string;
  label: string;
  result: QaSignInResult | 'retry';
  detail: string;
  seen_id: number;
  at: number;
  /** What was signed in with, in the form of `finalizeQaCredentials`. */
  credentials: string;
}

const signInsOf = (runId: string): SignInRow[] =>
  getDb()
    .prepare('SELECT * FROM qa_sign_ins WHERE run_id = ? ORDER BY at, rowid')
    .all(runId) as SignInRow[];

const projectOf = (run: Pick<QaRunRow, 'plan_id'>): string =>
  getStmts().getQaPlan.get(run.plan_id)!.project_id;

function requireAccount(projectId: string, accountId: string) {
  const accounts = listFinalizeQaAccounts(projectId);
  const account = accounts.find((a) => a.id === accountId);
  if (!account) {
    throw new QaLoginError(
      'unknown_account',
      `${accountId} is not one of this project's Finalize QA accounts. Use an account id listed under Environments.`,
    );
  }
  return { account, accounts };
}

// --- What is known per account ----------------------------------------------

export interface QaLoginObservation {
  accountId: string;
  /** Null when it signed in, else why not. */
  refused: string | null;
  /** The username and password that were tried (`finalizeQaCredentials`). */
  credentials: string;
}

/**
 * Store the newest state of an account. Ignores one that was removed since, and
 * a sign-in with another username or password than the account has now.
 */
export function noteAccountLogin(
  projectId: string,
  seen: QaLoginObservation,
  at: { runId: string | null; at: number },
): void {
  const { credentials } = seen;
  const account = listFinalizeQaAccounts(projectId).find((a) => a.id === seen.accountId);
  if (!account || credentials !== finalizeQaCredentials(projectId).get(seen.accountId)) return;
  getDb()
    .prepare(
      `INSERT INTO qa_account_logins
         (project_id, account_id, credentials, label, signed_in_at, refused_at, refused_detail,
          refused_run_id)
       VALUES (@project, @account, @credentials, @label, @ok, @refused, @detail, @run)
       ON CONFLICT (project_id, account_id) DO UPDATE SET
         credentials = excluded.credentials,
         label = excluded.label,
         signed_in_at = COALESCE(excluded.signed_in_at, signed_in_at),
         refused_at = excluded.refused_at,
         refused_detail = excluded.refused_detail,
         refused_run_id = excluded.refused_run_id`,
    )
    .run({
      project: projectId,
      account: seen.accountId,
      credentials,
      label: account.label,
      ok: seen.refused === null ? at.at : null,
      refused: seen.refused === null ? null : at.at,
      detail: seen.refused,
      run: seen.refused === null ? null : at.runId,
    });
}

export interface RefusedQaLogin {
  accountId: string;
  label: string;
  detail: string;
  /** The QA run that found it, when it was one. */
  runId: string | null;
  at: number;
}

/** The accounts whose saved username and password were refused last time, in display order. */
export function refusedQaLogins(projectId: string): RefusedQaLogin[] {
  const rows = getDb()
    .prepare('SELECT * FROM qa_account_logins WHERE project_id = ? AND refused_at IS NOT NULL')
    .all(projectId) as Array<{
    account_id: string;
    credentials: string;
    refused_at: number;
    refused_detail: string | null;
    refused_run_id: string | null;
  }>;
  if (rows.length === 0) return [];
  const credentials = finalizeQaCredentials(projectId);
  return listFinalizeQaAccounts(projectId).flatMap((a) => {
    const row = rows.find((r) => r.account_id === a.id);
    if (!row || row.credentials !== credentials.get(a.id)) return [];
    return [
      {
        accountId: a.id,
        label: a.label,
        detail: row.refused_detail ?? '',
        runId: row.refused_run_id,
        at: row.refused_at,
      },
    ];
  });
}

/** Whether QA could ever sign in to this project: in a run, or in a readiness check. */
export function qaLoginWorkedBefore(projectId: string): boolean {
  return !!getDb()
    .prepare(
      `SELECT 1 WHERE EXISTS (SELECT 1 FROM qa_account_logins
                               WHERE project_id = @p AND signed_in_at IS NOT NULL)
          OR EXISTS (SELECT 1 FROM qa_sign_ins i JOIN qa_runs r ON r.id = i.run_id
                       JOIN qa_plans p ON p.id = r.plan_id
                      WHERE p.project_id = @p AND i.result = 'signed_in')
          OR EXISTS (SELECT 1 FROM qa_readiness_checks c, json_each(c.checks) j
                      WHERE c.project_id = @p AND c.status = 'finished'
                        AND json_extract(j.value, '$.id') = 'sign_in'
                        AND json_extract(j.value, '$.status') = 'passed')`,
    )
    .get({ p: projectId });
}

/**
 * What a case comes to when the login page or its API is broken. Where a login
 * worked before, the change under test is the likely cause, so it is a failure
 * like any other and gets a second attempt. Where none ever did, the
 * environment is as likely, so the change is not blamed.
 */
export function brokenLoginVerdict(workedBefore: boolean): 'fail' | 'blocked' {
  return workedBefore ? 'fail' : 'blocked';
}

// --- Reports of a QA run ----------------------------------------------------

async function evidenceOf(run: QaRunRow, sinceId: number) {
  if (!run.session_id) return null;
  try {
    const target = resolveSessionPreviewTarget({
      stmts: getStmts(),
      sessionId: run.session_id,
      runtimes: [],
    });
    const pin = resolvePreviewDriveOrigin(target.runtime, target.ownerSessionId);
    if (!pin.ok) return null;
    return await collectSignInEvidence(
      previewBrowserSessionId(run.session_id),
      pin.origin,
      sinceId,
    );
  } catch (err) {
    console.warn(`[qa] reading the sign-in of run ${run.id} failed:`, err);
    return null;
  }
}

/** Why it did not work, in a sentence or two. The caller removes passwords. */
export function describeRefusal(evidence: SignInEvidence | null, message: string | null): string {
  const text = diagnoseSignIn(evidence, message).detail.trim();
  const cut = text.length > DETAIL_CHARS ? `${text.slice(0, DETAIL_CHARS)}…` : text;
  return /[.…]$/.test(cut) ? cut : `${cut}.`;
}

interface SignInReport {
  accountId: string;
  result: QaSignInResult;
  message?: string;
}
interface RecordedSignIn {
  accountId: string;
  account: string;
  result: QaSignInResult;
  detail: string;
}

/**
 * Record what a QA run reports about signing in with one account. Throws a
 * `QaLoginError` when the report does not hold (see the table above).
 */
export async function reportQaSignIn(
  run: QaRunRow,
  report: SignInReport,
  now: () => number = Date.now,
): Promise<RecordedSignIn> {
  // Reading the browser takes seconds, and the active organization can change
  // meanwhile. The run and its accounts stay in the one the report came in on.
  const org = currentDbHandle();
  if (!run.finalize_environment_id) {
    throw new QaLoginError(
      'not_finalize_run',
      'Sign-ins are only reported in QA runs of Finalize.',
    );
  }
  const projectId = projectOf(run);
  requireAccount(projectId, report.accountId);
  // Before the wait, in which the account can be edited or signed in with again.
  const credentials = qaRunCredentials(run.id, projectId, report.accountId);
  const sinceId = Math.max(0, ...signInsOf(run.id).map((r) => r.seen_id));
  const evidence = await evidenceOf(run, sinceId);
  return withDbHandle(org, () =>
    recordSignIn(run, projectId, report, {
      evidence,
      sinceId,
      seenId: evidence?.lastId ?? sinceId,
      credentials,
      now,
    }),
  );
}

/** The part of {@link reportQaSignIn} after the wait. Synchronous, for `withDbHandle`. */
function recordSignIn(
  run: QaRunRow,
  projectId: string,
  report: SignInReport,
  attempt: {
    evidence: SignInEvidence | null;
    /** The browser records looked at: after `sinceId`, up to `seenId`. */
    sinceId: number;
    seenId: number;
    credentials: string;
    now: () => number;
  },
): RecordedSignIn {
  const { evidence, sinceId, seenId, credentials, now } = attempt;
  // Again: it may have been removed during the wait.
  const { account } = requireAccount(projectId, report.accountId);
  const message = report.message?.trim() || null;

  const save = (result: SignInRow['result'], detail: string, at = now(), seen = seenId) =>
    getDb()
      .prepare(
        `INSERT INTO qa_sign_ins
           (run_id, account_id, label, result, detail, seen_id, at, credentials)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (run_id, account_id) DO UPDATE SET label = excluded.label,
           result = excluded.result, detail = excluded.detail, seen_id = excluded.seen_id,
           at = excluded.at, credentials = excluded.credentials`,
      )
      .run(run.id, account.id, account.label, result, detail, seen, at, credentials);
  const done = (result: QaSignInResult, detail: string) => {
    save(result, detail);
    if (result !== 'broken') {
      const refused = result === 'refused' ? detail : null;
      const at = { runId: run.id, at: now() };
      qaBestEffort('storing the state of a test account', () =>
        noteAccountLogin(projectId, { accountId: account.id, refused, credentials }, at),
      );
    }
    return { accountId: account.id, account: account.label, result, detail };
  };

  if (report.result === 'signed_in') return done('signed_in', '');
  const detail = redactQaSecrets(
    describeRefusal(evidence, message),
    loadQaProjectPasswords(projectId),
  );
  const answer = signInAnswer(evidence, message);
  if (report.result === 'refused' && answer !== 'server_error') return done('refused', detail);
  if (report.result === 'broken' && answer === 'refused') {
    throw new QaLoginError(
      'login_was_refused',
      `The app answered and did not accept "${account.label}", so the login is not broken. Report --result refused, then try another account. ${detail}`,
    );
  }
  // Read after the wait: two reports can arrive together.
  const earlier = signInsOf(run.id).find((r) => r.account_id === account.id);
  const since = earlier?.result === 'retry' || earlier?.result === 'broken' ? earlier.at : null;
  if (report.result === 'broken' && since !== null && now() - since >= QA_LOGIN_RETRY_MS) {
    return done('broken', detail);
  }
  // A server error stays in view until another attempt is recorded, so that saying
  // the same again does not settle it.
  save('retry', detail, since ?? now(), answer === 'server_error' ? sinceId : seenId);
  throw new QaLoginError(
    'login_retry',
    `The login itself did not work, which says nothing about "${account.label}": the app may still be starting. Wait a minute, open the login page again and retry. If it still does not work then, report --result broken. ${detail}`,
  );
}

/** What the results of a case say about the login that kept QA from it. */
export interface QaLoginBlock {
  reason: QaLoginBlockReason;
  accountId: string;
  account: string;
  detail: string;
}

export function qaLoginBlock(r: Pick<QaResultRow, 'verdict' | 'login_block'>): QaLoginBlock | null {
  if (r.verdict !== 'blocked' || !r.login_block) return null;
  try {
    return JSON.parse(r.login_block) as QaLoginBlock;
  } catch {
    return null;
  }
}

/**
 * Whether a case may be recorded as blocked by a login, and by which one.
 *
 * `login_broken` needs the account's report. For `login_refused` the agent names
 * every account that could do the case (`accountId` and `otherAccountIds`): which
 * role a case needs cannot be told here. Each has to be refused in this run, with
 * the username and password it has now. One whose login was broken instead makes
 * the case `login_broken`, so that a bug is not taken for an account problem.
 *
 * For all remaining cases at once the login has to fail for everybody: that goes
 * for each account tried, which must include the main one, and be
 * `QA_LOGIN_GIVE_UP_AFTER` refusals or as many as there are accounts.
 */
export function checkedLoginBlock(
  run: QaRunRow,
  input: {
    reason: QaLoginBlockReason;
    accountId: string | undefined;
    otherAccountIds?: readonly string[];
    allRemaining: boolean;
  },
): QaLoginBlock {
  const { reason, allRemaining } = input;
  const projectId = projectOf(run);
  if (!input.accountId) {
    throw new QaLoginError('unknown_account', `${reason} needs accountId: the account you tried.`);
  }
  const { account, accounts } = requireAccount(projectId, input.accountId);
  const reports = new Map(signInsOf(run.id).map((r) => [r.account_id, r]));
  const block = (by: QaLoginBlockReason, row: SignInRow, label: string): QaLoginBlock => ({
    reason: by,
    accountId: row.account_id,
    account: label,
    detail: row.detail,
  });
  const notReported = (a: { id: string; label: string }, result: QaSignInResult) =>
    new QaLoginError(
      'login_not_reported',
      `"${a.label}" was not reported as ${result}. Sign in with it, then: qa.sh login ${run.plan_id} ${run.id} --account ${a.id} --result ${result} --message "<what the app said>".`,
    );
  if (allRemaining && [...reports.values()].some((r) => r.result === 'signed_in')) {
    throw new QaLoginError(
      'login_works',
      'An account signed in during this run, so go through the remaining cases one by one with it.',
    );
  }
  const own = reports.get(account.id);
  if (reason === 'login_broken') {
    if (own?.result !== 'broken') throw notReported(account, 'broken');
    return block(reason, own, account.label);
  }

  const named = [account.id, ...(input.otherAccountIds ?? [])];
  for (const id of named) requireAccount(projectId, id);
  // Each account once, however often it was named.
  const claimed = accounts.filter(
    (a) => named.includes(a.id) || (allRemaining && reports.has(a.id)),
  );
  const works = claimed.find((a) => reports.get(a.id)?.result === 'signed_in');
  if (works) {
    throw new QaLoginError(
      'login_works',
      `"${works.label}" signed in during this run. Do the case with it, or leave it out when it cannot do the case.`,
    );
  }
  const broken = claimed.find((a) => reports.get(a.id)?.result === 'broken');
  if (broken) return block('login_broken', reports.get(broken.id)!, broken.label);
  const credentials = finalizeQaCredentials(projectId);
  for (const a of claimed) {
    const row = reports.get(a.id);
    if (row?.result !== 'refused') throw notReported(a, 'refused');
    if (row.credentials !== credentials.get(a.id)) {
      throw new QaLoginError(
        'login_changed',
        `The login of "${a.label}" (${a.id}) was changed after the app refused it. Read its username with qa.sh env list, type it and the password again, and report it.`,
      );
    }
  }
  if (allRemaining) {
    const main = mainQaAccount(accounts);
    const usable = accounts.filter((a) => a.hasPassword).length;
    const need = Math.min(QA_LOGIN_GIVE_UP_AFTER, Math.max(1, usable));
    const mainOpen = main && !claimed.includes(main);
    if (mainOpen || claimed.length < need) {
      throw new QaLoginError(
        'try_another_account',
        mainOpen
          ? `Try the main account "${main.label}" (${main.id}) and report it before you give up.`
          : `Only ${claimed.length} of ${accounts.length} accounts were refused, and it takes ${need} to give up on all cases. Try one with another role, and report it.`,
      );
    }
  }
  return block(reason, own!, account.label);
}

/** Whether accounts were refused in this run and none signed in. */
export function nobodySignedIn(runId: string): boolean {
  const rows = signInsOf(runId);
  return rows.some((r) => r.result === 'refused') && !rows.some((r) => r.result === 'signed_in');
}
