/**
 * What an agent's change of the goals needs to merge. On a supervised project that is a
 * person: they saved the file in the project settings, or they press Merge. On a
 * self-running one, and on any other project, it merges like every change.
 *
 * `db` is the database of the organization the merge belongs to. Take it when the merge is
 * asked for: these questions come up after git and GitHub answered, and another
 * organization can be active by then.
 */
import type Database from 'better-sqlite3';
import { worktreeGitRunner } from './finalize/base-drift.js';
import type { GhRunner } from './github-auto-merge.js';
import { personSavedGoals } from './project-goals-store.js';
import type { Project, Stmts } from './types.js';
import { PROJECT_GOALS_FILE } from '../shared/utils/projectGoals.js';

/** Whether a change of the goals waits for a person unless one saved it. */
export function personMergesGoals(project: Pick<Project, 'autonomy'>): boolean {
  return project.autonomy?.enabled === true && project.autonomy.level === 'supervised';
}

const HELD = 'it changes the project goals, and on a supervised project a person merges that';
const UNKNOWN = 'Agent Hub could not tell whether it changes the project goals';

type MergeStmts = Pick<Stmts, 'listFinalizeRunsByPushedHeadSha'>;

/** Whether a person saved this file in a session that published the commit. */
function savedByPerson(
  db: Database.Database,
  stmts: MergeStmts,
  projectId: string,
  headSha: string,
  blob: string | null | undefined,
): boolean {
  const runs = stmts.listFinalizeRunsByPushedHeadSha.all(projectId, headSha) as Array<{
    session_id: string;
  }>;
  return (
    !!blob &&
    personSavedGoals(
      db,
      projectId,
      blob,
      runs.map((run) => run.session_id),
    )
  );
}

/**
 * Why no automation may merge these commits, or null: on a supervised project the head
 * changes the goals to something no person saved in the sessions that published it. What
 * cannot be read is refused too.
 */
export async function goalsRefuseAutomatedMerge(
  db: Database.Database,
  stmts: MergeStmts,
  project: Pick<Project, 'id' | 'autonomy'>,
  land: { repoPath: string; baseSha: string; headSha: string },
): Promise<string | null> {
  if (!personMergesGoals(project)) return null;
  const { headSha } = land;
  try {
    const git = worktreeGitRunner(land.repoPath);
    const goalsAt = (sha: string) => git(['ls-tree', sha, '--', PROJECT_GOALS_FILE]);
    // What the base changed since is no change of this branch.
    const from = (await git(['merge-base', land.baseSha, headSha])).trim();
    const next = await goalsAt(headSha);
    if (next === (await goalsAt(from))) return null;
    const blob = /^100\d+ blob ([0-9a-f]+)\t/.exec(next)?.[1];
    return savedByPerson(db, stmts, project.id, headSha, blob) ? null : HELD;
  } catch (err) {
    console.warn(`[goals] cannot read ${headSha.slice(0, 12)} of ${project.id}:`, err);
    return UNKNOWN;
  }
}

/** GitHub lists at most this many files of a comparison, without saying that it left some out. */
const GITHUB_COMPARED_FILES = 300;

interface ComparedFile {
  filename: string;
  sha: string | null;
  status: string;
  previous_filename?: string;
}

/**
 * The same question about a pull request on GitHub that no person is merging, for the
 * projects of its repository. The answer is about `headSha` only, so the merge has to be
 * pinned to it. Null: there is nothing to ask, or nothing to pin.
 */
export async function goalsGithubMerge(
  db: Database.Database,
  stmts: MergeStmts,
  projects: readonly Project[],
  pull: { repo: string; number: string },
  get: <T>(endpoint: string) => Promise<T>,
): Promise<{ refusal: string | null; headSha: string | null } | null> {
  const supervised = projects.filter(personMergesGoals);
  if (supervised.length === 0) return null;
  try {
    const { head, base } = await get<{ head: { sha: string }; base: { ref: string } }>(
      `/repos/${pull.repo}/pulls/${pull.number}`,
    );
    const headSha = head.sha;
    if (!headSha || !base.ref) throw new Error('the pull request names no commits');
    // The head by commit, so a push in between cannot make it a list of something else. The
    // base by name: `base.sha` can be older than the branch the merge goes into.
    const { files } = await get<{ files?: ComparedFile[] }>(
      `/repos/${pull.repo}/compare/${encodeURIComponent(base.ref)}...${headSha}`,
    );
    if (!files) throw new Error('GitHub listed no files');
    const changed = files.find(
      (f) => f.filename === PROJECT_GOALS_FILE || f.previous_filename === PROJECT_GOALS_FILE,
    );
    if (!changed) {
      return { refusal: files.length >= GITHUB_COMPARED_FILES ? UNKNOWN : null, headSha };
    }
    const kept = changed.filename === PROJECT_GOALS_FILE && changed.status !== 'removed';
    const saved =
      kept && supervised.every((p) => savedByPerson(db, stmts, p.id, headSha, changed.sha));
    return { refusal: saved ? null : HELD, headSha };
  } catch (err) {
    console.warn(`[goals] cannot read ${pull.repo}#${pull.number}:`, err);
    return { refusal: UNKNOWN, headSha: null };
  }
}

/** {@link goalsGithubMerge} for Finalize, which waited for the checks of `headSha`. */
export async function goalsRefuseGithubHead(
  db: Database.Database,
  stmts: MergeStmts,
  project: Project,
  prUrl: string,
  headSha: string,
  runGh: GhRunner,
): Promise<string | null> {
  const pr = /^https:\/\/([^/]+)\/([^/]+\/[^/]+)\/pull\/(\d+)/.exec(prUrl);
  if (!pr) return UNKNOWN;
  const [, host, repo, number] = pr as unknown as [string, string, string, string];
  const asked = await goalsGithubMerge(
    db,
    stmts,
    [project],
    { repo, number },
    async <T>(endpoint: string) =>
      JSON.parse(
        (await runGh(['api', '--hostname', host, endpoint.replace(/^\//, '')])).stdout,
      ) as T,
  );
  if (!asked) return null;
  return asked.refusal ?? (asked.headSha === headSha ? null : UNKNOWN);
}
