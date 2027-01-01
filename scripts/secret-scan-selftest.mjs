// Checks that the secret-scan CI job can catch what it is there for: plants
// random GitHub tokens, plain and base64-encoded, in a temporary tree, scans
// it with the job's own flags and this repo's .gitleaks.toml, and fails when
// one is missed or an obviously fake token is reported.
//
// Usage: node scripts/secret-scan-selftest.mjs <gitleaks binary>
// Run by the secret-scan job before its scan; needs no installed packages.
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  encodedGithubLogin,
  fakeGithubToken,
  randomGithubToken,
} from '../server/security-audit/github-token-samples.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const bin = process.argv[2];
if (!bin) {
  console.error('Usage: node scripts/secret-scan-selftest.mjs <gitleaks binary>');
  process.exit(2);
}

/** The flags of the job's scan, so that dropping one there fails here. */
function scanArgs() {
  const ci = readFileSync(path.join(root, '.agent-hub/ci.yaml'), 'utf8');
  const command = /^\s*\/tmp\/gitleaks (dir \. .+)$/m.exec(ci);
  if (!command) throw new Error('.agent-hub/ci.yaml has no "/tmp/gitleaks dir . ..." command');
  return command[1].trim().split(/\s+/);
}

const base64 = (text) => Buffer.from(text).toString('base64');
const line = (value) => `// a sample\nconst value = '${value}';\n`;

const mustReport = {
  'server/plain.ts': line(randomGithubToken('ghp_')),
  'server/encoded.ts': line(base64(randomGithubToken('ghs_'))),
  'server/encoded-twice.ts': line(base64(base64(randomGithubToken('ghu_')))),
  'server/plain.test.ts': line(randomGithubToken('gho_')),
  'server/login.test.ts': line(
    `Authorization: basic ${encodedGithubLogin(randomGithubToken('gho_'))}`,
  ),
  'server/test/helper.ts': line(encodedGithubLogin(randomGithubToken('ghr_'))),
  'docs/api/openapi.yaml': line(encodedGithubLogin(randomGithubToken('ghp_'))),
  'server/routes/sample.openapi.ts': line(encodedGithubLogin(randomGithubToken('ghp_'))),
};
const mustPass = Object.fromEntries(
  ['ghp_', 'gho_', 'ghu_', 'ghs_', 'ghr_'].flatMap((prefix) => [
    [`server/fake-${prefix}.test.ts`, line(fakeGithubToken(prefix))],
    [`server/fake-${prefix}login.test.ts`, line(encodedGithubLogin(fakeGithubToken(prefix)))],
  ]),
);

const dir = mkdtempSync(path.join(tmpdir(), 'secret-scan-selftest-'));
try {
  const tree = path.join(dir, 'tree');
  for (const [file, text] of Object.entries({ ...mustReport, ...mustPass })) {
    mkdirSync(path.dirname(path.join(tree, file)), { recursive: true });
    writeFileSync(path.join(tree, file), text);
  }
  copyFileSync(path.join(root, '.gitleaks.toml'), path.join(tree, '.gitleaks.toml'));

  const report = path.join(dir, 'report.json');
  const run = spawnSync(bin, [...scanArgs(), '--report-format', 'json', '--report-path', report], {
    cwd: tree,
    encoding: 'utf8',
  });
  if (run.error) throw run.error;
  // gitleaks exits 1 when it found something; anything else did not scan.
  if (run.status !== 0 && run.status !== 1) {
    throw new Error(`gitleaks exited ${run.status}: ${run.stderr}`);
  }
  // File, line and rule only: the samples themselves are never printed.
  const found = JSON.parse(readFileSync(report, 'utf8')).map((f) => ({
    file: f.File.replace(/^\.\//, ''),
    line: f.StartLine,
    rule: f.RuleID,
  }));
  const missed = Object.keys(mustReport).filter(
    (file) => !found.some((f) => f.file === file && f.line === 2 && f.rule.startsWith('github-')),
  );
  const wrong = found.filter((f) => f.file in mustPass);
  for (const file of missed) {
    console.error(`The secret scan misses a GitHub token planted in ${file}.`);
  }
  for (const f of wrong) {
    console.error(`The secret scan reports the fake token in ${f.file} (${f.rule}).`);
  }
  if (missed.length || wrong.length) {
    console.error(
      'Check --max-decode-depth in the secret-scan job and the allowlists in .gitleaks.toml.',
    );
    process.exitCode = 1;
  } else {
    console.log(
      `Secret scan self-test passed (${Object.keys(mustReport).length} planted tokens found).`,
    );
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
