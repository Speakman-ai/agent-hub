#!/usr/bin/env tsx
/**
 * Fail when a change adds a deferral comment (see server/deferral-comments.ts).
 *
 * Compares the working tree with the merge base of HEAD and the base, so only
 * lines this change adds are checked. Existing comments are not. Finalize
 * passes the base as FINALIZE_BASE_SHA; otherwise origin/main, then main.
 *
 * Exit codes:
 *   0  no deferral comments on added lines (or a Hub that predates base
 *      injection, reported as NOT CHECKED; see resolveDiffBase)
 *   1  deferral comments found
 *   2  invocation error, no base to diff against, or git could not diff
 *   3  backtest only: history ended before the requested number of PRs
 *
 * Usage:
 *   npm run check:deferral-comments
 *   npx tsx scripts/check-deferral-comments.ts --base origin/main
 *   npx tsx scripts/check-deferral-comments.ts --backtest 300
 *     Runs the detector over lines added by the last N merged PRs on the base
 *     ref (default origin/main) and lists every hit, plus raw phrase hits
 *     outside comments.
 *     Repeat --phrase <regex> to backtest a candidate list instead of the
 *     shipped one.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  DEFERRAL_PHRASES,
  findDeferralsInDiff,
  formatDeferralReport,
  GIT_DIFF_FORMAT_ARGS,
  mergedPrNumber,
  parseAddedRows,
  resolveDiffBase,
  type DeferralFinding,
  type DeferralPhrase,
} from '../server/deferral-comments.js';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const MAX_BUFFER = 512 * 1024 * 1024;

function git(args: string[]): string {
  return execFileSync('git', args, { cwd: repoRoot, encoding: 'utf8', maxBuffer: MAX_BUFFER });
}

/** Raw stdout, untouched: file contents must keep their leading lines. */
function tryGitRaw(args: string[]): string | null {
  try {
    return git(args);
  } catch {
    return null;
  }
}

/** For refs and paths, where surrounding whitespace is noise. */
function tryGit(args: string[]): string | null {
  return tryGitRaw(args)?.trim() ?? null;
}

function fail(message: string): never {
  process.stderr.write(`check-deferral-comments: ${message}\n`);
  process.exit(2);
}

const DIFF_ARGS = GIT_DIFF_FORMAT_ARGS;

function checkWorkingTree(base: string): DeferralFinding[] {
  return findDeferralsInDiff(git([...DIFF_ARGS, base, '--']), (file) => {
    const abs = join(repoRoot, file);
    return existsSync(abs) ? readFileSync(abs, 'utf8') : null;
  });
}

/**
 * Runs the detector over the last `n` merged PRs on `baseRef`: first-parent
 * commits whose subject ends in "(#N)", the squash-merge form. Other
 * first-parent commits (release bumps) are counted and skipped. Exits 3 when
 * history runs out before `n` PRs, so a short sample is never reported as
 * complete.
 */
function backtest(n: number, baseRef: string, phrases: readonly DeferralPhrase[]): void {
  const log = git(['log', '--first-parent', '--format=%H%x09%s', baseRef])
    .split('\n')
    .filter(Boolean);
  const shallow = new Set(
    (tryGit(['rev-parse', '--git-path', 'shallow']) ?? '')
      .split('\n')
      .filter((p) => p && existsSync(resolve(repoRoot, p)))
      .flatMap((p) => readFileSync(resolve(repoRoot, p), 'utf8').split('\n')),
  );
  const sample: { sha: string; pr: number }[] = [];
  let skipped = 0;
  let commentHits = 0;
  let rawHits = 0;
  let cutOff = false;
  for (const entry of log) {
    if (sample.length >= n) break;
    const tab = entry.indexOf('\t');
    const sha = entry.slice(0, tab);
    const subject = entry.slice(tab + 1);
    if (shallow.has(sha)) {
      cutOff = true;
      break;
    }
    const pr = mergedPrNumber(subject);
    if (pr === null) {
      skipped++;
      continue;
    }
    sample.push({ sha, pr });
    const diff = git([...DIFF_ARGS, `${sha}^`, sha, '--']);
    const out: string[] = [];
    const readAtCommit = (file: string) => tryGitRaw(['show', `${sha}:${file}`]);
    for (const f of findDeferralsInDiff(diff, readAtCommit, phrases)) {
      commentHits++;
      out.push(`  COMMENT ${f.file}:${f.line} [${f.phrase}] ${f.comment}`);
    }
    // Raw phrase matches on any added line, comment or not, show what the
    // tokenizer is filtering out.
    for (const row of parseAddedRows(diff)) {
      if (phrases.some((p) => p.pattern.test(row.text))) {
        rawHits++;
        out.push(`  raw     ${row.file}:${row.line}: ${row.text.trim().slice(0, 160)}`);
      }
    }
    if (out.length) console.log([`${sha.slice(0, 10)} ${subject}`, ...out].join('\n'));
  }
  console.log('');
  console.log(`phrases: ${phrases.map((p) => `"${p.id}"`).join(', ')}`);
  if (sample.length > 0) {
    const first = sample[0];
    const last = sample[sample.length - 1];
    console.log(
      `sample: ${sample.length} merged PRs, #${first.pr} (${first.sha.slice(0, 10)}) back to ` +
        `#${last.pr} (${last.sha.slice(0, 10)}); ${skipped} non-PR first-parent commits skipped`,
    );
  }
  console.log(`comment hits (would fail): ${commentHits}`);
  console.log(`raw phrase hits on added lines, any token: ${rawHits}`);
  if (sample.length < n) {
    console.log(
      `history: INCOMPLETE, ${sample.length} of ${n} PRs` +
        (cutOff ? ' (shallow clone; git fetch --deepen=<N> origin and rerun)' : ''),
    );
    process.exit(3);
  }
  console.log('history: complete');
}

function main(): void {
  const argv = process.argv.slice(2);
  let base: string | undefined;
  let backtestN: number | undefined;
  const phrases: DeferralPhrase[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--base') base = argv[++i] ?? fail('--base needs a ref');
    else if (a === '--backtest') {
      backtestN = Number(argv[++i]);
      if (!Number.isInteger(backtestN) || backtestN <= 0) fail('--backtest needs a positive count');
    } else if (a === '--phrase') {
      const src = argv[++i] ?? fail('--phrase needs a regex');
      phrases.push({ id: src, pattern: new RegExp(src, 'i') });
    } else fail(`unknown argument: ${a}`);
  }

  if (phrases.length && backtestN === undefined) fail('--phrase only applies to --backtest');
  if (backtestN !== undefined) {
    backtest(backtestN, base ?? 'origin/main', phrases.length ? phrases : DEFERRAL_PHRASES);
    return;
  }

  const resolved = resolveDiffBase({
    explicit: base,
    envBase: process.env.FINALIZE_BASE_SHA,
    inFinalize: !!process.env.FINALIZE_HEAD_SHA,
    mergeBase: (ref) => tryGit(['merge-base', 'HEAD', ref]) || null,
    commitSha: (ref) => tryGit(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]) || null,
  });
  if (resolved.kind === 'error') fail(resolved.error);
  if (resolved.kind === 'hub-predates-base') {
    console.log(`check-deferral-comments: ${resolved.notice}`);
    return;
  }
  const mergeBase = resolved.sha;

  let findings: DeferralFinding[];
  try {
    findings = checkWorkingTree(mergeBase);
  } catch (err) {
    fail(`could not diff against ${mergeBase}: ${err instanceof Error ? err.message : err}`);
  }
  if (findings.length > 0) {
    console.log(formatDeferralReport(findings));
    process.exit(1);
  }
  console.log(
    `Deferral-comment check OK, no deferral comments on lines added since ${mergeBase.slice(0, 10)}.`,
  );
}

main();
