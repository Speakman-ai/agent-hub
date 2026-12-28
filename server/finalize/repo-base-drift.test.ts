/**
 * THIS repository's `.agent-hub/base-drift.yaml`: a wrong entry lets a check be
 * skipped, so the job names, files and declared inputs are held to the repo.
 */
import { execFileSync } from 'child_process';
import { existsSync, readdirSync, readFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { beforeAll, describe, expect, it } from 'vitest';
import { evaluateBaseDrift } from './base-drift.js';
import { decideBaseDriftAction, resolveBaseDriftPolicy } from './base-drift-policy.js';
import {
  BASE_DRIFT_RULES_PATH,
  parseBaseDriftRules,
  type BaseDriftRules,
} from './base-drift-rules.js';
import { expandJobInstances, type JobInstance } from './ci-config-jobs.js';
import { loadCiConfigFromFile } from './ci-config.js';
import { matchesAnyGlob } from './flake-recovery.js';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
let rules: BaseDriftRules;
let instances: JobInstance[];

beforeAll(async () => {
  const parsed = parseBaseDriftRules(readFileSync(path.join(REPO, BASE_DRIFT_RULES_PATH), 'utf8'));
  if (!parsed.ok) throw new Error(parsed.error);
  rules = parsed.rules;
  const ci = await loadCiConfigFromFile(path.join(REPO, '.agent-hub/ci.yaml'));
  if (!ci.ok) throw new Error(ci.error.message);
  instances = expandJobInstances(ci.config, {});
});

/** Labels of the jobs that re-run after main changed `base` next to a branch changing `branch`. */
function rerun(base: string[], branch: string[]): string[] {
  const outcome = evaluateBaseDrift({
    validatedBaseSha: 'b1',
    currentBaseSha: 'b2',
    basePaths: base,
    branchPaths: branch,
  });
  if (outcome.kind !== 'stale') throw new Error('expected overlap');
  const action = decideBaseDriftAction(outcome, resolveBaseDriftPolicy({ mode: 'fast' }), rules);
  return instances
    .filter((i) => action.kind !== 'rerun_fast' || !action.keeps(i.jobId, i.matrix))
    .map((i) => i.matrix.suite ?? i.jobId);
}

describe('agent-hub repo: .agent-hub/base-drift.yaml', () => {
  it('names only jobs, matrix rows and registry files that exist', () => {
    const ids = new Set(instances.map((i) => i.jobId));
    for (const r of rules.registries) {
      expect(existsSync(path.join(REPO, r.path)), r.path).toBe(true);
      for (const job of r.jobs) expect(ids, r.path).toContain(job);
    }
    for (const rule of rules.jobs) {
      const hit = instances.some(
        (i) =>
          i.jobId === rule.job &&
          Object.entries(rule.matrix ?? {}).every(([k, v]) => i.matrix[k] === v),
      );
      expect(hit, JSON.stringify(rule)).toBe(true);
    }
  });

  it('re-runs only the registry checks when registries are all that overlaps', () => {
    const shared = ['.agent-hub/features.yaml', 'docs/api/openapi.yaml'];
    expect(rerun([...shared, 'server/a/x.ts'], [...shared, 'client/src/y.tsx'])).toEqual([
      'openapi',
      'registries',
    ]);
  });

  it('keeps the client, mobile and shared suites when main changed only the server', () => {
    const ran = rerun(['server/finalize/a.ts'], ['server/finalize/b.ts']);
    for (const kept of ['client', 'mobile', 'shared', 'editor-build']) {
      expect(ran).not.toContain(kept);
    }
    expect(ran).toEqual(expect.arrayContaining(['server', 'electron', 'build', 'lint', 'openapi']));
  });

  it('re-runs everything when both sides changed the same source file', () => {
    expect(rerun(['server/db.ts'], ['server/db.ts'])).toHaveLength(instances.length);
  });

  it.each(['client', 'mobile', 'shared'])(
    'declares every other package the %s sources reach into',
    (suite) => {
      const rule = rules.jobs.find((r) => r.matrix?.suite === suite);
      const tops = readdirSync(REPO, { withFileTypes: true })
        .filter((e) => e.isDirectory() && !['.git', 'node_modules', suite].includes(e.name))
        .map((e) => e.name.replace(/[.]/g, '\\.'));
      const reach = new RegExp(`((?:\\.\\./)+)(${tops.join('|')})(?=[/'"\`])`, 'g');
      const files = execFileSync('git', ['ls-files', '-z', suite], {
        cwd: REPO,
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024,
      })
        .split('\0')
        .filter((f) => /\.(c|m)?[jt]sx?$/.test(f) && existsSync(path.join(REPO, f)));
      expect(files.length).toBeGreaterThan(0);
      const undeclared = new Set<string>();
      for (const file of files) {
        // path.join(here, '..', 'x') reads the same as '../x'.
        const text = readFileSync(path.join(REPO, file), 'utf8').replace(/['"]\s*,\s*['"]/g, '/');
        for (const [, up, top] of text.matchAll(reach)) {
          // A folder of the same name inside the package is not a reach out.
          const own = path.posix.join(path.posix.dirname(file), up, top);
          if (own.startsWith(`${suite}/`) && own !== `${suite}/${top}`) continue;
          if (existsSync(path.join(REPO, suite, top))) continue;
          if (!matchesAnyGlob(`${top}/any/file.ts`, rule?.inputs ?? [])) {
            undeclared.add(`${file} -> ${top}/`);
          }
        }
      }
      expect([...undeclared]).toEqual([]);
    },
  );
});
