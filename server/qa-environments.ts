/**
 * QA environments: the servers a project's QA plans test against and the test
 * accounts for each, so every run and authoring session knows where it is and
 * how to log in without the user restating it per plan.
 *
 * Passwords are encrypted at rest and never returned by the API (MASK when
 * set). A QA session never sees plaintext either: its seed lists each account
 * with a `{{qa-password:<accountId>}}` placeholder, and the chat loop swaps the
 * placeholder for the decrypted value inside a `browser` / `preview` `type`
 * action just before the host fills the field (`resolveQaPasswordPlaceholders`).
 * The transcript only ever holds the placeholder.
 *
 * Entries with purpose `finalize` hold the accounts of the disposable
 * environments Finalize QA boots, which run unmerged code and often a restored
 * snapshot. The two groups never mix: a run against such an environment lists
 * and can type only `finalize` accounts, every other session only `deployed`
 * ones.
 */
import { createHash, randomBytes, randomUUID } from 'crypto';
import { getDb } from './db.js';
import { decryptSecret, encryptSecret, MASK } from './secret-crypto.js';
import { QA_SESSION_DELAY_MAX, type QaEnvironmentPurpose } from './qa-schema.js';
import { mainQaAccount } from '../shared/utils/qaEnvironments.js';

export const QA_ENV_LIMITS = {
  name: 100,
  baseUrl: 2_000,
  notes: 10_000,
  accounts: 50,
  label: 100,
  username: 300,
  password: 1_000,
  accountNotes: 2_000,
  environments: 50,
} as const;

interface StoredAccount {
  id: string;
  label: string;
  username: string;
  password_enc: string;
  notes: string;
  /** Only present when true, so saving other fields leaves the stored text the same. */
  main?: true;
}

interface QaEnvironmentRow {
  id: string;
  project_id: string;
  name: string;
  base_url: string;
  notes: string;
  accounts: string;
  is_default: number;
  purpose: QaEnvironmentPurpose;
  position: number;
  created_at: string;
  updated_at: string;
}

export interface QaEnvironmentAccountView {
  id: string;
  label: string;
  username: string;
  /** MASK when a password is stored, '' otherwise. Never the plaintext. */
  password: string;
  hasPassword: boolean;
  notes: string;
  /** A person marked it as the account QA signs in with first. */
  main: boolean;
}

export interface QaEnvironmentView {
  id: string;
  projectId: string;
  name: string;
  baseUrl: string;
  notes: string;
  accounts: QaEnvironmentAccountView[];
  /** The environment a session's "Run QA Tests" targets. At most one per project. */
  isDefault: boolean;
  /** `finalize`: the disposable environments Finalize QA boots. At most one per project. */
  purpose: QaEnvironmentPurpose;
  position: number;
  createdAt: string;
  updatedAt: string;
}

export interface QaEnvironmentAccountInput {
  /** Existing account id; omitted or unknown ids create a new account. */
  id?: string;
  label: string;
  username?: string;
  /** Omitted or MASK keeps the stored password; '' clears it. */
  password?: string;
  notes?: string;
  /** At most one per environment. Omitted keeps what is stored. */
  main?: boolean;
}

export interface QaEnvironmentInput {
  name: string;
  baseUrl?: string;
  notes?: string;
  accounts?: QaEnvironmentAccountInput[];
  /** true makes this the project default (clearing any other); false clears it. */
  isDefault?: boolean;
  /** Fixed at creation. Defaults to `deployed`. */
  purpose?: QaEnvironmentPurpose;
}

export class QaEnvironmentError extends Error {
  constructor(
    message: string,
    public readonly status: 400 | 404 | 409 = 400,
  ) {
    super(message);
  }
}

function parseAccounts(raw: string): StoredAccount[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as StoredAccount[]) : [];
  } catch {
    return [];
  }
}

function toView(row: QaEnvironmentRow): QaEnvironmentView {
  return {
    id: row.id,
    projectId: row.project_id,
    name: row.name,
    baseUrl: row.base_url,
    notes: row.notes,
    accounts: parseAccounts(row.accounts).map((a) => ({
      id: a.id,
      label: a.label,
      username: a.username,
      password: a.password_enc ? MASK : '',
      hasPassword: !!a.password_enc,
      notes: a.notes,
      main: a.main === true,
    })),
    isDefault: row.is_default === 1,
    purpose: row.purpose,
    position: row.position,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function rows(projectId: string): QaEnvironmentRow[] {
  return getDb()
    .prepare('SELECT * FROM qa_environments WHERE project_id = ? ORDER BY position ASC, id ASC')
    .all(projectId) as QaEnvironmentRow[];
}

function row(projectId: string, id: string): QaEnvironmentRow | undefined {
  return getDb()
    .prepare('SELECT * FROM qa_environments WHERE project_id = ? AND id = ?')
    .get(projectId, id) as QaEnvironmentRow | undefined;
}

/** The environments (and test accounts) a session testing `purpose` targets may use. */
export function listQaEnvironments(
  projectId: string,
  purpose: QaEnvironmentPurpose = 'deployed',
): QaEnvironmentView[] {
  return rows(projectId)
    .filter((r) => r.purpose === purpose)
    .map(toView);
}

/**
 * Changes whenever the accounts or notes for `purpose` do. A password saved
 * again counts as a change, because its stored form is new.
 */
export function qaAccountsFingerprint(projectId: string, purpose: QaEnvironmentPurpose): string {
  const entries = rows(projectId)
    .filter((r) => r.purpose === purpose)
    .map((r) => [r.notes, r.accounts]);
  return createHash('sha256').update(JSON.stringify(entries)).digest('hex');
}

/** The test accounts Finalize QA signs in with, in display order. */
export function listFinalizeQaAccounts(projectId: string): QaEnvironmentAccountView[] {
  return listQaEnvironments(projectId, 'finalize').flatMap((e) => e.accounts);
}

/** Identifies a username and password as they are stored. */
export function qaCredentialsFingerprint(username: string, passwordEnc: string): string {
  return createHash('sha256')
    .update(JSON.stringify([username, passwordEnc]))
    .digest('hex');
}

/** The username and password of each Finalize QA account, as they are stored. */
export function finalizeQaLogins(projectId: string): QaTypedLogin[] {
  return rows(projectId)
    .filter((r) => r.purpose === 'finalize')
    .flatMap((r) => parseAccounts(r.accounts))
    .map((a) => ({ accountId: a.id, username: a.username, passwordEnc: a.password_enc }));
}

/**
 * Identifies the username and password of each Finalize QA account, by id. A
 * password saved again counts as a new one.
 */
export function finalizeQaCredentials(projectId: string): Map<string, string> {
  return new Map(
    finalizeQaLogins(projectId).map((l) => [
      l.accountId,
      qaCredentialsFingerprint(l.username, l.passwordEnc),
    ]),
  );
}

/** Every entry of either purpose, for the settings screen. */
export function listAllQaEnvironments(projectId: string): QaEnvironmentView[] {
  return rows(projectId).map(toView);
}

/** The project's default environment, or null when none is marked. */
export function getDefaultQaEnvironment(projectId: string): QaEnvironmentView | null {
  const r = rows(projectId).find((e) => e.is_default === 1);
  return r ? toView(r) : null;
}

function clearOtherDefaults(projectId: string, exceptId: string): void {
  getDb()
    .prepare(
      `UPDATE qa_environments SET is_default = 0, updated_at = datetime('now')
        WHERE project_id = ? AND id != ? AND is_default = 1`,
    )
    .run(projectId, exceptId);
}

function cleanIsDefault(value: unknown): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'boolean') throw new QaEnvironmentError('isDefault must be a boolean');
  return value;
}

export function getQaEnvironment(projectId: string, id: string): QaEnvironmentView | null {
  const r = row(projectId, id);
  return r ? toView(r) : null;
}

function cleanText(value: unknown, field: string, max: number): string {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') throw new QaEnvironmentError(`${field} must be a string`);
  const v = value.trim();
  if (v.length > max) throw new QaEnvironmentError(`${field} must be at most ${max} characters`);
  return v;
}

function cleanBaseUrl(value: unknown): string {
  const v = cleanText(value, 'baseUrl', QA_ENV_LIMITS.baseUrl);
  if (!v) return '';
  let url: URL;
  try {
    url = new URL(v);
  } catch {
    throw new QaEnvironmentError('baseUrl must be a full http(s) URL');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new QaEnvironmentError('baseUrl must be a full http(s) URL');
  }
  return v;
}

function newAccountId(): string {
  return `acc_${randomBytes(6).toString('hex')}`;
}

function mergeAccounts(
  input: QaEnvironmentAccountInput[] | undefined,
  existing: StoredAccount[],
): StoredAccount[] {
  if (input === undefined) return existing;
  if (!Array.isArray(input)) throw new QaEnvironmentError('accounts must be an array');
  if (input.length > QA_ENV_LIMITS.accounts) {
    throw new QaEnvironmentError(`At most ${QA_ENV_LIMITS.accounts} accounts per environment`);
  }
  const byId = new Map(existing.map((a) => [a.id, a]));
  const seen = new Set<string>();
  const marked = input.filter((a) => a?.main === true).length;
  if (marked > 1) throw new QaEnvironmentError('Only one account can be the main account');
  return input.map((a, i) => {
    const label = cleanText(a?.label, `accounts[${i}].label`, QA_ENV_LIMITS.label);
    if (!label) throw new QaEnvironmentError(`accounts[${i}].label is required`);
    // Only ids already in this environment are kept, so a caller cannot
    // adopt another environment's account (and its password) by id.
    const prior = typeof a.id === 'string' && !seen.has(a.id) ? byId.get(a.id) : undefined;
    const id = prior ? prior.id : newAccountId();
    seen.add(id);
    let password_enc = prior?.password_enc ?? '';
    if (a.password !== undefined && a.password !== MASK) {
      if (typeof a.password !== 'string') {
        throw new QaEnvironmentError(`accounts[${i}].password must be a string`);
      }
      if (a.password.length > QA_ENV_LIMITS.password) {
        throw new QaEnvironmentError(
          `accounts[${i}].password must be at most ${QA_ENV_LIMITS.password} characters`,
        );
      }
      password_enc = a.password ? encryptSecret(a.password) : '';
    }
    return {
      id,
      label,
      username: cleanText(a.username, `accounts[${i}].username`, QA_ENV_LIMITS.username),
      password_enc,
      notes: cleanText(a.notes, `accounts[${i}].notes`, QA_ENV_LIMITS.accountNotes),
      ...((marked ? a.main === true : a.main !== false && prior?.main) ? { main: true } : {}),
    };
  });
}

function cleanName(value: unknown): string {
  const name = cleanText(value, 'name', QA_ENV_LIMITS.name);
  if (!name) throw new QaEnvironmentError('name is required');
  return name;
}

function assertUniqueName(projectId: string, name: string, exceptId: string | null): void {
  const clash = rows(projectId).find(
    (r) => r.id !== exceptId && r.name.toLowerCase() === name.toLowerCase(),
  );
  if (clash) throw new QaEnvironmentError(`An environment named "${name}" already exists`, 409);
}

/** A `finalize` entry has no address of its own and cannot be a run target. */
function assertFinalizeFields(baseUrl: string, isDefault: boolean): void {
  if (baseUrl) {
    throw new QaEnvironmentError('The Finalize QA environment has no base URL: each run gets one');
  }
  if (isDefault) {
    throw new QaEnvironmentError('The Finalize QA environment cannot be the default');
  }
}

export function createQaEnvironment(
  projectId: string,
  input: QaEnvironmentInput,
): QaEnvironmentView {
  const name = cleanName(input.name);
  const existing = rows(projectId);
  if (existing.length >= QA_ENV_LIMITS.environments) {
    throw new QaEnvironmentError(`At most ${QA_ENV_LIMITS.environments} environments per project`);
  }
  assertUniqueName(projectId, name, null);
  const id = randomUUID();
  const position = existing.reduce((m, r) => Math.max(m, r.position + 1), 0);
  const isDefault = cleanIsDefault(input.isDefault) === true;
  const baseUrl = cleanBaseUrl(input.baseUrl);
  const notes = cleanText(input.notes, 'notes', QA_ENV_LIMITS.notes);
  const accounts = JSON.stringify(mergeAccounts(input.accounts ?? [], []));
  const purpose = input.purpose ?? 'deployed';
  if (purpose === 'finalize') {
    assertFinalizeFields(baseUrl, isDefault);
    if (existing.some((r) => r.purpose === 'finalize')) {
      throw new QaEnvironmentError('This project already has a Finalize QA environment', 409);
    }
  }
  getDb().transaction(() => {
    getDb()
      .prepare(
        `INSERT INTO qa_environments
           (id, project_id, name, base_url, notes, accounts, is_default, position, purpose)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, projectId, name, baseUrl, notes, accounts, isDefault ? 1 : 0, position, purpose);
    if (isDefault) clearOtherDefaults(projectId, id);
  })();
  return getQaEnvironment(projectId, id)!;
}

function hasPassword(account: StoredAccount, password: string): boolean {
  try {
    return !!account.password_enc && decryptSecret(account.password_enc) === password;
  } catch {
    return false;
  }
}

/**
 * Add accounts to the `finalize` entry, creating it if needed. One with the same
 * label is updated and the others stay. A password that is already saved is not
 * saved again, because that would count as a change (`qaAccountsFingerprint`).
 */
export function upsertFinalizeQaAccounts(
  projectId: string,
  accounts: ReadonlyArray<{ label: string; username: string; password: string; notes?: string }>,
): QaEnvironmentView {
  const current = rows(projectId).find((r) => r.purpose === 'finalize');
  if (!current) {
    return createQaEnvironment(projectId, {
      name: 'Finalize QA',
      purpose: 'finalize',
      accounts: [...accounts],
    });
  }
  const label = (a: { label: string }) => a.label.trim().toLowerCase();
  const stored = parseAccounts(current.accounts);
  const next: QaEnvironmentAccountInput[] = stored.map((old) => {
    const now = accounts.find((a) => label(a) === label(old));
    return {
      id: old.id,
      label: old.label,
      username: now?.username ?? old.username,
      notes: now?.notes ?? old.notes,
      ...(now && !hasPassword(old, now.password) ? { password: now.password } : {}),
    };
  });
  next.push(...accounts.filter((a) => !stored.some((old) => label(old) === label(a))));
  return updateQaEnvironment(projectId, current.id, { accounts: next });
}

export function updateQaEnvironment(
  projectId: string,
  id: string,
  input: Partial<QaEnvironmentInput>,
): QaEnvironmentView {
  const current = row(projectId, id);
  if (!current) throw new QaEnvironmentError('Environment not found', 404);
  const name = input.name === undefined ? current.name : cleanName(input.name);
  if (name !== current.name) assertUniqueName(projectId, name, id);
  const isDefault = cleanIsDefault(input.isDefault);
  const baseUrl = input.baseUrl === undefined ? current.base_url : cleanBaseUrl(input.baseUrl);
  const notes =
    input.notes === undefined
      ? current.notes
      : cleanText(input.notes, 'notes', QA_ENV_LIMITS.notes);
  const accounts = JSON.stringify(mergeAccounts(input.accounts, parseAccounts(current.accounts)));
  if (current.purpose === 'finalize') assertFinalizeFields(baseUrl, isDefault === true);
  const nextDefault = isDefault === undefined ? current.is_default : isDefault ? 1 : 0;
  getDb().transaction(() => {
    getDb()
      .prepare(
        `UPDATE qa_environments SET name = ?, base_url = ?, notes = ?, accounts = ?,
           is_default = ?, updated_at = datetime('now')
         WHERE id = ? AND project_id = ?`,
      )
      .run(name, baseUrl, notes, accounts, nextDefault, id, projectId);
    if (isDefault === true) clearOtherDefaults(projectId, id);
  })();
  return getQaEnvironment(projectId, id)!;
}

export function deleteQaEnvironment(projectId: string, id: string): boolean {
  const r = getDb()
    .prepare('DELETE FROM qa_environments WHERE project_id = ? AND id = ?')
    .run(projectId, id);
  return r.changes > 0;
}

// --- Project QA settings ---------------------------------------------------

export interface QaProjectSettingsView {
  projectId: string;
  /** Minutes a session-requested QA run waits after the session merged. */
  autoQaDelayMinutes: number;
}

export function getQaProjectSettings(projectId: string): QaProjectSettingsView {
  const r = getDb()
    .prepare('SELECT auto_qa_delay_minutes FROM qa_project_settings WHERE project_id = ?')
    .get(projectId) as { auto_qa_delay_minutes: number } | undefined;
  return { projectId, autoQaDelayMinutes: r?.auto_qa_delay_minutes ?? 0 };
}

export function updateQaProjectSettings(
  projectId: string,
  input: { autoQaDelayMinutes?: unknown },
): QaProjectSettingsView {
  const current = getQaProjectSettings(projectId);
  let delay = current.autoQaDelayMinutes;
  if (input.autoQaDelayMinutes !== undefined) {
    const v = input.autoQaDelayMinutes;
    if (typeof v !== 'number' || !Number.isInteger(v) || v < 0 || v > QA_SESSION_DELAY_MAX) {
      throw new QaEnvironmentError(
        `autoQaDelayMinutes must be a whole number from 0 to ${QA_SESSION_DELAY_MAX}`,
      );
    }
    delay = v;
  }
  getDb()
    .prepare(
      `INSERT INTO qa_project_settings (project_id, auto_qa_delay_minutes) VALUES (?, ?)
       ON CONFLICT(project_id) DO UPDATE SET
         auto_qa_delay_minutes = excluded.auto_qa_delay_minutes, updated_at = datetime('now')`,
    )
    .run(projectId, delay);
  return getQaProjectSettings(projectId);
}

// --- Password placeholders ----------------------------------------------

const PLACEHOLDER_RE = /\{\{\s*qa-password:([A-Za-z0-9_-]{1,64})\s*\}\}/g;

export function qaPasswordPlaceholder(accountId: string): string {
  return `{{qa-password:${accountId}}}`;
}

export function hasQaPasswordPlaceholder(text: string | undefined): boolean {
  if (!text) return false;
  PLACEHOLDER_RE.lastIndex = 0;
  return PLACEHOLDER_RE.test(text);
}

/** The login of an account as it is saved at one moment. */
export interface QaTypedLogin {
  accountId: string;
  username: string;
  passwordEnc: string;
}

export type QaPlaceholderResolution =
  | { ok: true; text: string; secrets: string[]; typed: QaTypedLogin[] }
  | { ok: false; error: string };

/**
 * Replace every `{{qa-password:<accountId>}}` in `text` with the stored
 * password of that account in `projectId`. Unknown accounts, accounts of the
 * other purpose, and accounts with no password are refused rather than typed
 * literally.
 */
export function resolveQaPasswordPlaceholders(
  projectId: string,
  text: string,
  purpose: QaEnvironmentPurpose = 'deployed',
): QaPlaceholderResolution {
  if (!hasQaPasswordPlaceholder(text)) return { ok: true, text, secrets: [], typed: [] };
  const accounts = new Map<string, StoredAccount>();
  for (const r of rows(projectId)) {
    if (r.purpose !== purpose) continue;
    for (const a of parseAccounts(r.accounts)) accounts.set(a.id, a);
  }
  const secrets: string[] = [];
  const typed: QaTypedLogin[] = [];
  let error: string | null = null;
  const out = text.replace(PLACEHOLDER_RE, (whole, id: string) => {
    if (error) return whole;
    const account = accounts.get(id);
    if (!account) {
      error = `No QA test account \`${id}\` for this run's target. Use an account id listed in the run's environments.`;
      return whole;
    }
    if (!account.password_enc) {
      error = `QA test account \`${id}\` (${account.label}) has no password saved. Mark the case blocked and say so.`;
      return whole;
    }
    let plain: string;
    try {
      plain = decryptSecret(account.password_enc);
    } catch {
      error = `The password for QA test account \`${id}\` could not be decrypted. Ask a human to re-save it in QA settings.`;
      return whole;
    }
    secrets.push(plain);
    typed.push({
      accountId: account.id,
      username: account.username,
      passwordEnc: account.password_enc,
    });
    return plain;
  });
  if (error) return { ok: false, error };
  return { ok: true, text: out, secrets, typed };
}

/**
 * Replace every occurrence of a substituted secret with `***`. Short
 * passwords are redacted too, even though that can mangle unrelated text in
 * the observation: a garbled observation is better than a leaked password.
 */
export function redactQaSecrets(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const s of [...secrets].sort((a, b) => b.length - a.length)) {
    if (s) out = out.split(s).join('***');
  }
  return out;
}

// --- Seed block -----------------------------------------------------------

function originOf(raw: string): string | null {
  try {
    return new URL(raw).origin;
  } catch {
    return null;
  }
}

/**
 * Markdown block listing a project's QA environments for a seed message.
 * Pure. Holds usernames and password placeholders, never plaintext passwords.
 * The environment whose base URL shares an origin with `targetUrl` is marked.
 */
export function buildQaEnvironmentsBlock(
  environments: readonly QaEnvironmentView[],
  targetUrl?: string | null,
): string {
  if (environments.length === 0) return '';
  const targetOrigin = targetUrl ? originOf(targetUrl) : null;
  const lines = [
    '### Environments',
    '',
    'Configured in QA settings for this project. Use these servers and test accounts instead of asking for them.',
  ];
  for (const env of environments) {
    const matches = !!targetOrigin && !!env.baseUrl && originOf(env.baseUrl) === targetOrigin;
    lines.push('', `#### ${env.name}${matches ? ' (this plan targets it)' : ''}`, '');
    if (env.baseUrl) lines.push(`- **Base URL:** ${env.baseUrl}`);
    if (env.notes) lines.push('- **Notes:**', '', env.notes.replace(/^/gm, '  '), '');
    if (env.accounts.length === 0) {
      lines.push('- **Test accounts:** none');
      continue;
    }
    lines.push('- **Test accounts:**');
    // Runs in Finalize's own environments report on accounts by id.
    const reported = env.purpose === 'finalize';
    const main = reported ? mainQaAccount(env.accounts) : null;
    for (const a of env.accounts) {
      const parts = [`**${a.label}**${a === main ? ' (main account)' : ''}`];
      if (reported) parts.push(`id \`${a.id}\``);
      parts.push(a.username ? `username \`${a.username}\`` : 'no username');
      parts.push(
        a.hasPassword ? `password \`${qaPasswordPlaceholder(a.id)}\`` : 'no password saved',
      );
      lines.push(`  - ${parts.join(', ')}${a.notes ? `. ${a.notes}` : ''}`);
    }
  }
  lines.push(
    '',
    'To enter a password, put its placeholder verbatim in the `text` of a `browser` or `preview` `type` action, e.g. `{"tool":"browser","op":"type","target":"#password","text":"{{qa-password:<accountId>}}"}`. The host types the real value; you never see it, so do not ask for it, echo it, or put the placeholder anywhere else.',
  );
  return lines.join('\n');
}

/**
 * Resolve password placeholders in the `text` of a ReAct `type` action.
 * Only QA sessions of a project may use them; anything else that carries a
 * placeholder is refused so it is never typed literally into a page.
 */
export function substituteQaTypeText(args: {
  sessionMode: string | null | undefined;
  projectId: string | null | undefined;
  op: string | undefined;
  text: string | undefined;
  /** What the session tests; only accounts of that purpose can be typed. */
  purpose?: QaEnvironmentPurpose;
}): QaPlaceholderResolution {
  const text = args.text ?? '';
  if (args.op !== 'type' || !hasQaPasswordPlaceholder(text)) {
    return { ok: true, text, secrets: [], typed: [] };
  }
  if (args.sessionMode !== 'qa' || !args.projectId) {
    return {
      ok: false,
      error: 'QA password placeholders only work in QA sessions of the project that owns them.',
    };
  }
  return resolveQaPasswordPlaceholders(args.projectId, text, args.purpose);
}

/** Every saved password of a project's QA test accounts, decrypted. */
export function loadQaProjectPasswords(projectId: string): string[] {
  const out: string[] = [];
  for (const r of rows(projectId)) {
    for (const a of parseAccounts(r.accounts)) {
      if (!a.password_enc) continue;
      try {
        const plain = decryptSecret(a.password_enc);
        if (plain) out.push(plain);
      } catch {
        /* undecryptable: nothing could have been typed from it */
      }
    }
  }
  return out;
}

function redactDeep<T>(value: T, secrets: readonly string[]): T {
  if (typeof value === 'string') return redactQaSecrets(value, secrets) as T;
  if (Array.isArray(value)) return value.map((v) => redactDeep(v, secrets)) as T;
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = redactDeep(v, secrets);
    }
    return out as T;
  }
  return value;
}

export type QaStepGuard =
  | { ok: false; error: string }
  | {
      ok: true;
      /** The `text` operand to run the step with (placeholders resolved). */
      text: string | undefined;
      /** Scrub every QA password out of a step result before anyone sees it. */
      redact: <R>(result: R) => R;
      /** The accounts whose password is in `text`. */
      typed: QaTypedLogin[];
    };

/**
 * One guard per `browser` / `preview` ReAct step. In a QA session it resolves
 * password placeholders in a `type` action and, for every step (not only the
 * one that typed), redacts all of the project's saved test passwords from the
 * result, so a page that later echoes a password (a "show password" toggle, a
 * validation message) cannot leak it through `read_page`, `extract`, or a
 * screenshot's page text.
 */
export function qaStepGuard(args: {
  sessionMode: string | null | undefined;
  projectId: string | null | undefined;
  op: string | undefined;
  text: string | undefined;
  /** What the session tests; only accounts of that purpose can be typed. */
  purpose?: QaEnvironmentPurpose;
}): QaStepGuard {
  const sub = substituteQaTypeText(args);
  if (!sub.ok) return sub;
  const { typed } = sub;
  const text = sub.secrets.length > 0 ? sub.text : args.text;
  if (args.sessionMode !== 'qa' || !args.projectId) {
    return { ok: true, text, redact: (r) => r, typed };
  }
  const secrets = [...new Set([...sub.secrets, ...loadQaProjectPasswords(args.projectId)])];
  if (secrets.length === 0) return { ok: true, text, redact: (r) => r, typed };
  return { ok: true, text, redact: (r) => redactDeep(r, secrets), typed };
}
