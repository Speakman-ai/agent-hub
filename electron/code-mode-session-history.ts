/**
 * The Session view's data, read from the session's Hub with the stored key:
 * the committed changes against the target branch (`/changes?scope=committed`),
 * the commits since the merge-base (`/changes/commits`), and one commit's files
 * (`/changes/commits/:sha`). For a desktop-run session the Hub asks the
 * computer that runs it, and answers 503 with a reason when it cannot.
 */
import type {
  ChangeFile,
  ChangeStatus,
  ChangesSummary,
  CommitFiles,
  SessionCommit,
} from '../shared/utils/sessionChangesModel.js';
import type { EditorBridgeTarget } from './code-mode-editor-bridge.js';
import type { SessionHistory } from './code-mode-editor-protocol.js';

export type SessionHistoryResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: 'unavailable' | 'no-commit'; status: number; message: string };

const STATUSES: readonly ChangeStatus[] = [
  'added',
  'modified',
  'deleted',
  'renamed',
  'copied',
  'type-changed',
];
const SHA_RE = /^[0-9a-f]{40}$/;
export const OUTDATED_MESSAGE =
  'The Agent Hub app serving this session is too old to list committed changes. Update it (on the computer this session runs on, for a desktop-run session) and refresh.';
const MAX_TEXT = 4096;

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object';
const str = (v: unknown): string | null =>
  typeof v === 'string' && v.length <= MAX_TEXT ? v : null;
const sha = (v: unknown): string | null => (typeof v === 'string' && SHA_RE.test(v) ? v : null);
const count = (v: unknown): number =>
  typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0;

function parseFiles(raw: unknown): ChangeFile[] | null {
  if (!Array.isArray(raw)) return null;
  const files: ChangeFile[] = [];
  for (const f of raw) {
    if (!isObject(f)) return null;
    const path = str(f.path);
    if (!path || !STATUSES.includes(f.status as ChangeStatus)) return null;
    const oldPath = str(f.oldPath);
    files.push({
      path,
      ...(oldPath ? { oldPath } : {}),
      status: f.status as ChangeStatus,
      additions: count(f.additions),
      deletions: count(f.deletions),
      ...(f.binary === true ? { binary: true } : {}),
      ...(f.untracked === true ? { untracked: true } : {}),
    });
  }
  return files;
}

export function parseChangesSummary(raw: unknown): ChangesSummary | null {
  if (!isObject(raw)) return null;
  if (raw.diffBase !== 'branch' && raw.diffBase !== 'working-tree') return null;
  const files = parseFiles(raw.files);
  if (!files) return null;
  return {
    diffBase: raw.diffBase,
    notGitRepo: raw.notGitRepo === true,
    baseBranch: str(raw.baseBranch),
    baseSha: sha(raw.baseSha),
    headSha: sha(raw.headSha),
    branch: str(raw.branch),
    files,
    truncated: raw.truncated === true,
    scope: raw.scope === 'committed' ? 'committed' : 'all',
  };
}

export function parseCommits(
  raw: unknown,
): { commits: SessionCommit[]; truncated: boolean } | null {
  if (!isObject(raw) || !Array.isArray(raw.commits)) return null;
  const commits: SessionCommit[] = [];
  for (const c of raw.commits) {
    if (!isObject(c)) return null;
    const full = sha(c.sha);
    if (!full) return null;
    commits.push({
      sha: full,
      shortSha: str(c.shortSha) ?? full.slice(0, 7),
      subject: str(c.subject) ?? '',
      author: str(c.author) ?? '',
      date: str(c.date) ?? '',
    });
  }
  return { commits, truncated: raw.truncated === true };
}

export function parseCommitFiles(raw: unknown): CommitFiles | null {
  if (!isObject(raw)) return null;
  const commit = sha(raw.sha);
  const files = parseFiles(raw.files);
  if (!commit || !files) return null;
  return { sha: commit, parentSha: sha(raw.parentSha), files, truncated: raw.truncated === true };
}

export function createHubSessionHistoryLoader(deps: {
  getKey(hubUrl: string): string;
  fetch?: typeof fetch;
  timeoutMs?: number;
}) {
  const fetchImpl = deps.fetch ?? fetch;
  const timeoutMs = deps.timeoutMs ?? 30_000;

  type Got = { ok: true; status: number; body: unknown } | { ok: false; message: string };

  async function get(target: EditorBridgeTarget, suffix: string): Promise<Got> {
    const url = `${target.hubUrl.replace(/\/+$/, '')}/api/sessions/${encodeURIComponent(
      target.sessionId,
    )}${suffix}`;
    try {
      const res = await fetchImpl(url, {
        headers: { Accept: 'application/json', 'X-API-Key': deps.getKey(target.hubUrl) },
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
      });
      const body: unknown = await res.json().catch(() => null);
      return { ok: true, status: res.status, body };
    } catch (err) {
      return {
        ok: false,
        message: `Could not reach the Hub: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  /** The Hub's own reason when it gave one (a desktop-run session's offline computer). */
  function refusal<T>(got: Extract<Got, { ok: true }>, what: string): SessionHistoryResult<T> {
    const body = isObject(got.body) ? got.body : {};
    const reason = str(body.message) ?? str(body.error);
    return {
      ok: false,
      error: 'unavailable',
      status: got.status === 503 ? 503 : 502,
      message: reason ?? `The Hub could not list ${what} (HTTP ${got.status}).`,
    };
  }

  const unreachable = <T>(message: string): SessionHistoryResult<T> => ({
    ok: false,
    error: 'unavailable',
    status: 502,
    message,
  });

  async function history(
    target: EditorBridgeTarget,
  ): Promise<SessionHistoryResult<SessionHistory>> {
    const changesGot = await get(target, '/changes?scope=committed');
    if (!changesGot.ok) return unreachable(changesGot.message);
    if (changesGot.status !== 200) return refusal(changesGot, "the session's changes");
    const changes = parseChangesSummary(changesGot.body);
    if (!changes) return unreachable('The Hub sent changes this app cannot read.');
    if (changes.notGitRepo) return { ok: true, value: { kind: 'not-git' } };
    if (changes.diffBase === 'working-tree') return { ok: true, value: { kind: 'in-place' } };

    // An app too old for `scope=committed` sends uncommitted work too, which
    // cannot be told apart from committed changes; say so rather than show it.
    if (changes.scope !== 'committed') {
      return {
        ok: false,
        error: 'unavailable',
        status: 502,
        message: OUTDATED_MESSAGE,
      };
    }
    const commitsGot = await get(target, '/changes/commits');
    if (!commitsGot.ok) return unreachable(commitsGot.message);
    // The Hub answers 404 for a session with no worktree to read.
    if (commitsGot.status === 404 && !changes.headSha) {
      return { ok: true, value: { kind: 'no-worktree' } };
    }
    if (commitsGot.status !== 200) return refusal(commitsGot, "the session's commits");
    const listed = parseCommits(commitsGot.body);
    if (!listed) return unreachable('The Hub sent commits this app cannot read.');
    return {
      ok: true,
      value: {
        kind: 'branch',
        changes,
        commits: listed.commits,
        commitsTruncated: listed.truncated,
      },
    };
  }

  async function commitFiles(
    target: EditorBridgeTarget,
    commit: string,
  ): Promise<SessionHistoryResult<CommitFiles>> {
    const got = await get(target, `/changes/commits/${commit}`);
    if (!got.ok) return unreachable(got.message);
    if (got.status === 404) {
      return {
        ok: false,
        error: 'no-commit',
        status: 404,
        message: 'That commit is no longer part of this session. Refresh the Session view.',
      };
    }
    if (got.status !== 200) return refusal(got, "the commit's files");
    const files = parseCommitFiles(got.body);
    if (!files) return unreachable('The Hub sent commit files this app cannot read.');
    return { ok: true, value: files };
  }

  return { history, commitFiles };
}
