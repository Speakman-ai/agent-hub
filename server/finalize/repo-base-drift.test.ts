/**
 * THIS repository's `.agent-hub/base-drift.yaml`: a wrong entry lets a check be
 * skipped or a file be merged wrongly, so it is held to the repo.
 */
import { existsSync, readFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { beforeAll, describe, expect, it } from 'vitest';
import { mergeAdditive } from './additive-merge.js';
import {
  additivePathsOf,
  BASE_DRIFT_RULES_PATH,
  parseBaseDriftRules,
  type BaseDriftRules,
} from './base-drift-rules.js';
import { loadCiConfigFromFile } from './ci-config.js';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
let rules: BaseDriftRules;
let jobIds: string[];

beforeAll(async () => {
  const parsed = parseBaseDriftRules(readFileSync(path.join(REPO, BASE_DRIFT_RULES_PATH), 'utf8'));
  if (!parsed.ok) throw new Error(parsed.error);
  rules = parsed.rules;
  const ci = await loadCiConfigFromFile(path.join(REPO, '.agent-hub/ci.yaml'));
  if (!ci.ok) throw new Error(ci.error.message);
  jobIds = Object.keys(ci.config.jobs);
});

describe('agent-hub repo: .agent-hub/base-drift.yaml', () => {
  it('names only jobs and registry files that exist', () => {
    expect(rules.registries.length).toBeGreaterThan(0);
    for (const r of rules.registries) {
      expect(existsSync(path.join(REPO, r.path)), r.path).toBe(true);
      for (const job of r.jobs) expect(jobIds, r.path).toContain(job);
    }
  });

  it('checks clean merges with a job that exists and runs the Hub job registry test', async () => {
    expect(rules.cleanMergeJobs).toEqual(['consistency']);
    const ci = await loadCiConfigFromFile(path.join(REPO, '.agent-hub/ci.yaml'));
    if (!ci.ok) throw new Error(ci.error.message);
    const script = ci.config.jobs.consistency.steps.map((s) => s.run).join('\n');
    const files = script.match(/[\w./-]+\.test\.ts/g) ?? [];
    expect(files).toContain('hub-jobs.test.ts');
    for (const file of files) expect(existsSync(path.join(REPO, 'server', file)), file).toBe(true);
  });

  it('merges two entries added to the feature map at one spot', async () => {
    const file = '.agent-hub/features.yaml';
    expect(additivePathsOf(rules)).toContain(file);
    const base = readFileSync(path.join(REPO, file), 'utf8');
    const entry = (id: string) =>
      `\n  - id: ${id}\n    name: ${id}\n    steps:\n      - Open it\n    proof:\n      - It opens\n`;
    const merged = await mergeAdditive({
      path: file,
      base,
      ours: base + entry('probe-one'),
      theirs: base + entry('probe-two'),
    });
    expect(merged).toEqual({ ok: true, text: base + entry('probe-one') + entry('probe-two') });
  });
});
