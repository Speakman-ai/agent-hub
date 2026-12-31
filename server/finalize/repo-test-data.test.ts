/**
 * THIS repository's `.agent-hub/test-data.yaml`: a check missing from its job
 * list is one a commit of test data can break without anybody noticing.
 */
import { execFileSync } from 'child_process';
import { existsSync, readFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { beforeAll, describe, expect, it } from 'vitest';
import type { CiConfig } from './ci-config-jobs.js';
import { loadCiConfigFromFile } from './ci-config.js';
import {
  isTestDataPath,
  parseTestDataRules,
  TEST_DATA_RULES_PATH,
  type TestDataRules,
} from './test-data-rules.js';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (file: string) => readFileSync(path.join(REPO, file), 'utf8');

/** They name the folder, to skip it or in an example, and read nothing from it. */
const ONLY_NAME_IT = [
  'server/finalize/qa-fix-files.test.ts',
  'server/finalize/repo-test-data.test.ts',
  'server/git-exec-callers.test.ts',
];

let rules: TestDataRules;
let ci: CiConfig;
/** Everything the jobs run after a commit of test data. */
let commands: string;

beforeAll(async () => {
  const parsed = parseTestDataRules(read(TEST_DATA_RULES_PATH));
  if (!parsed.ok) throw new Error(parsed.error);
  rules = parsed.rules;
  const loaded = await loadCiConfigFromFile(path.join(REPO, '.agent-hub/ci.yaml'));
  if (!loaded.ok) throw new Error(loaded.error.message);
  ci = loaded.config;
  commands = rules.jobs
    .flatMap((id) => ci.jobs[id]?.steps ?? [])
    .map((s) => s.run)
    .join('\n');
});

const mentions = (...paths: string[]): string[] =>
  execFileSync('git', ['grep', '-l', '--untracked', 'preview-fixture', '--', ...paths], {
    cwd: REPO,
    encoding: 'utf8',
  })
    .split('\n')
    .filter(Boolean);

describe('agent-hub repo: .agent-hub/test-data.yaml', () => {
  it('covers the preview fixture and names only jobs that exist', () => {
    expect(isTestDataPath('server/preview-fixture/bulk/create.ts', rules)).toBe(true);
    expect(isTestDataPath('server/index.ts', rules)).toBe(false);
    expect(isTestDataPath('docker-compose.preview.yml', rules)).toBe(false);
    for (const job of rules.jobs) expect(Object.keys(ci.jobs)).toContain(job);
  });

  it('still lints, type-checks and scans for secrets', () => {
    for (const command of ['npm run lint', 'npm run typecheck:server', 'gitleaks']) {
      expect(commands).toContain(command);
    }
  });

  it('runs every test that reads the fixture', () => {
    const readers = mentions('server/**/*.test.ts', 'server/*.test.ts').filter(
      (f) => !f.startsWith('server/preview-fixture/') && !ONLY_NAME_IT.includes(f),
    );
    expect(readers.length).toBeGreaterThan(0);
    for (const file of readers) {
      expect(commands, `add ${file} to the test-data job in .agent-hub/ci.yaml`).toContain(
        file.replace(/^server\//, ''),
      );
    }
    for (const file of commands.match(/[\w./-]+\.test\.ts/g) ?? []) {
      expect(existsSync(path.join(REPO, 'server', file)), file).toBe(true);
    }
  });

  it('leaves no other package that reads the fixture', () => {
    // `git grep` exits 1 when nothing matches.
    expect(() => mentions('client/src', 'mobile/src', 'shared', 'electron', 'e2e')).toThrow();
  });
});
