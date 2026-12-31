/**
 * The merged changes of a project that could have caused a defect: which card,
 * who built it, and which files it changed.
 *
 * Merges come from `pull_requests` (repositories on this Hub) and
 * `github_pr_merges` (GitHub and local merges the Hub saw). A card's column says
 * nothing about a merge, so a card without either is not a suspect.
 */
import {
  findBranchReverts,
  resolveDefaultBranchHistory,
  type BranchRevert,
  type DefaultBranchHistory,
} from '../agent-quality-stats.js';
import type { DbHandle } from '../db.js';
import { execGit } from '../git-exec.js';
import { parsePrNumberFromSubject } from '../deploy/release-range.js';
import type { Project } from '../types.js';

const DAY_MS = 24 * 60 * 60 * 1000;
/** A Finalize run can start this long before its change merges. */
const LONGEST_RUN_MS = 60 * DAY_MS;
/** Commits that are not on the default branch are read one by one, up to this many. */
const MAX_SINGLE_READS = 200;
const FIELD = '\x1f';
const RECORD = '\x1e';

export interface MergedChange {
  cardId: string;
  prUrl: string;
  prNumber: number | null;
  mergedSha: string | null;
  mergedAt: number;
  /** The branch that was merged, when known. */
  branch: string | null;
  runId: string | null;
  sessionId: string | null;
  agentId: string | null;
}

export type ChangeWithFiles = MergedChange & {
  /** Null when git could not say. */
  files: string[] | null;
};

interface MergeRow {
  pr_url: string;
  number: number | null;
  branch: string | null;
  merged_sha: string | null;
  merged_at: number;
}
interface RunRow {
  id: string;
  card_id: string;
  session_id: string | null;
  branch: string;
  pr_url: string | null;
  started_at: number;
}

const MERGES_SQL = `
  SELECT '/projects/' || project_id || '/pulls/' || number AS pr_url, number,
         head_branch AS branch, merged_sha, merged_at
    FROM pull_requests
   WHERE project_id = @projectId AND status = 'merged' AND merged_at BETWEEN @from AND @to
  UNION ALL
  SELECT pr_url, pr_number, head_ref, NULL, merged_at
    FROM github_pr_merges
   WHERE project_id = @projectId AND merged_at BETWEEN @from AND @to
   ORDER BY merged_at DESC`;

/** The agent of a session worktree branch, `agent-hub/<agent>/session-<id>`. */
export const branchAgent = (branch: string | null | undefined): string | null =>
  /^agent-hub\/([^/]+)\/session-/.exec(branch ?? '')?.[1] ?? null;

/** Cards merged in that time, both ends included, newest first. A card can be there twice. */
export function mergedChanges(
  { db }: Pick<DbHandle, 'db'>,
  projectId: string,
  from: number,
  to: number,
): MergedChange[] {
  const merges = db.prepare(MERGES_SQL).all({ projectId, from, to }) as MergeRow[];
  if (merges.length === 0) return [];
  const cards = db
    .prepare(
      `SELECT c.id, c.pr_url, c.session_id FROM kanban_cards c
         JOIN kanban_boards b ON b.id = c.board_id WHERE b.project_id = ?`,
    )
    .all(projectId) as Array<{ id: string; pr_url: string | null; session_id: string | null }>;
  const cardById = new Map(cards.map((c) => [c.id, c]));
  const cardByUrl = new Map(cards.flatMap((c) => (c.pr_url ? [[c.pr_url, c] as const] : [])));
  const runs = db
    .prepare(
      `SELECT id, card_id, session_id, branch, pr_url, started_at FROM finalize_runs
        WHERE project_id = ? AND started_at >= ? ORDER BY started_at DESC, rowid DESC`,
    )
    .all(projectId, from - LONGEST_RUN_MS) as RunRow[];
  // Newest first, as read.
  const runsByUrl = new Map<string, RunRow[]>();
  const unpushedByBranch = new Map<string, RunRow[]>();
  for (const run of runs) {
    const [map, key] = run.pr_url ? [runsByUrl, run.pr_url] : [unpushedByBranch, run.branch];
    const list = map.get(key);
    if (list) list.push(run);
    else map.set(key, [run]);
  }
  const agentOf = db.prepare('SELECT agent_id FROM sessions WHERE id = ?').pluck();

  return merges.flatMap((merge) => {
    const before = (run: RunRow) => run.started_at <= merge.merged_at;
    const run =
      runsByUrl.get(merge.pr_url)?.find(before) ??
      (merge.branch === null ? undefined : unpushedByBranch.get(merge.branch)?.find(before));
    const card = cardByUrl.get(merge.pr_url) ?? (run && cardById.get(run.card_id));
    if (!card) return [];
    const sessionId = run?.session_id ?? card.session_id;
    return [
      {
        cardId: card.id,
        prUrl: merge.pr_url,
        prNumber: merge.number,
        mergedSha: merge.merged_sha,
        mergedAt: merge.merged_at,
        branch: merge.branch,
        runId: run?.id ?? null,
        sessionId,
        agentId:
          (sessionId ? (agentOf.get(sessionId) as string | undefined) : undefined) ??
          branchAgent(merge.branch),
      },
    ];
  });
}

async function git(repoPath: string, args: string[]): Promise<string> {
  const { stdout } = await execGit(['-C', repoPath, '-c', 'core.quotePath=false', ...args], {
    timeout: 60_000,
    maxBuffer: 64 * 1024 * 1024,
  });
  return stdout;
}

const lines = (text: string): string[] => text.split('\n').filter(Boolean);

/** Adds the files each change touched. Without a readable repository they are all null. */
export async function withChangedFiles(
  { db }: DbHandle,
  project: Project,
  changes: readonly MergedChange[],
): Promise<ChangeWithFiles[]> {
  if (changes.length === 0) return [];
  const history = await resolveDefaultBranchHistory(project).catch(() => null);
  const unknown = changes.map((change) => ({ ...change, files: null }));
  if (!history) return unknown;
  const { repoPath, ref } = history;
  const bySha = new Map<string, string[]>();
  const byNumber = new Map<number, string[]>();
  // One walk for all of them. A day more, because a commit is older than its merge record.
  const since = Math.floor((Math.min(...changes.map((c) => c.mergedAt)) - DAY_MS) / 1000);
  const log = await git(repoPath, [
    ...['log', '--first-parent', '-m', '--name-only', `--since=@${since}`],
    ...[`--format=${RECORD}%H${FIELD}%s`, ref, '--'],
  ]).catch(() => '');
  for (const entry of log.split(RECORD)) {
    const [head = '', ...files] = lines(entry);
    const [sha, subject = ''] = head.split(FIELD);
    if (!sha) continue;
    bySha.set(sha, files);
    const number = parsePrNumberFromSubject(subject);
    if (number !== null) byNumber.set(number, files);
  }

  const range = db.prepare('SELECT validated_base_sha, head_sha FROM finalize_runs WHERE id = ?');
  let single = 0;
  const readSingle = async (args: string[]): Promise<string[] | null> => {
    if (++single > MAX_SINGLE_READS) return null;
    return git(repoPath, ['diff', '--name-only', ...args, '--']).then(lines, () => null);
  };
  const result: ChangeWithFiles[] = [];
  for (const change of changes) {
    const { mergedSha, prNumber, runId } = change;
    let files = mergedSha ? bySha.get(mergedSha) : undefined;
    // Merged into another branch than the default one.
    if (!files && mergedSha) {
      files = (await readSingle([`${mergedSha}^1`, mergedSha])) ?? undefined;
    }
    if (!files && !mergedSha && prNumber !== null) files = byNumber.get(prNumber);
    if (!files && runId) {
      const run = range.get(runId) as
        | { validated_base_sha: string | null; head_sha: string }
        | undefined;
      if (run?.validated_base_sha) {
        files = (await readSingle([`${run.validated_base_sha}...${run.head_sha}`])) ?? undefined;
      }
    }
    result.push({ ...change, files: files ?? null });
  }
  return result;
}

/** The pull request behind a commit of the default branch, as far as the commit says. */
export interface RevertedCommit {
  sha: string;
  prNumber: number | null;
}

export interface FoundRevert extends BranchRevert {
  /** The undone commit, and the one that brought it into the branch when that is another. */
  targets: RevertedCommit[];
  /** The pull request that brought the revert in. */
  revertPrNumber: number | null;
}

const prNumberOf = async (repoPath: string, sha: string): Promise<number | null> =>
  parsePrNumberFromSubject((await git(repoPath, ['show', '-s', '--format=%s', sha])).trim());

/** The commit of the first-parent line that brought `sha` in, or null when it is on the line. */
async function broughtInBy(history: DefaultBranchHistory, sha: string): Promise<string | null> {
  const { repoPath, ref } = history;
  const line = new Set(lines(await git(repoPath, ['rev-list', '--first-parent', ref, '--'])));
  if (line.has(sha)) return null;
  const path = lines(await git(repoPath, ['rev-list', '--ancestry-path', `${sha}..${ref}`, '--']));
  return path.filter((d) => line.has(d)).at(-1) ?? null;
}

/** The reverts the commit `mergedSha` brought in, or all since a time. */
export async function findReverts(
  history: DefaultBranchHistory,
  scope: { mergedSha: string } | { sinceMs: number },
): Promise<FoundRevert[]> {
  const { repoPath } = history;
  const reverts = await ('mergedSha' in scope
    ? findBranchReverts(repoPath, scope.mergedSha, { after: `${scope.mergedSha}^1` })
    : findBranchReverts(repoPath, history.ref, { sinceSeconds: Math.floor(scope.sinceMs / 1000) }));
  return Promise.all(
    reverts.map(async (revert) => {
      const outer = await broughtInBy(history, revert.targetSha);
      const shas = [revert.targetSha, ...(outer ? [outer] : [])];
      return {
        ...revert,
        targets: await Promise.all(
          shas.map(async (sha) => ({ sha, prNumber: await prNumberOf(repoPath, sha) })),
        ),
        revertPrNumber: await prNumberOf(repoPath, revert.integrationSha),
      };
    }),
  );
}

/** Whether the change is the one a commit came from. */
export function isChangeOfCommit(change: MergedChange, commit: RevertedCommit): boolean {
  if (change.mergedSha) return change.mergedSha === commit.sha;
  return commit.prNumber !== null && change.prNumber === commit.prNumber;
}
