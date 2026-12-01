#!/usr/bin/env tsx
/**
 * CI entry for the Finalize `formal-verify` job: model-check only the formal
 * models this change can affect (see server/formal/change-detection.ts), then
 * hand off to verify:formal, which prints counterexamples and enforces that
 * expect-fail configs keep failing.
 *
 * Base: --base <ref>, else FINALIZE_BASE_SHA (the merge base Finalize computes),
 * else the merge base of HEAD and origin/main. A base commit missing from a
 * shallow checkout is fetched from origin; if it still can't be read, every
 * model runs.
 *
 * Usage:
 *   npm run verify:formal:ci
 *   npm run verify:formal:ci -- --all          # or FORMAL_VERIFY_ALL=1
 *   npm run verify:formal:ci -- --base origin/main
 *
 * Exit codes are verify:formal's; a skip exits 0.
 */

import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  coveredFilesChanged,
  formalScriptsDiffer,
  isForced,
  parseNameOnlyZ,
  parseNameStatusZ,
  resolveDriftBase,
  selectFormalModels,
} from '../../server/formal/change-detection.js';
import { discoverModels, javaBinary, verifyFormal } from '../../server/formal/verify-formal.js';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

function git(args: string[]): string | null {
  const res = spawnSync('git', args, { cwd: repoRoot, encoding: 'utf8', maxBuffer: 64 << 20 });
  return res.status === 0 ? res.stdout : null;
}

/** Full sha of `ref` once its commit object is present, fetching it from origin if needed. */
function ensureCommit(ref: string): string | null {
  const have = () => git(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`])?.trim() || null;
  const sha = have();
  if (sha || !/^[0-9a-f]{7,40}$/i.test(ref)) return sha;
  if (!(git(['remote']) ?? '').split('\n').includes('origin')) return null;
  git(['fetch', '--quiet', '--no-tags', '--depth=1', 'origin', ref]);
  return have();
}

/** Paths changed between `base` and the working tree, untracked files included. */
function changedSince(base: string): string[] | null {
  const diff = git(['diff', '--name-status', '-z', base, '--']);
  if (diff === null) return null;
  const untracked = git(['ls-files', '-z', '--others', '--exclude-standard']) ?? '';
  return [...new Set([...parseNameStatusZ(diff), ...parseNameOnlyZ(untracked)])];
}

function resolveBase(argv: string[]): { sha: string | null; label: string } {
  const i = argv.indexOf('--base');
  const explicit = i >= 0 ? argv[i + 1] : undefined;
  const env = process.env.FINALIZE_BASE_SHA;
  if (explicit) return { sha: ensureCommit(explicit), label: `--base ${explicit}` };
  if (env && env !== 'unresolved') return { sha: ensureCommit(env), label: 'FINALIZE_BASE_SHA' };
  // Finalize reports a base it could not compute as "unresolved"; trust that
  // over a local origin/main, which may not be the branch it merges into.
  if (env === 'unresolved') return { sha: null, label: 'FINALIZE_BASE_SHA=unresolved' };
  const mb = git(['merge-base', 'HEAD', 'origin/main'])?.trim() || null;
  return { sha: mb, label: 'origin/main' };
}

function main(): Promise<number> | number {
  const argv = process.argv.slice(2);
  const unknown = argv.filter(
    (a, i) => a !== '--all' && a !== '--base' && argv[i - 1] !== '--base',
  );
  if (unknown.length > 0) {
    console.log(`Unknown argument: ${unknown[0]}`);
    return 2;
  }

  const { models } = discoverModels(join(repoRoot, 'formal'));
  const force = isForced(process.env, argv);
  const base = force ? { sha: null, label: 'forced' } : resolveBase(argv);
  const changed = base.sha ? changedSince(base.sha) : null;
  const basePkg = base.sha ? git(['show', `${base.sha}:package.json`]) : null;
  const headPkgPath = join(repoRoot, 'package.json');
  const headPkg = existsSync(headPkgPath) ? readFileSync(headPkgPath, 'utf8') : null;

  const decisions = selectFormalModels({
    models,
    changedFiles: changed,
    force,
    formalScriptsChanged: changed !== null && formalScriptsDiffer(basePkg, headPkg),
    unresolvedReason: `could not resolve a diff base (${base.label}), so every model runs`,
  });

  if (base.sha)
    console.log(`formal-verify: diffing against ${base.sha.slice(0, 12)} (${base.label})`);
  for (const d of decisions) {
    console.log(`  ${d.run ? 'run ' : 'skip'} ${d.model}: ${d.reason}`);
  }

  for (const m of models) {
    const lv = m.covers?.lastVerifiedCommit;
    if (!m.covers) continue;
    if (!lv) {
      console.log(`  ${m.name}: covers.json has no lastVerifiedCommit`);
      continue;
    }
    console.log(`  ${m.name}: last verified against ${lv.slice(0, 12)}`);
    const readableSha = ensureCommit(lv);
    const ancestorSha =
      readableSha && git(['merge-base', '--is-ancestor', readableSha, 'HEAD']) !== null
        ? readableSha
        : null;
    const coversPath = `formal/${m.name}/covers.json`;
    const coversCommit = ancestorSha
      ? null
      : git(['log', '-1', '--format=%H', 'HEAD', '--', coversPath])?.trim() || null;
    const driftBase = resolveDriftBase({
      lastVerifiedCommit: lv,
      ancestorSha,
      readableSha,
      coversCommit,
    });
    if (driftBase.note) console.log(`  ${m.name}: ${driftBase.note}`);
    const base = driftBase.sha;
    const since = base ? changedSince(base) : null;
    if (!base || since === null) continue;
    const drifted = coveredFilesChanged(m.covers, since);
    if (drifted.length > 0) {
      console.log(
        `warning: ${m.name}: covered files changed since ${base.slice(0, 12)}: ` +
          `${drifted.join(', ')}. Once the model is checked against them, bump ` +
          'lastVerifiedCommit (see formal/README.md).',
      );
    }
  }

  const toRun = decisions.filter((d) => d.run).map((d) => d.model);
  if (models.length > 0 && toRun.length === 0) {
    console.log(
      `formal-verify: skipped ${decisions.map((d) => d.model).join(', ')}; ` +
        'no model, covered, or tooling file changed.',
    );
    return 0;
  }

  const java = spawnSync(javaBinary(), ['-version'], { encoding: 'utf8' });
  if (!java.error) console.log(`${java.stderr ?? ''}${java.stdout ?? ''}`.trim());

  return verifyFormal({
    repoRoot,
    argv: ['--report', ...toRun.flatMap((m) => ['--model', m])],
  });
}

process.exit(await main());
