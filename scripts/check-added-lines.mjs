// Fails when lines this branch adds break a rule that only applies to new
// code (see scripts/lib/added-lines-rules.mjs). Compares the working tree with
// the merge-base of HEAD and the base branch, so it covers committed and
// uncommitted edits alike.
//
// Usage: npx tsx scripts/check-added-lines.mjs [--base <ref>]
// Run from the repo root. Exit codes: 0 clean (or NOT CHECKED on a Hub that
// predates FINALIZE_BASE_SHA), 1 violations, 2 no base. See resolveBase.
import { execFileSync } from 'child_process';
import { readFileSync, existsSync } from 'fs';
import { fileURLToPath } from 'url';
import path from 'path';
import { checkAddedLines, rulesForPath } from './lib/added-lines-rules.mjs';
// The diff is read exactly as the deferral-comment check reads it: one set of
// git flags that pins the format against user config (prefixes, colour,
// external drivers, quoting, relative paths), and one parser. The +/-/space
// line markers need no pinning: git only changes them through the
// --output-indicator-* flags, never through config.
import {
  GIT_DIFF_FORMAT_ARGS,
  parseAddedLines,
  resolveDiffBase,
} from '../server/deferral-comments.ts';

function git(args, cwd) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    maxBuffer: 1 << 30,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function tryGit(args, cwd) {
  try {
    return git(args, cwd).trim();
  } catch {
    return '';
  }
}

/**
 * The commit to diff against, by the same contract as the deferral-comment
 * check (resolveDiffBase in server/deferral-comments.ts): --base or the
 * FINALIZE_BASE_SHA the Hub exports is authoritative and fails when it does
 * not resolve or is "unresolved"; otherwise origin/main, then main. Only a
 * Finalize step whose Hub predates FINALIZE_BASE_SHA and whose checkout has no
 * base ref gets the NOT CHECKED notice. A fleet runner's checkout is a
 * detached HEAD with no branches, so neither fallback can pick HEAD itself.
 */
export function resolveBase(cwd, explicit, env = process.env) {
  return resolveDiffBase({
    explicit,
    envBase: env.FINALIZE_BASE_SHA,
    inFinalize: Boolean(env.FINALIZE_HEAD_SHA),
    mergeBase: (ref) => tryGit(['merge-base', 'HEAD', ref], cwd) || null,
    commitSha: (ref) =>
      tryGit(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], cwd) || null,
  });
}

/** Violations for the working tree in `cwd` against `baseSha`. */
export function collectViolations(cwd, baseSha) {
  // Diff paths are repo-root relative (--no-relative in GIT_DIFF_FORMAT_ARGS),
  // so untracked files and file reads use the root too, whatever cwd is.
  const root = git(['rev-parse', '--show-toplevel'], cwd).trim();
  const files = parseAddedLines(git([...GIT_DIFF_FORMAT_ARGS, baseSha, '--'], root));
  // New files nobody has staged yet are every line added.
  const untracked = git(['ls-files', '--others', '--exclude-standard', '-z'], root);
  for (const file of untracked.split('\0').filter(Boolean)) {
    if (rulesForPath(file).length === 0) continue;
    const n = readFileSync(path.join(root, file), 'utf8').split('\n').length;
    files.set(file, new Set(Array.from({ length: n }, (_, i) => i + 1)));
  }
  const out = [];
  for (const [file, added] of files) {
    if (rulesForPath(file).length === 0) continue;
    const abs = path.join(root, file);
    if (!existsSync(abs)) continue;
    out.push(...checkAddedLines(file, readFileSync(abs, 'utf8'), added));
  }
  return out;
}

/** Runs the check in `cwd`; returns the process exit code. */
export function main(argv, cwd, log = console, env = process.env) {
  const i = argv.indexOf('--base');
  const explicit = i >= 0 ? argv[i + 1] : undefined;
  if (i >= 0 && !explicit) {
    log.error('check-added-lines: --base needs a ref, e.g. --base origin/main.');
    return 2;
  }
  const base = resolveBase(cwd, explicit, env);
  if (base.kind === 'hub-predates-base') {
    log.log(`check-added-lines: ${base.notice}`);
    return 0;
  }
  if (base.kind === 'error') {
    log.error(`check-added-lines: ${base.error} Nothing was checked, so the check fails.`);
    return 2;
  }
  const violations = collectViolations(cwd, base.sha);
  if (violations.length === 0) {
    log.log(
      `check-added-lines: no violations in lines added since ${base.from} (${base.sha.slice(0, 12)}).`,
    );
    return 0;
  }
  for (const v of violations) {
    log.error(`${v.file}:${v.line}  [${v.rule}]  ${v.message}`);
  }
  log.error(
    `\ncheck-added-lines: ${violations.length} problem(s) in lines added since ${base.from}. ` +
      'Fix the lines above; only lines your change adds are checked, so leave older ones alone.',
  );
  return 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(main(process.argv.slice(2), process.cwd()));
}
