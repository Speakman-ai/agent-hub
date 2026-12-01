/**
 * Which formal models a change needs to re-check.
 *
 * A model runs when the diff touches its own directory (`formal/<model>/`),
 * any file its covers.json lists, or the shared tooling every model depends
 * on: the runner and parser (`server/formal/**`, `scripts/formal/**`) and the
 * formal npm scripts in package.json. Anything else skips it.
 *
 * Pure: callers pass the changed-file list in. A null list means the diff base
 * could not be resolved, and then every model runs; skipping on an unknown diff
 * would let a broken invariant through.
 */

export const SHARED_TOOLING_PATTERNS: readonly string[] = ['server/formal/**', 'scripts/formal/**'];

/** package.json scripts whose change re-runs every model. */
export const FORMAL_NPM_SCRIPTS: readonly string[] = [
  'formal:fetch',
  'verify:formal',
  'verify:formal:ci',
];

/** Env var that forces every model to run regardless of the diff. */
export const FORCE_ENV = 'FORMAL_VERIFY_ALL';

export interface ModelSelectionInput {
  name: string;
  covers?: { files: string[] };
}

export interface ModelDecision {
  model: string;
  run: boolean;
  /** Why it runs, or why it was skipped. */
  reason: string;
}

export interface SelectionArgs {
  models: readonly ModelSelectionInput[];
  /** Repo-relative paths changed since the base, or null when the base is unknown. */
  changedFiles: readonly string[] | null;
  force?: boolean;
  /** True when one of FORMAL_NPM_SCRIPTS differs between base and head. */
  formalScriptsChanged?: boolean;
  /** Shown as the reason when changedFiles is null. */
  unresolvedReason?: string;
}

function normalizePath(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\.\//, '');
}

/** `**` crosses directories, `*` and `?` stay within one segment. */
export function globToRegExp(glob: string): RegExp {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') {
        i++;
        if (glob[i + 1] === '/') {
          i++;
          re += '(?:.*/)?';
        } else {
          re += '.*';
        }
      } else {
        re += '[^/]*';
      }
    } else if (c === '?') {
      re += '[^/]';
    } else {
      re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
  }
  return new RegExp(`^${re}$`);
}

/** Match a covers.json entry: an exact path, a directory (trailing `/`), or a glob. */
export function matchesPattern(pattern: string, file: string): boolean {
  const p = normalizePath(pattern);
  const f = normalizePath(file);
  if (/[*?]/.test(p)) return globToRegExp(p).test(f);
  if (p.endsWith('/')) return f.startsWith(p);
  return f === p;
}

/**
 * Whether any formal npm script differs between two package.json texts. A
 * missing or unparseable side counts as changed, since the scripts can't be
 * compared.
 */
export function formalScriptsDiffer(basePkg: string | null, headPkg: string | null): boolean {
  const scripts = (raw: string | null): Record<string, unknown> | null => {
    if (raw === null) return null;
    try {
      const s = (JSON.parse(raw) as { scripts?: unknown }).scripts;
      return s && typeof s === 'object' ? (s as Record<string, unknown>) : {};
    } catch {
      return null;
    }
  };
  const a = scripts(basePkg);
  const b = scripts(headPkg);
  if (!a || !b) return true;
  return FORMAL_NPM_SCRIPTS.some((k) => a[k] !== b[k]);
}

export function isForced(env: NodeJS.ProcessEnv, argv: readonly string[]): boolean {
  if (argv.includes('--all')) return true;
  return /^(1|true|yes|on)$/i.test(env[FORCE_ENV]?.trim() ?? '');
}

export function selectFormalModels(args: SelectionArgs): ModelDecision[] {
  const runAll = (reason: string) => args.models.map((m) => ({ model: m.name, run: true, reason }));
  if (args.force) return runAll(`forced (${FORCE_ENV} or --all)`);
  if (args.changedFiles === null) {
    return runAll(args.unresolvedReason ?? 'diff base unresolved, so every model runs');
  }
  const changed = args.changedFiles.map(normalizePath);
  const tooling = changed.find((f) => SHARED_TOOLING_PATTERNS.some((p) => matchesPattern(p, f)));
  if (tooling) return runAll(`shared formal tooling changed (${tooling})`);
  if (args.formalScriptsChanged) return runAll('formal npm scripts in package.json changed');

  return args.models.map((m) => {
    const own = changed.find((f) => f.startsWith(`formal/${m.name}/`));
    if (own) return { model: m.name, run: true, reason: `model changed (${own})` };
    const covered = changed.find((f) => (m.covers?.files ?? []).some((p) => matchesPattern(p, f)));
    if (covered) return { model: m.name, run: true, reason: `covered file changed (${covered})` };
    return { model: m.name, run: false, reason: 'no model, covered, or tooling file changed' };
  });
}

/** Covered files among `changedSinceVerified` (the diff from lastVerifiedCommit to HEAD). */
export function coveredFilesChanged(
  covers: { files: string[] } | undefined,
  changedSinceVerified: readonly string[],
): string[] {
  const patterns = covers?.files ?? [];
  return changedSinceVerified
    .map(normalizePath)
    .filter((f) => patterns.some((p) => matchesPattern(p, f)));
}

/** NUL-separated `git diff --name-only -z` output to paths. */
export function parseNameOnlyZ(out: string): string[] {
  return out.split('\0').filter((s) => s.length > 0);
}

/**
 * Every path in `git diff --name-status -z` output. Rename and copy records
 * (`R100`, `C75`) carry a source and a destination; both count, so moving a
 * covered file out of its covers.json patterns still re-checks the model.
 */
export function parseNameStatusZ(out: string): string[] {
  const fields = out.split('\0');
  const paths: string[] = [];
  for (let i = 0; i < fields.length; i++) {
    const status = fields[i];
    if (!status) continue;
    const count = /^[RC]/.test(status) ? 2 : 1;
    for (let k = 1; k <= count && i + k < fields.length; k++) {
      if (fields[i + k]) paths.push(fields[i + k]);
    }
    i += count;
  }
  return paths;
}

export interface DriftBaseInput {
  lastVerifiedCommit: string;
  /** Full sha of lastVerifiedCommit when it is readable and an ancestor of HEAD. */
  ancestorSha: string | null;
  /** Full sha of lastVerifiedCommit when the object is readable at all. */
  readableSha: string | null;
  /** Latest commit in HEAD's history that changed the model's covers.json. */
  coversCommit: string | null;
}

export interface DriftBase {
  /** Commit to diff covered files against, or null when drift can't be checked. */
  sha: string | null;
  /** Printed once when the base is not lastVerifiedCommit itself. */
  note?: string;
}

/**
 * Pick the commit the drift warning diffs against. lastVerifiedCommit is used
 * when it is in HEAD's history. A squash merge drops branch commits, so a sha
 * recorded on a session branch is never in main's history; the commit that last
 * changed covers.json then stands in, since bumping lastVerifiedCommit edits
 * that file and the squash commit carries the bump.
 */
export function resolveDriftBase(input: DriftBaseInput): DriftBase {
  const lv = input.lastVerifiedCommit.slice(0, 12);
  if (input.ancestorSha) return { sha: input.ancestorSha };
  if (input.coversCommit) {
    return {
      sha: input.coversCommit,
      note:
        `lastVerifiedCommit ${lv} is not in this branch's history (squash merge?); ` +
        `comparing from ${input.coversCommit.slice(0, 12)}, the last commit that changed covers.json`,
    };
  }
  if (input.readableSha) {
    return {
      sha: input.readableSha,
      note: `lastVerifiedCommit ${lv} is not an ancestor of HEAD; comparing from it anyway`,
    };
  }
  return { sha: null, note: `could not read ${lv}, drift since then not checked` };
}
