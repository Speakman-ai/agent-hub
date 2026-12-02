/**
 * Finalize on a local session of a project linked to a remote Hub: hand the
 * work to a cloud session on the linked project.
 *
 * The local server checks the folder (committed, on a branch that is not the
 * remote default), pushes the branch to the remote project's hosted repo with
 * the user's personal key, then calls the remote handoff API, which creates a
 * cloud session on that branch and starts Finalize there. Nothing about
 * Finalize runs locally except the push.
 *
 * The key is never written anywhere: it reaches git through `GIT_CONFIG_*`
 * environment variables for the one push command, so it is not in argv, the
 * remote URL or `.git/config`.
 *
 * Progress is stored per local session (`local_cloud_handoffs`) so a crash
 * between push and handoff can be retried (the remote handoff is idempotent on
 * the pushed sha), and so the session stays locked after the handoff.
 */
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { execFile } from 'node:child_process';
import type Database from 'better-sqlite3';
import { isLocalBundledServer } from './local-mode.js';
import { sessionWorksInPlace } from './project-mode.js';
import {
  getRemoteHubBridge,
  getRemoteHubKey,
  RemoteHubBridgeError,
  type RemoteHub,
} from './remote-hubs.js';
import {
  linkedRemoteFetch,
  linkedRemoteFor,
  listRemoteCardsForSession,
  relinkRemoteCardsToSession,
  RemoteBoardError,
  remoteHost,
  type RelinkResult,
} from './remote-board-link.js';
import {
  buildHandoffDigest,
  HANDOFF_SUMMARY_MAX_CHARS,
  HANDOFF_TRANSCRIPT_MAX_BYTES,
  HANDOFF_TRANSCRIPT_MAX_MESSAGES,
  type HandoffTranscriptMessage,
} from './session-handoff-transcript.js';
import { FINALIZE_TERMINAL_STATUSES } from './finalize/terminal-statuses.js';
import { hubProjectGitUrl } from './remote-project-link.js';
import type { MessageRow, Project, ProjectRemoteLink } from './types.js';

export type CloudFinalizeAutomation = 'manual' | 'review' | 'push' | 'merge';
export const CLOUD_FINALIZE_AUTOMATIONS: readonly CloudFinalizeAutomation[] = [
  'manual',
  'review',
  'push',
  'merge',
];

const GIT_TIMEOUT_MS = 30_000;
const PUSH_TIMEOUT_MS = 180_000;
const MAX_HANDOFF_CARD_IDS = 50;
const HANDOFF_TITLE_MAX = 200;
const TERMINAL = new Set<string>(FINALIZE_TERMINAL_STATUSES);

export class CloudFinalizeError extends Error {
  constructor(
    readonly code: string,
    readonly status: number,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
  }
}

// ── git ────────────────────────────────────────────────────────────────────

export interface GitResult {
  stdout: string;
  stderr: string;
}

/** Runs git; swappable in tests to observe argv and env. */
export type GitRunner = (
  cwd: string,
  args: string[],
  opts?: {
    env?: Record<string, string>;
    timeoutMs?: number;
    /**
     * Run without the caller's environment and without global or system git
     * config, so nothing outside `env` can steer the command.
     */
    isolated?: boolean;
  },
) => Promise<GitResult>;

/** Environment for an isolated git command: no inherited GIT_* or config files. */
export function isolatedGitEnv(home: string): Record<string, string> {
  const env: Record<string, string> = {
    HOME: home,
    XDG_CONFIG_HOME: home,
    GIT_CONFIG_GLOBAL: os.devNull,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
  };
  // AGENT_HUB_REAL_GIT only names the git binary: the git wrapper on PATH in
  // Hub-spawned shells needs it to find the real one.
  for (const name of [
    'PATH',
    'SYSTEMROOT',
    'TMPDIR',
    'TEMP',
    'TMP',
    'LANG',
    'AGENT_HUB_REAL_GIT',
  ]) {
    const v = process.env[name];
    if (v) env[name] = v;
  }
  return env;
}

export class GitCommandError extends Error {
  constructor(
    message: string,
    readonly stderr: string,
    /** Killed at the deadline: the command may have finished on the other end. */
    readonly timedOut = false,
  ) {
    super(message);
  }
}

const defaultGit: GitRunner = (cwd, args, opts = {}) =>
  new Promise((resolve, reject) => {
    execFile(
      'git',
      args,
      {
        cwd,
        timeout: opts.timeoutMs ?? GIT_TIMEOUT_MS,
        maxBuffer: 8 * 1024 * 1024,
        env: opts.isolated
          ? { ...isolatedGitEnv(cwd), ...(opts.env ?? {}) }
          : { ...process.env, GIT_TERMINAL_PROMPT: '0', ...(opts.env ?? {}) },
      },
      (err, stdout, stderr) => {
        if (err) {
          const text = String(stderr || '').trim() || err.message;
          const killed = (err as { killed?: boolean }).killed === true;
          reject(new GitCommandError(text, String(stderr || ''), killed));
          return;
        }
        resolve({ stdout: String(stdout), stderr: String(stderr) });
      },
    );
  });

let gitRunner: GitRunner = defaultGit;

/** Test seam: swap the git runner. Returns the previous one. */
export function setCloudFinalizeGitRunner(next: GitRunner | null): GitRunner {
  const prev = gitRunner;
  gitRunner = next ?? defaultGit;
  return prev;
}

async function gitOut(cwd: string, args: string[]): Promise<string | null> {
  try {
    return (await gitRunner(cwd, args)).stdout.trim();
  } catch {
    return null;
  }
}

/**
 * Env that gives one git command an `Authorization` header for exactly
 * `repoUrl` (the Hub git host accepts `Bearer ahub_...`). The header is keyed
 * on the URL, so git sends it nowhere else, also when an `insteadOf` rule or a
 * redirect points the request at another host; redirects are refused too.
 * Nothing is written to config.
 */
export function gitAuthEnv(key: string, repoUrl: string): Record<string, string> {
  return {
    GIT_CONFIG_COUNT: '2',
    GIT_CONFIG_KEY_0: `http.${repoUrl}.extraHeader`,
    GIT_CONFIG_VALUE_0: `Authorization: Bearer ${key}`,
    GIT_CONFIG_KEY_1: 'http.followRedirects',
    GIT_CONFIG_VALUE_1: 'false',
    GIT_TERMINAL_PROMPT: '0',
    // No askpass or credential helper may store or prompt for anything.
    GIT_ASKPASS: 'true',
    SSH_ASKPASS: 'true',
  };
}

/** Remove the key from text that may be shown or logged. */
export function redactKey(text: string, key: string): string {
  return key ? text.split(key).join('[redacted]') : text;
}

/** A branch name git accepts, built from free text. Empty when nothing usable is left. */
export function sanitizeBranchName(raw: string): string {
  const printable = Array.from(raw, (ch) => {
    const code = ch.charCodeAt(0);
    return code < 0x20 || code === 0x7f ? '-' : ch;
  }).join('');
  let name = printable
    .trim()
    .replace(/\s+/g, '-')
    .replace(/[~^:?*[\\]/g, '-')
    .replace(/@\{/g, '-')
    .replace(/\.{2,}/g, '.')
    .replace(/\/{2,}/g, '/')
    .replace(/-{2,}/g, '-');
  name = name
    .split('/')
    .map((part) =>
      part
        .replace(/^[.-]+/, '')
        .replace(/\.lock$/i, '')
        .replace(/\.+$/, ''),
    )
    .filter(Boolean)
    .join('/');
  name = name.replace(/^[-/]+/, '').replace(/[/.]+$/, '');
  if (name === '@') return '';
  return name.slice(0, 100).replace(/[/.-]+$/, '');
}

function slug(text: string, max = 40): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, max)
    .replace(/-+$/, '');
}

export function suggestBranchName(
  sessionName: string | null | undefined,
  sessionId: string,
): string {
  const base = slug(sessionName ?? '') || 'work';
  return `local/${base}-${sessionId.slice(0, 8)}`;
}

export interface WorkingTreeState {
  isRepo: boolean;
  /** Current branch, or null on a detached or unborn HEAD. */
  branch: string | null;
  headSha: string | null;
  changedFiles: string[];
}

/**
 * Branch, HEAD and uncommitted files of the folder. Every fallback here must
 * fail closed: a failed repo check reads as "not a repo" (refused), a failed
 * HEAD lookup as "no commits" (refused), a failed branch lookup as detached
 * (a branch name is asked for). `git status` has no safe default, since an
 * empty answer would mean "clean" and hand off HEAD without the uncommitted
 * work, so its failure is thrown.
 */
export async function readWorkingTree(cwd: string): Promise<WorkingTreeState> {
  const inside = await gitOut(cwd, ['rev-parse', '--is-inside-work-tree']);
  if (inside !== 'true') return { isRepo: false, branch: null, headSha: null, changedFiles: [] };
  const [branch, headSha, status] = await Promise.all([
    gitOut(cwd, ['symbolic-ref', '--quiet', '--short', 'HEAD']),
    gitOut(cwd, ['rev-parse', '--verify', '--quiet', 'HEAD']),
    gitRunner(cwd, ['status', '--porcelain=v1', '-z', '--untracked-files=all']).then(
      (r) => r.stdout,
      (err: unknown) => {
        throw new CloudFinalizeError(
          'git_status_failed',
          500,
          `Could not read uncommitted changes (git status failed): ${(err as Error)?.message || 'unknown error'}`,
        );
      },
    ),
  ]);
  const changedFiles: string[] = [];
  const parts = status.split('\0');
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i];
    if (entry.length < 4) continue;
    changedFiles.push(entry.slice(3));
    // A rename or copy is followed by its source path.
    if (entry[0] === 'R' || entry[0] === 'C') i++;
  }
  return { isRepo: true, branch: branch || null, headSha: headSha || null, changedFiles };
}

/** Commit message from the session: first ask as the subject, changed files as the body. */
export function buildCommitMessage(
  sessionName: string | null | undefined,
  messages: ReadonlyArray<Pick<MessageRow, 'role' | 'content'>>,
  changedFiles: readonly string[],
): string {
  const firstAsk = messages.find((m) => m.role === 'user' && m.content.trim())?.content ?? '';
  const raw =
    firstAsk
      .split('\n')
      .map((l) => l.trim())
      .find(Boolean) ||
    sessionName?.trim() ||
    'Local changes';
  const subject = raw.length > 72 ? `${raw.slice(0, 71).trimEnd()}…` : raw;
  const shown = changedFiles.slice(0, 20);
  const body = shown.map((f) => `- ${f}`);
  if (changedFiles.length > shown.length) {
    body.push(`- and ${changedFiles.length - shown.length} more`);
  }
  return body.length ? `${subject}\n\n${body.join('\n')}` : subject;
}

// ── store ──────────────────────────────────────────────────────────────────

export type CloudHandoffStatus = 'pushed' | 'handed_off';

export interface CloudHandoffRecord {
  localSessionId: string;
  hubUrl: string;
  remoteProjectId: string;
  remoteProjectName: string;
  branch: string;
  baseBranch: string;
  pushedSha: string;
  automation: CloudFinalizeAutomation;
  status: CloudHandoffStatus;
  handoffId: string | null;
  cloudSessionId: string | null;
  sessionUrl: string | null;
  finalizeRunId: string | null;
  /** Last remote Finalize status seen, or the handoff's setup state. */
  remoteStatus: string | null;
  remoteError: string | null;
  failedRelinks: Array<{ cardId: string; error: string }>;
  /**
   * The handoff is confirmed but moving the remote cards onto the cloud
   * session has not finished (or its result was never saved). Cleared only
   * when a relink result is stored; every read path finishes it.
   */
  relinkPending: boolean;
  createdAt: string;
  updatedAt: string;
}

interface Row {
  local_session_id: string;
  hub_url: string;
  remote_project_id: string;
  remote_project_name: string;
  branch: string;
  base_branch: string;
  pushed_sha: string;
  automation: string;
  status: string;
  handoff_id: string | null;
  cloud_session_id: string | null;
  session_url: string | null;
  finalize_run_id: string | null;
  remote_status: string | null;
  remote_error: string | null;
  failed_relinks: string | null;
  relink_pending: number;
  created_at: string;
  updated_at: string;
}

let dbOverride: Database.Database | null = null;
const prepared = new WeakSet<Database.Database>();

/** Test seam: use this database. Pass null to restore. */
export function setCloudFinalizeDb(db: Database.Database | null): void {
  dbOverride = db;
}

async function store(): Promise<Database.Database> {
  const db = dbOverride ?? (await import('./db.js')).getDb();
  if (!prepared.has(db)) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS local_cloud_handoffs (
        local_session_id TEXT PRIMARY KEY,
        hub_url TEXT NOT NULL,
        remote_project_id TEXT NOT NULL,
        remote_project_name TEXT NOT NULL,
        branch TEXT NOT NULL,
        base_branch TEXT NOT NULL,
        pushed_sha TEXT NOT NULL,
        automation TEXT NOT NULL,
        status TEXT NOT NULL,
        handoff_id TEXT,
        cloud_session_id TEXT,
        session_url TEXT,
        finalize_run_id TEXT,
        remote_status TEXT,
        remote_error TEXT,
        failed_relinks TEXT,
        handoff_posted INTEGER NOT NULL DEFAULT 0,
        relink_pending INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      );
    `);
    const cols = db.prepare(`PRAGMA table_info(local_cloud_handoffs)`).all() as Array<{
      name: string;
    }>;
    for (const col of ['handoff_posted', 'relink_pending']) {
      if (!cols.some((c) => c.name === col)) {
        db.exec(`ALTER TABLE local_cloud_handoffs ADD COLUMN ${col} INTEGER NOT NULL DEFAULT 0`);
      }
    }
    prepared.add(db);
  }
  return db;
}

function parseFailed(raw: string | null): CloudHandoffRecord['failedRelinks'] {
  if (!raw) return [];
  try {
    const v = JSON.parse(raw) as unknown;
    return Array.isArray(v)
      ? v.filter(
          (x): x is { cardId: string; error: string } =>
            !!x && typeof x.cardId === 'string' && typeof x.error === 'string',
        )
      : [];
  } catch {
    return [];
  }
}

function fromRow(r: Row): CloudHandoffRecord {
  return {
    localSessionId: r.local_session_id,
    hubUrl: r.hub_url,
    remoteProjectId: r.remote_project_id,
    remoteProjectName: r.remote_project_name,
    branch: r.branch,
    baseBranch: r.base_branch,
    pushedSha: r.pushed_sha,
    automation: (CLOUD_FINALIZE_AUTOMATIONS as readonly string[]).includes(r.automation)
      ? (r.automation as CloudFinalizeAutomation)
      : 'merge',
    status: r.status === 'handed_off' ? 'handed_off' : 'pushed',
    handoffId: r.handoff_id,
    cloudSessionId: r.cloud_session_id,
    sessionUrl: r.session_url,
    finalizeRunId: r.finalize_run_id,
    remoteStatus: r.remote_status,
    remoteError: r.remote_error,
    failedRelinks: parseFailed(r.failed_relinks),
    relinkPending: Number(r.relink_pending) === 1,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

export async function getCloudHandoff(localSessionId: string): Promise<CloudHandoffRecord | null> {
  const db = await store();
  const row = db
    .prepare(`SELECT * FROM local_cloud_handoffs WHERE local_session_id = ?`)
    .get(localSessionId) as Row | undefined;
  return row ? fromRow(row) : null;
}

async function savePushed(rec: {
  localSessionId: string;
  link: ProjectRemoteLink;
  branch: string;
  baseBranch: string;
  pushedSha: string;
  automation: CloudFinalizeAutomation;
}): Promise<void> {
  const db = await store();
  db.prepare(
    `INSERT INTO local_cloud_handoffs
       (local_session_id, hub_url, remote_project_id, remote_project_name, branch, base_branch,
        pushed_sha, automation, status)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pushed')
     ON CONFLICT (local_session_id) DO UPDATE SET
       hub_url = excluded.hub_url,
       remote_project_id = excluded.remote_project_id,
       remote_project_name = excluded.remote_project_name,
       branch = excluded.branch,
       base_branch = excluded.base_branch,
       pushed_sha = excluded.pushed_sha,
       automation = excluded.automation,
       status = 'pushed',
       handoff_posted = 0,
       updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
     WHERE local_cloud_handoffs.status = 'pushed'`,
  ).run(
    rec.localSessionId,
    rec.link.hubUrl,
    rec.link.projectId,
    rec.link.projectName,
    rec.branch,
    rec.baseBranch,
    rec.pushedSha,
    rec.automation,
  );
}

async function updateRecord(
  localSessionId: string,
  fields: Partial<{
    status: CloudHandoffStatus;
    handoff_id: string | null;
    cloud_session_id: string | null;
    session_url: string | null;
    finalize_run_id: string | null;
    remote_status: string | null;
    remote_error: string | null;
    failed_relinks: string | null;
    relink_pending: 0 | 1;
  }>,
): Promise<void> {
  const keys = Object.keys(fields);
  if (!keys.length) return;
  const db = await store();
  db.prepare(
    `UPDATE local_cloud_handoffs SET ${keys.map((k) => `${k} = @${k}`).join(', ')},
       updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
     WHERE local_session_id = @localSessionId`,
  ).run({ ...fields, localSessionId });
}

// ── lock ───────────────────────────────────────────────────────────────────

const inFlight = new Set<string>();
/**
 * Folder (resolved path) to the session finalizing it. Every in-place session
 * of a project shares its folder, and Finalize switches, commits and reads
 * HEAD there, so only one Finalize may touch a folder at a time and no agent
 * turn in that folder may start while it runs.
 */
const finalizingFolders = new Map<string, string>();

export function folderKey(cwd: string): string {
  return path.resolve(cwd);
}

export const CLOUD_HANDOFF_LOCK_MESSAGE =
  'Handed off to the cloud. Start a new local session for more work.';
export const CLOUD_FOLDER_FINALIZING_MESSAGE =
  'Another session is finalizing this folder in the cloud. Try again when it finishes.';
export const CLOUD_HANDOFF_PENDING_MESSAGE =
  'This session pushed its branch for a cloud handoff that is not confirmed yet. Click Finalize to finish it.';

/**
 * Why agent turns are refused on this session, or null when they are not.
 * The lock starts at the push: once the branch is on the remote, the remote
 * may already have accepted the handoff even if its answer never arrived, so
 * the session stays locked until the handoff is confirmed or the remote
 * refuses it outright.
 */
/**
 * Agent turns admitted in an in-place folder that are not yet in the caller's
 * active-process map: folder to (session id to count). Finalize counts them as
 * busy, so a turn and a Finalize can never both get past their checks.
 */
const admittedTurns = new Map<string, Map<string, number>>();

/** Agent turns currently holding a reservation on this folder. */
export function admittedTurnsInFolder(cwd: string): number {
  let n = 0;
  for (const c of admittedTurns.get(folderKey(cwd))?.values() ?? []) n += c;
  return n;
}

/** The reason a turn would be refused, read synchronously after the stored record. */
function lockReasonFor(
  localSessionId: string,
  rec: CloudHandoffRecord | null,
  folder: string | null,
): string | null {
  if (folder) {
    const owner = finalizingFolders.get(folder);
    if (owner && owner !== localSessionId) return CLOUD_FOLDER_FINALIZING_MESSAGE;
  }
  if (rec?.status === 'handed_off') return CLOUD_HANDOFF_LOCK_MESSAGE;
  if (rec?.status === 'pushed' || inFlight.has(localSessionId)) {
    return CLOUD_HANDOFF_PENDING_MESSAGE;
  }
  return null;
}

/** Why agent turns are refused on this session right now, or null. Read only. */
export async function cloudHandoffLockReason(
  localSessionId: string,
  /** The folder the session edits in place, or null for a worktree session. */
  inPlaceFolder: string | null = null,
): Promise<string | null> {
  if (!isLocalBundledServer()) return null;
  const rec = await getCloudHandoff(localSessionId);
  return lockReasonFor(localSessionId, rec, inPlaceFolder ? folderKey(inPlaceFolder) : null);
}

/**
 * Admit an agent turn, or refuse it with the reason. An admitted turn in an
 * in-place folder holds a reservation on that folder until `release` is
 * called, which the caller does once the turn is in its active-process map
 * (where Finalize's busy check sees it) or the turn ends.
 *
 * The check and the reservation happen in one synchronous step after the only
 * await, and Finalize takes the folder lock and checks reservations in one
 * synchronous step too, so whichever runs first, the other sees it.
 */
export async function admitAgentTurn(
  localSessionId: string,
  inPlaceFolder: string | null,
): Promise<{ reason: string | null; release: () => void }> {
  const none = () => {};
  if (!isLocalBundledServer()) return { reason: null, release: none };
  const rec = await getCloudHandoff(localSessionId);
  const folder = inPlaceFolder ? folderKey(inPlaceFolder) : null;
  const reason = lockReasonFor(localSessionId, rec, folder);
  if (reason || !folder) return { reason, release: none };
  const turns = admittedTurns.get(folder) ?? new Map<string, number>();
  turns.set(localSessionId, (turns.get(localSessionId) ?? 0) + 1);
  admittedTurns.set(folder, turns);
  let released = false;
  return {
    reason: null,
    release: () => {
      if (released) return;
      released = true;
      const n = (turns.get(localSessionId) ?? 1) - 1;
      if (n > 0) turns.set(localSessionId, n);
      else turns.delete(localSessionId);
      if (turns.size === 0 && admittedTurns.get(folder) === turns) admittedTurns.delete(folder);
    },
  };
}

/**
 * Whether a handoff POST was ever sent for the session's pending push. Once
 * one was, the remote may hold a handoff whatever later answers say, unless
 * an answer proves otherwise (see `provesNoHandoff`).
 */
async function handoffWasPosted(localSessionId: string): Promise<boolean> {
  const db = await store();
  const row = db
    .prepare(`SELECT handoff_posted FROM local_cloud_handoffs WHERE local_session_id = ?`)
    .get(localSessionId) as { handoff_posted: number } | undefined;
  return row?.handoff_posted === 1;
}

async function markHandoffPosted(localSessionId: string): Promise<void> {
  const db = await store();
  db.prepare(`UPDATE local_cloud_handoffs SET handoff_posted = 1 WHERE local_session_id = ?`).run(
    localSessionId,
  );
}

/**
 * Codes the remote handoff route answers only after its idempotency lookup
 * found no handoff for this (branch, sha). Any other refusal (rate limiting,
 * auth, validation, a proxy) can come before that lookup and says nothing
 * about an earlier request.
 */
const NO_HANDOFF_CODES = new Set([
  'branch_not_found',
  'head_mismatch',
  'default_branch',
  'base_is_branch',
  'base_not_found',
  'empty_branch',
]);

/**
 * True only when a refusal proves the remote holds no handoff for this push,
 * so the local lock may be released. A refusal of the first POST ever sent
 * for the push proves it (nothing earlier could have landed). After that,
 * only a code from past the remote's idempotency lookup does.
 */
export function provesNoHandoff(
  status: number,
  code: string | null,
  postedBefore: boolean,
): boolean {
  if (status < 400 || status >= 500) return false;
  if (!postedBefore) return true;
  return code !== null && NO_HANDOFF_CODES.has(code);
}

async function dropUnconfirmedHandoff(localSessionId: string): Promise<void> {
  const db = await store();
  db.prepare(
    `DELETE FROM local_cloud_handoffs WHERE local_session_id = ? AND status = 'pushed'`,
  ).run(localSessionId);
}

// ── preconditions ──────────────────────────────────────────────────────────

export interface LocalSessionRef {
  id: string;
  name?: string | null;
  use_worktree: number;
  worktree_path?: string | null;
  sidebar_parent_id?: string | null;
}

export interface CloudFinalizeTarget {
  hubUrl: string;
  host: string;
  projectId: string;
  projectName: string;
  gitRemoteName: string;
}

export type HubState = 'ok' | 'signed_out' | 'unreachable' | 'unavailable';

export interface CloudFinalizeState {
  /** False for sessions this flow does not apply to (unlinked, worktree, hosted). */
  available: boolean;
  target: CloudFinalizeTarget | null;
  hub: { state: HubState; message: string | null };
  isRepo: boolean;
  branch: string | null;
  headSha: string | null;
  defaultBranch: string | null;
  /** On a detached HEAD or the remote default branch: a new branch is needed. */
  needsBranch: boolean;
  suggestedBranch: string;
  dirty: boolean;
  changedFiles: string[];
  suggestedCommitMessage: string | null;
  handoff: CloudHandoffRecord | null;
}

export interface CloudFinalizeContext {
  project: Project | null;
  session: LocalSessionRef | null;
  messages: () => MessageRow[];
}

function linkFor(ctx: CloudFinalizeContext): ProjectRemoteLink | null {
  const link = linkedRemoteFor(ctx.project);
  if (!link || !ctx.session) return null;
  if (!sessionWorksInPlace(ctx.project, ctx.session)) return null;
  return link;
}

function targetOf(link: ProjectRemoteLink): CloudFinalizeTarget {
  return {
    hubUrl: link.hubUrl,
    host: remoteHost(link.hubUrl),
    projectId: link.projectId,
    projectName: link.projectName || link.projectId,
    gitRemoteName: link.gitRemoteName,
  };
}

function hubError(err: unknown, link: ProjectRemoteLink): { state: HubState; message: string } {
  if (err instanceof RemoteBoardError) {
    if (err.code === 'signed_out') return { state: 'signed_out', message: err.message };
    if (err.code === 'unavailable') return { state: 'unavailable', message: err.message };
    return { state: 'unreachable', message: err.message };
  }
  if (err instanceof RemoteHubBridgeError) {
    if (err.code === 'signed_out' || err.code === 'unknown_hub') {
      return {
        state: 'signed_out',
        message: `Signed out of the remote Hub ${remoteHost(link.hubUrl)}. Sign in again in Settings > Remote Hubs.`,
      };
    }
    return { state: 'unavailable', message: err.message };
  }
  return {
    state: 'unreachable',
    message: `remote Hub unreachable: ${remoteHost(link.hubUrl)}`,
  };
}

/**
 * Ask the remote Hub for the project's default branch. This is also the live
 * check that the Hub is reachable and still accepts the saved key.
 */
async function probeHub(
  link: ProjectRemoteLink,
): Promise<{ state: HubState; message: string | null; defaultBranch: string | null }> {
  const bridge = getRemoteHubBridge();
  if (!bridge.available()) {
    return {
      state: 'unavailable',
      message: 'Remote Hubs need the Agent Hub desktop app.',
      defaultBranch: null,
    };
  }
  try {
    const hubs = await bridge.request<RemoteHub[]>('list');
    const hub = hubs.find((h) => h.id === link.hubId) ?? hubs.find((h) => h.url === link.hubUrl);
    if (!hub || hub.status === 'signed_out') {
      return { ...hubError(new RemoteHubBridgeError('signed_out', ''), link), defaultBranch: null };
    }
    const res = await linkedRemoteFetch(
      link,
      `/api/projects/${encodeURIComponent(link.projectId)}/git-host/branches`,
      { headers: { Accept: 'application/json' } },
      15_000,
    );
    if (!res.ok) {
      return {
        state: 'unreachable',
        message: `The remote Hub answered HTTP ${res.status} for ${link.projectName || link.projectId}.`,
        defaultBranch: null,
      };
    }
    const body = (await res.json().catch(() => null)) as { defaultBranch?: unknown } | null;
    const defaultBranch =
      typeof body?.defaultBranch === 'string' && body.defaultBranch ? body.defaultBranch : null;
    return { state: 'ok', message: null, defaultBranch };
  } catch (err) {
    return { ...hubError(err, link), defaultBranch: null };
  }
}

/** Everything the Finalize dialog needs, read without changing anything. */
export async function inspectCloudFinalize(ctx: CloudFinalizeContext): Promise<CloudFinalizeState> {
  const link = linkFor(ctx);
  const session = ctx.session;
  const empty: CloudFinalizeState = {
    available: false,
    target: null,
    hub: { state: 'unavailable', message: null },
    isRepo: false,
    branch: null,
    headSha: null,
    defaultBranch: null,
    needsBranch: false,
    suggestedBranch: '',
    dirty: false,
    changedFiles: [],
    suggestedCommitMessage: null,
    handoff: null,
  };
  if (!link || !session || !ctx.project) return empty;
  const handoff = await getCloudHandoff(session.id);
  const [tree, hub] = await Promise.all([readWorkingTree(ctx.project.cwd), probeHub(link)]);
  const defaultBranch = hub.defaultBranch;
  const needsBranch = !tree.branch || (defaultBranch !== null && tree.branch === defaultBranch);
  const dirty = tree.changedFiles.length > 0;
  return {
    available: true,
    target: targetOf(link),
    hub: { state: hub.state, message: hub.message },
    isRepo: tree.isRepo,
    branch: tree.branch,
    headSha: tree.headSha,
    defaultBranch,
    needsBranch,
    suggestedBranch: suggestBranchName(session.name, session.id),
    dirty,
    changedFiles: tree.changedFiles.slice(0, 200),
    suggestedCommitMessage: dirty
      ? buildCommitMessage(session.name, ctx.messages(), tree.changedFiles)
      : null,
    handoff,
  };
}

// ── transcript ─────────────────────────────────────────────────────────────

/**
 * The session's messages in the handoff shape, oldest first, trimmed from the
 * oldest end to the remote caps. Returns how many were dropped.
 */
export function buildHandoffTranscript(
  messages: ReadonlyArray<Pick<MessageRow, 'role' | 'content' | 'created_at'>>,
  limits: { maxMessages?: number; maxBytes?: number } = {},
): { transcript: HandoffTranscriptMessage[]; dropped: number } {
  const maxMessages = limits.maxMessages ?? HANDOFF_TRANSCRIPT_MAX_MESSAGES;
  const maxBytes = limits.maxBytes ?? HANDOFF_TRANSCRIPT_MAX_BYTES;
  const usable = messages.filter(
    (m) =>
      (m.role === 'user' || m.role === 'assistant' || m.role === 'system') &&
      typeof m.content === 'string' &&
      m.content.trim(),
  );
  const kept: HandoffTranscriptMessage[] = [];
  let bytes = 0;
  for (let i = usable.length - 1; i >= 0 && kept.length < maxMessages; i--) {
    const m = usable[i];
    const size = Buffer.byteLength(m.content, 'utf8');
    if (bytes + size > maxBytes) break;
    bytes += size;
    kept.push({ role: m.role, content: m.content, created_at: toIso(m.created_at) });
  }
  kept.reverse();
  return { transcript: kept, dropped: usable.length - kept.length };
}

function toIso(ts: string | null | undefined): string | null {
  if (!ts) return null;
  // SQLite `datetime('now')` is UTC without a zone marker.
  const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(ts)
    ? `${ts.replace(' ', 'T')}Z`
    : ts;
  const ms = Date.parse(normalized);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

/** Summary over the whole transcript, so asks trimmed from the upload still count. */
export function buildHandoffSummary(
  all: ReadonlyArray<Pick<MessageRow, 'role' | 'content'>>,
  dropped: number,
): string {
  const usable = all.filter(
    (m): m is HandoffTranscriptMessage =>
      (m.role === 'user' || m.role === 'assistant' || m.role === 'system') && !!m.content?.trim(),
  );
  let summary = buildHandoffDigest(usable);
  if (dropped > 0) {
    summary += `\n\n(${dropped} older messages were left out of the uploaded transcript.)`;
  }
  return summary.trim().slice(0, HANDOFF_SUMMARY_MAX_CHARS);
}

// ── run ────────────────────────────────────────────────────────────────────

export interface CloudFinalizeInput {
  automation?: CloudFinalizeAutomation;
  /** Commit every change with this message first. Required when the tree is dirty. */
  commitMessage?: string;
  /** Create and switch to this branch first. Required on a detached HEAD or the default branch. */
  branchName?: string;
}

export interface CloudFinalizeDeps {
  /**
   * A session with an agent turn running in this folder (the finalizing
   * session itself or another in-place session of the project), or null.
   */
  busySessionInFolder?: (cwd: string) => string | null;
  broadcast?: (data: Record<string, unknown>) => void;
}

export interface CloudFinalizeResult {
  handoff: CloudHandoffRecord;
  relink: RelinkResult;
  created: boolean;
}

interface RemoteHandoffResponse {
  handoffId?: unknown;
  sessionId?: unknown;
  finalizeRunId?: unknown;
  sessionUrl?: unknown;
  status?: unknown;
  error?: unknown;
  ignoredCardIds?: unknown;
  created?: unknown;
}

function str(v: unknown): string | null {
  return typeof v === 'string' && v ? v : null;
}

/**
 * Commit (when asked), branch (when asked), push, hand off, relink cards.
 * Each step refuses with a `CloudFinalizeError` whose code the dialog reads.
 */
export async function runCloudFinalize(
  ctx: CloudFinalizeContext,
  input: CloudFinalizeInput,
  deps: CloudFinalizeDeps = {},
): Promise<CloudFinalizeResult> {
  if (!isLocalBundledServer()) {
    throw new CloudFinalizeError(
      'requires_local_mode',
      400,
      'Cloud Finalize runs from the local desktop app.',
    );
  }
  const link = linkFor(ctx);
  const session = ctx.session;
  const project = ctx.project;
  if (!link || !session || !project) {
    throw new CloudFinalizeError(
      'not_linked',
      400,
      'This session is not in a local project linked to a remote Hub.',
    );
  }
  const existing = await getCloudHandoff(session.id);
  if (existing?.status === 'handed_off') {
    // Card moves interrupted after the handoff was confirmed are finished here.
    const relink = existing.relinkPending
      ? await relinkCards(session.id)
      : { relinked: [], skipped: [], failed: existing.failedRelinks };
    return { handoff: (await getCloudHandoff(session.id))!, relink, created: false };
  }
  const folder = folderKey(project.cwd);
  const owner = finalizingFolders.get(folder);
  if (owner === session.id || inFlight.has(session.id)) {
    throw new CloudFinalizeError('in_progress', 409, 'A handoff for this session is running.');
  }
  if (owner) {
    throw new CloudFinalizeError('folder_busy', 409, CLOUD_FOLDER_FINALIZING_MESSAGE);
  }
  // Taken before the busy check: from here no new turn in this folder starts.
  finalizingFolders.set(folder, session.id);
  inFlight.add(session.id);
  try {
    const assertIdle = () => assertFolderIdle(project.cwd, session.id, deps);
    assertIdle();
    return await runLocked(project, session, link, ctx, input, deps, assertIdle);
  } finally {
    inFlight.delete(session.id);
    finalizingFolders.delete(folder);
  }
}

function assertFolderIdle(cwd: string, sessionId: string, deps: CloudFinalizeDeps): void {
  const admitted = admittedTurns.get(folderKey(cwd));
  const busy =
    (admitted && admitted.size > 0 ? [...admitted.keys()][0] : null) ??
    deps.busySessionInFolder?.(cwd);
  if (!busy) return;
  throw new CloudFinalizeError(
    'session_busy',
    409,
    busy === sessionId
      ? 'The agent is still working. Wait for the turn to finish or stop it first.'
      : 'An agent in another session is working in this folder. Wait for it to finish or stop it first.',
    { busySessionId: busy },
  );
}

async function runLocked(
  project: Project,
  session: LocalSessionRef,
  link: ProjectRemoteLink,
  ctx: CloudFinalizeContext,
  input: CloudFinalizeInput,
  deps: CloudFinalizeDeps,
  assertIdle: () => void,
): Promise<CloudFinalizeResult> {
  const cwd = project.cwd;
  const automation = input.automation ?? 'merge';

  const hub = await probeHub(link);
  if (hub.state !== 'ok') {
    throw new CloudFinalizeError(
      hub.state === 'signed_out' ? 'signed_out' : 'remote_unreachable',
      hub.state === 'signed_out' ? 422 : 502,
      hub.message ?? 'The remote Hub is not available.',
    );
  }
  // An earlier attempt pushed and may have been accepted: settle that handoff
  // with the recorded branch and commit, never with whatever HEAD is now.
  // The remote is asked first. It returns an existing handoff of this
  // (branch, sha) even after cloud Finalize moved the branch on, so the old
  // sha is pushed again only when the remote says the branch is missing or
  // behind, i.e. it holds no handoff for this push.
  const pending = await getCloudHandoff(session.id);
  if (
    pending?.status === 'pushed' &&
    pending.hubUrl === link.hubUrl &&
    pending.remoteProjectId === link.projectId
  ) {
    const recorded = {
      branch: pending.branch,
      baseBranch: pending.baseBranch,
      headSha: pending.pushedSha,
      automation: pending.automation,
    };
    return handOff(session, link, ctx, deps, recorded, async () => {
      try {
        await pushBranch(cwd, link, pending.branch, pending.pushedSha);
      } catch (err) {
        // No handoff exists for this push (the remote said so), so a refused
        // push leaves nothing of ours running: unlock and report it.
        if (!(err instanceof CloudFinalizeError && err.code === 'push_timeout')) {
          await dropUnconfirmedHandoff(session.id);
        }
        throw err;
      }
    });
  }
  if (pending?.status === 'pushed') {
    // That push went to another Hub or project, which may already be
    // finalizing it; switching the link does not settle it.
    throw new CloudFinalizeError(
      'pending_elsewhere',
      409,
      `A handoff of ${pending.branch} to ${pending.remoteProjectName} on ${remoteHost(pending.hubUrl)} is not confirmed yet. Link the project back to it and Finalize again to settle it.`,
    );
  }

  const defaultBranch = hub.defaultBranch ?? 'main';

  let tree = await readWorkingTree(cwd);
  if (!tree.isRepo) {
    throw new CloudFinalizeError('not_git_repo', 400, `${cwd} is not a git repository.`);
  }

  const needsBranch = !tree.branch || tree.branch === defaultBranch;
  const wanted = input.branchName !== undefined ? sanitizeBranchName(input.branchName) : '';
  if (needsBranch && !wanted) {
    throw new CloudFinalizeError(
      'branch_required',
      409,
      tree.branch
        ? `You are on ${defaultBranch}, the remote default branch. Name a new branch for this work.`
        : 'HEAD is detached. Name a branch for this work.',
      { suggestedBranch: suggestBranchName(session.name, session.id) },
    );
  }

  const dirty = tree.changedFiles.length > 0;
  const message = input.commitMessage?.trim() ?? '';
  if (dirty && !message) {
    throw new CloudFinalizeError(
      'uncommitted_changes',
      409,
      'There are uncommitted changes. Commit them all or cancel.',
      {
        changedFiles: tree.changedFiles.slice(0, 200),
        suggestedCommitMessage: buildCommitMessage(session.name, ctx.messages(), tree.changedFiles),
      },
    );
  }

  if (wanted === defaultBranch) {
    throw new CloudFinalizeError(
      'invalid_branch',
      400,
      `Pick a branch other than ${defaultBranch}.`,
    );
  }
  if (wanted && wanted !== tree.branch) {
    try {
      await gitRunner(cwd, ['check-ref-format', '--branch', wanted]);
      await gitRunner(cwd, ['switch', '-c', wanted]);
    } catch (err) {
      throw new CloudFinalizeError(
        'branch_failed',
        409,
        `Could not create branch ${wanted}: ${(err as Error).message}`,
      );
    }
  }

  if (dirty) {
    // A turn that started just before the folder lock could still be writing.
    assertIdle();
    try {
      await gitRunner(cwd, ['add', '-A']);
      await gitRunner(cwd, ['commit', '-q', '-m', message]);
    } catch (err) {
      throw new CloudFinalizeError(
        'commit_failed',
        409,
        `git commit failed: ${(err as Error).message}`,
      );
    }
  }

  tree = await readWorkingTree(cwd);
  if (!tree.branch || !tree.headSha) {
    throw new CloudFinalizeError('no_commits', 409, 'There is no commit to hand off yet.');
  }
  if (tree.changedFiles.length > 0) {
    throw new CloudFinalizeError(
      'uncommitted_changes',
      409,
      'The working tree changed while finalizing. Try again.',
    );
  }
  const branch = tree.branch;
  const headSha = tree.headSha;

  // Recorded before the push: a push that lands but whose result is lost
  // must still leave the session locked and resumable.
  assertIdle();
  await savePushed({
    localSessionId: session.id,
    link,
    branch,
    baseBranch: defaultBranch,
    pushedSha: headSha,
    automation,
  });
  try {
    await pushBranch(cwd, link, branch, headSha);
  } catch (err) {
    // Only a push killed at its deadline may have landed; any other failure
    // (no key, refused by the remote) left the remote as it was, so unlock.
    if (!(err instanceof CloudFinalizeError && err.code === 'push_timeout')) {
      await dropUnconfirmedHandoff(session.id);
    }
    throw err;
  }
  return handOff(session, link, ctx, deps, {
    branch,
    baseBranch: defaultBranch,
    headSha,
    automation,
  });
}

/** Remote answers that mean "no handoff for this push, and the branch is not at its sha". */
const PUSH_NEEDED_CODES = new Set(['branch_not_found', 'head_mismatch']);

/**
 * POST the handoff and settle the local record from the answer. Success marks
 * it handed off. A refusal drops it (unlocking the session) only when
 * `provesNoHandoff` says the remote holds nothing; anything else (network
 * failure, 5xx, throttling, auth) leaves it pending and locked. With
 * `pushFirst`, a "branch missing or behind" answer runs it and asks once more.
 */
async function handOff(
  session: LocalSessionRef,
  link: ProjectRemoteLink,
  ctx: CloudFinalizeContext,
  deps: CloudFinalizeDeps,
  push: {
    branch: string;
    baseBranch: string;
    headSha: string;
    automation: CloudFinalizeAutomation;
  },
  pushFirst?: () => Promise<void>,
): Promise<CloudFinalizeResult> {
  const { branch, baseBranch, headSha, automation } = push;
  const all = ctx.messages();
  const { transcript, dropped } = buildHandoffTranscript(all);
  const cards = (await listRemoteCardsForSession(session.id))
    .filter((c) => c.hubUrl === link.hubUrl && c.remoteProjectId === link.projectId)
    .map((c) => c.cardId);
  const cardIds = [...new Set(cards)].slice(0, MAX_HANDOFF_CARD_IDS);
  const body = JSON.stringify({
    branch,
    baseBranch,
    headSha,
    automation,
    cardIds,
    title: (session.name?.trim() || `Local session ${session.id.slice(0, 8)}`).slice(
      0,
      HANDOFF_TITLE_MAX,
    ),
    sourceHost: os.hostname().slice(0, 200),
    transcript,
    summary: buildHandoffSummary(all, dropped),
  });

  const post = async () => {
    const postedBefore = await handoffWasPosted(session.id);
    // Recorded before sending: from here on a lost answer may hide a handoff.
    await markHandoffPosted(session.id);
    let res: Response;
    try {
      res = await linkedRemoteFetch(
        link,
        `/api/projects/${encodeURIComponent(link.projectId)}/handoffs`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body,
        },
        60_000,
      );
    } catch (err) {
      const h = hubError(err, link);
      throw new CloudFinalizeError(
        h.state === 'signed_out' ? 'signed_out' : 'remote_unreachable',
        h.state === 'signed_out' ? 422 : 502,
        `Pushed ${branch}, but the handoff did not go through: ${h.message}`,
      );
    }
    const payload = (await res.json().catch(() => null)) as
      | (RemoteHandoffResponse & { message?: unknown })
      | null;
    return { res, payload, postedBefore };
  };

  let { res, payload, postedBefore } = await post();
  if (pushFirst && res.status >= 400 && PUSH_NEEDED_CODES.has(str(payload?.error) ?? '')) {
    await pushFirst();
    ({ res, payload, postedBefore } = await post());
  }
  if (!res.ok) {
    const detail = str(payload?.message) ?? str(payload?.error) ?? `HTTP ${res.status}`;
    const settled = provesNoHandoff(res.status, str(payload?.error), postedBefore);
    if (settled) await dropUnconfirmedHandoff(session.id);
    throw new CloudFinalizeError(
      'handoff_rejected',
      settled ? 409 : 502,
      `Pushed ${branch}, but the remote Hub refused the handoff: ${detail}`,
      { remoteStatus: res.status },
    );
  }
  const cloudSessionId = str(payload?.sessionId);
  if (!cloudSessionId) {
    throw new CloudFinalizeError(
      'handoff_rejected',
      502,
      'The remote Hub answered without a session id.',
    );
  }
  await updateRecord(session.id, {
    status: 'handed_off',
    handoff_id: str(payload?.handoffId),
    cloud_session_id: cloudSessionId,
    session_url: str(payload?.sessionUrl),
    finalize_run_id: str(payload?.finalizeRunId),
    remote_status: str(payload?.status),
    remote_error: str(payload?.error),
    // Set with the confirmation, so a crash before the card moves are saved
    // leaves them pending instead of looking done.
    relink_pending: 1,
  });

  const relink = await relinkCards(session.id);
  deps.broadcast?.({ type: 'cloud_finalize_updated', sessionId: session.id });
  const handoff = (await getCloudHandoff(session.id))!;
  return { handoff, relink, created: payload?.created !== false };
}

/**
 * Push a commit of the folder to `branch` on the linked project's hosted repo
 * with the user's key.
 *
 * Nothing in the folder's git setup may decide where the push goes or what
 * runs during it: remote names, url/pushurl, insteadOf and pushInsteadOf
 * rules, proxies, credential helpers and hooks all live in config, so the
 * push does not run in the folder at all. It runs from a temporary empty
 * repository that borrows the folder's objects (`objects/info/alternates`),
 * with global and system config off and a minimal environment. Its only
 * destination is the URL the link names, `<hub>/git/<project>.git`.
 *
 * The key is read for this one command and reaches git through the
 * environment only, scoped to that URL. Git's error text comes back verbatim
 * (minus the key).
 */
export async function pushBranch(
  cwd: string,
  link: Pick<ProjectRemoteLink, 'hubUrl' | 'projectId'>,
  branch: string,
  sha?: string,
): Promise<void> {
  const repoUrl = hubProjectGitUrl(link.hubUrl, link.projectId);
  const commit =
    sha ?? (await gitOut(cwd, ['rev-parse', '--verify', `refs/heads/${branch}^{commit}`]));
  const objectsRel = await gitOut(cwd, ['rev-parse', '--git-path', 'objects']);
  if (!commit || !objectsRel) {
    throw new CloudFinalizeError('push_failed', 502, `Could not read ${branch} in ${cwd}.`);
  }
  const objectsDir = path.resolve(cwd, objectsRel);

  let key: string;
  try {
    key = await getRemoteHubKey(link.hubUrl.replace(/\/+$/, ''));
  } catch (err) {
    const h =
      err instanceof RemoteHubBridgeError &&
      (err.code === 'signed_out' || err.code === 'unknown_hub')
        ? 'signed_out'
        : 'unavailable';
    throw new CloudFinalizeError(
      h,
      h === 'signed_out' ? 422 : 503,
      h === 'signed_out'
        ? `Signed out of the remote Hub ${remoteHost(link.hubUrl)}. Sign in again in Settings > Remote Hubs.`
        : (err as Error).message,
    );
  }

  const scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'agenthub-push-'));
  try {
    const repo = path.join(scratch, 'repo.git');
    await gitRunner(scratch, ['init', '-q', '--bare', repo], { isolated: true });
    await fs.writeFile(path.join(repo, 'objects', 'info', 'alternates'), `${objectsDir}\n`);
    await gitRunner(repo, ['push', '--porcelain', repoUrl, `${commit}:refs/heads/${branch}`], {
      isolated: true,
      env: gitAuthEnv(key, repoUrl),
      timeoutMs: PUSH_TIMEOUT_MS,
    });
  } catch (err) {
    const text = err instanceof GitCommandError ? err.message : (err as Error)?.message || '';
    const timedOut = err instanceof GitCommandError && err.timedOut;
    throw new CloudFinalizeError(
      timedOut ? 'push_timeout' : 'push_failed',
      timedOut ? 504 : 502,
      redactKey(text, key) || 'git push failed',
    );
  } finally {
    await fs.rm(scratch, { recursive: true, force: true }).catch(() => {});
  }
}

async function relinkCards(localSessionId: string): Promise<RelinkResult> {
  const rec = await getCloudHandoff(localSessionId);
  if (!rec?.cloudSessionId) {
    return { relinked: [], skipped: [], failed: [] };
  }
  let result: RelinkResult;
  try {
    result = await relinkRemoteCardsToSession(localSessionId, rec.cloudSessionId);
  } catch (err) {
    // Not knowing which cards failed is still a failure to show; list every
    // card still recorded for the session.
    const message = (err as Error)?.message || String(err);
    let failed: RelinkResult['failed'];
    try {
      failed = (await listRemoteCardsForSession(localSessionId))
        .filter((c) => c.relinkedSessionId !== rec.cloudSessionId)
        .map((c) => ({ cardId: c.cardId, error: message }));
    } catch {
      failed = [];
    }
    // Never an empty list for a relink that failed: with no card ids to
    // name, record the failure itself so the card offers Retry.
    if (failed.length === 0) failed = [{ cardId: 'all cards', error: message }];
    result = { relinked: [], skipped: [], failed };
  }
  await updateRecord(localSessionId, {
    failed_relinks: result.failed.length ? JSON.stringify(result.failed) : null,
    relink_pending: 0,
  });
  return result;
}

/** Retry moving the session's remote cards onto the cloud session. */
export async function retryCloudRelink(
  localSessionId: string,
): Promise<{ handoff: CloudHandoffRecord; relink: RelinkResult }> {
  const rec = await getCloudHandoff(localSessionId);
  if (!rec || rec.status !== 'handed_off') {
    throw new CloudFinalizeError('not_handed_off', 404, 'This session was not handed off.');
  }
  const relink = await relinkCards(localSessionId);
  return { handoff: (await getCloudHandoff(localSessionId))!, relink };
}

// ── status ─────────────────────────────────────────────────────────────────

export interface CloudFinalizeStatus {
  handoff: CloudHandoffRecord;
  runStatus: string | null;
  /** True when nothing will change any more: Finalize ended or setup failed. */
  terminal: boolean;
  error: string | null;
  /** Why the remote could not be read this time; the stored state is still returned. */
  pollError: string | null;
}

/**
 * The stored handoff plus the cloud session's latest Finalize run (or the
 * handoff's setup state). The stored record is always returned, so the card
 * and the lock stay visible while the remote Hub is unreachable or signed out.
 */
export async function pollCloudFinalizeStatus(
  localSessionId: string,
): Promise<CloudFinalizeStatus> {
  const rec = await getCloudHandoff(localSessionId);
  if (!rec) {
    throw new CloudFinalizeError('not_handed_off', 404, 'This session was not handed off.');
  }
  const done = (
    runStatus: string | null,
    terminal: boolean,
    error: string | null,
    pollError: string | null = null,
  ) =>
    getCloudHandoff(localSessionId).then((handoff) => ({
      handoff: handoff ?? rec,
      runStatus,
      terminal,
      error,
      pollError,
    }));

  // Pushed but not confirmed: nothing to ask the cloud about yet.
  if (rec.status !== 'handed_off' || !rec.cloudSessionId) return done(null, false, null);
  // Card moves a crash interrupted are finished on the next read.
  if (rec.relinkPending) await relinkCards(localSessionId);
  if (rec.remoteStatus && TERMINAL.has(rec.remoteStatus)) {
    return done(rec.remoteStatus, true, rec.remoteError);
  }
  try {
    return await readRemoteStatus(rec, rec.cloudSessionId, done);
  } catch (err) {
    return done(rec.remoteStatus, false, rec.remoteError, (err as Error)?.message || String(err));
  }
}

async function readRemoteStatus(
  rec: CloudHandoffRecord,
  cloudSessionId: string,
  done: (
    runStatus: string | null,
    terminal: boolean,
    error: string | null,
  ) => Promise<CloudFinalizeStatus>,
): Promise<CloudFinalizeStatus> {
  const localSessionId = rec.localSessionId;
  const target = { hubUrl: rec.hubUrl, projectId: rec.remoteProjectId };
  const res = await linkedRemoteFetch(
    target,
    `/api/sessions/${encodeURIComponent(cloudSessionId)}/finalize-runs/latest?includeStale=0`,
    { headers: { Accept: 'application/json' } },
    15_000,
  );
  if (!res.ok) {
    throw new Error(`The remote Hub answered HTTP ${res.status} for the cloud session.`);
  }
  const latest = (await res.json().catch(() => null)) as {
    run?: { id?: unknown; status?: unknown } | null;
  } | null;
  const run = latest?.run ?? null;
  if (run && typeof run.status === 'string') {
    await updateRecord(localSessionId, {
      finalize_run_id: str(run.id) ?? rec.finalizeRunId,
      remote_status: run.status,
      remote_error: null,
    });
    return done(run.status, TERMINAL.has(run.status), null);
  }

  // No run yet: the cloud session is still cloning, or its setup failed.
  if (rec.handoffId) {
    const h = await linkedRemoteFetch(
      target,
      `/api/projects/${encodeURIComponent(rec.remoteProjectId)}/handoffs/${encodeURIComponent(rec.handoffId)}`,
      { headers: { Accept: 'application/json' } },
      15_000,
    ).catch(() => null);
    const body = h?.ok
      ? ((await h.json().catch(() => null)) as { status?: unknown; error?: unknown } | null)
      : null;
    const status = str(body?.status);
    if (status) {
      const error = str(body?.error);
      await updateRecord(localSessionId, { remote_status: status, remote_error: error });
      return done(status, status === 'failed', error);
    }
  }
  return done(rec.remoteStatus ?? 'provisioning', false, null);
}
