import { execFile } from 'child_process';
import { promisify } from 'util';
import { isSafeBranchName } from './git-host/repo-read.js';
import { parsePrBaseBranchInput } from './kanban-pr-base.js';
import { z } from './openapi/registry.js';

const execFileAsync = promisify(execFile);

export const CreateProjectBranchRequestSchema = z
  .object({
    name: z.string().trim().min(1).openapi({ example: 'feature/statements' }),
  })
  .openapi({ description: 'Body for POST /api/projects/{projectId}/branches.' });

export class CreateBranchError extends Error {
  constructor(
    readonly status: 400 | 409,
    message: string,
  ) {
    super(message);
  }
}

/** Branch name to sha for every head the remote advertises. */
export function parseRemoteHeads(lsRemoteOutput: string): Map<string, string> {
  const heads = new Map<string, string>();
  for (const line of lsRemoteOutput.split('\n')) {
    const match = line.match(/^([0-9a-f]{40,})\trefs\/heads\/(.+)$/);
    if (match) heads.set(match[2]!.trim(), match[1]!);
  }
  return heads;
}

/** The default branch the remote itself advertises (`ls-remote --symref`). */
export function parseRemoteDefaultBranch(lsRemoteOutput: string): string | null {
  return lsRemoteOutput.match(/^ref: refs\/heads\/(.+)\tHEAD$/m)?.[1] ?? null;
}

/** The checkout's `origin/HEAD`, else `main` or `master` when the remote has it. */
export async function resolveListedDefaultBranch(
  cwd: string,
  names: readonly string[],
): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync('git', ['symbolic-ref', 'refs/remotes/origin/HEAD'], {
      cwd,
      timeout: 5000,
    });
    return stdout.trim().replace('refs/remotes/origin/', '') || null;
  } catch {
    return ['main', 'master'].find((candidate) => names.includes(candidate)) ?? null;
  }
}

/**
 * Create `name` on the remote at the tip of the remote's default branch (not
 * the checkout's `origin/HEAD`, which goes stale when the default changes), without
 * touching the checkout's working tree or branches. Never moves a branch that
 * already exists.
 */
export async function createRemoteBranch(args: {
  cwd: string;
  /** `origin`, or a URL carrying the caller's credentials. */
  remote: string;
  name: string;
}): Promise<{ name: string; from: string }> {
  const { cwd, remote, name } = args;
  // The epic's target field accepts a narrower charset than git does.
  if (!isSafeBranchName(name) || !parsePrBaseBranchInput(name).ok) {
    throw new CreateBranchError(
      400,
      'Branch names can only contain letters, digits, dots, dashes, underscores and slashes.',
    );
  }
  const git = async (gitArgs: string[], timeout: number) =>
    (
      await execFileAsync('git', gitArgs, {
        cwd,
        timeout,
        maxBuffer: 5 * 1024 * 1024,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
      })
    ).stdout;

  try {
    await git(['check-ref-format', `refs/heads/${name}`], 5000);
  } catch {
    throw new CreateBranchError(400, `"${name}" is not a valid branch name.`);
  }

  const advertised = await git(['ls-remote', '--symref', remote, 'HEAD', 'refs/heads/*'], 15_000);
  const heads = parseRemoteHeads(advertised);
  if (heads.has(name)) throw new CreateBranchError(409, `Branch "${name}" already exists.`);
  // Git cannot store both `a` and `a/b`.
  const clash = [...heads.keys()].find(
    (head) => head.startsWith(`${name}/`) || name.startsWith(`${head}/`),
  );
  if (clash) {
    throw new CreateBranchError(409, `"${name}" conflicts with the existing branch "${clash}".`);
  }
  const from = parseRemoteDefaultBranch(advertised);
  const sha = from ? heads.get(from) : undefined;
  if (!from || !sha) {
    throw new CreateBranchError(409, 'Could not find the default branch on the remote.');
  }

  try {
    await git(['cat-file', '-e', `${sha}^{commit}`], 5000);
  } catch {
    await git(
      ['fetch', '--no-tags', '--no-write-fetch-head', remote, `refs/heads/${from}`],
      60_000,
    );
  }
  try {
    // The empty lease makes the push create-only. `--no-verify` skips the
    // checkout's pre-push hook: no new commits are pushed.
    await git(
      [
        'push',
        '--no-verify',
        `--force-with-lease=refs/heads/${name}:`,
        remote,
        `${sha}:refs/heads/${name}`,
      ],
      60_000,
    );
  } catch (err: unknown) {
    if (/stale info|already exists/.test(String((err as { stderr?: unknown }).stderr ?? ''))) {
      throw new CreateBranchError(409, `Branch "${name}" already exists.`);
    }
    throw err;
  }
  return { name, from };
}
