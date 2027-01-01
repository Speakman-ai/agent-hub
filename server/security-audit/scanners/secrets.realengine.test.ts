/**
 * Runs the secrets scanners against the real gitleaks binary, so the report
 * template and the identities it gives are checked on the engine itself,
 * including where gitleaks splits a large file into fragments. Skipped where
 * gitleaks is not installed (it is in the server image; point GITLEAKS_BIN at
 * the pinned build to run it elsewhere).
 */
import '../../test/setup.js';
import { createHash } from 'crypto';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';
import { describe, expect, it } from 'vitest';
import config from '../../config.js';
import {
  encodedGithubLogin,
  fakeGithubToken,
  randomGithubToken,
} from '../github-token-samples.mjs';
import {
  createRepoRulesSecretsScanner,
  createSecretsScanner,
  ENCODED_NOTE,
  secretFingerprint,
} from './secrets.js';

const sha = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex');

function tree(files: Record<string, string>): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'secrets-real-'));
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    writeFileSync(path.join(dir, name), text);
  }
  return dir;
}

const scan = (workdir: string) => createSecretsScanner().run({ projectId: 'p', ref: 'r', workdir });

/**
 * gitleaks reads a file in 100 KB chunks, each extended to the next blank
 * line. Past 100 KB of padding, a blank line ends the fragment, so the line
 * after it is the first line of the next fragment.
 */
const PAD = '// padding padding padding padding padding padding padding\n'.repeat(1800);

describe.skipIf(!existsSync(config.gitleaksBin))('secrets scanners (real gitleaks)', () => {
  const KEY_A = 'AKIAQWERTYUIOPASDF7Z';
  const KEY_B = 'AKIAZXCVBNMASDFGHJ2K';

  it('identifies a key by its own hash at the first line of a later fragment', async () => {
    const text = (key: string) => `${PAD}\n"${key}"\nend\n`;
    const result = await scan(tree({ 'big.js': text(KEY_A) }));
    const aws = result.findings.filter((f) => f.ruleId === 'aws-access-token');
    expect(aws).toHaveLength(1);
    expect(aws[0]!.line).toBe(1802);
    expect(aws[0]!.fingerprint).toBe(secretFingerprint('big.js', 'aws-access-token', sha(KEY_A)));
    expect(aws[0]!.snippet).toBe('AKIA********');

    // Rotating only the last character changes the identity.
    const rotated = await scan(tree({ 'big.js': text(`${KEY_A.slice(0, -1)}Q`) }));
    const after = rotated.findings.find((f) => f.ruleId === 'aws-access-token')!;
    expect(after.fingerprint).not.toBe(aws[0]!.fingerprint);
  });

  it('keeps the identity when a key moves across a fragment boundary', async () => {
    const early = await scan(tree({ 'k.js': `"${KEY_A}"\n${PAD}\n` }));
    const late = await scan(tree({ 'k.js': `${PAD}\n"${KEY_A}"\n` }));
    const fp = (r: typeof early) => r.findings.find((f) => f.ruleId === 'aws-access-token')!;
    expect(fp(early).line).toBe(1);
    expect(fp(late).line).toBeGreaterThan(1800);
    expect(fp(late).fingerprint).toBe(fp(early).fingerprint);
  });

  it('keeps secrets apart on one line, after non-ASCII text', async () => {
    const text = `😀é aws_access_key_id = "${KEY_A}"; aws_secret = "${KEY_B}"\r\n`;
    const result = await scan(tree({ 'u.py': text }));
    const aws = result.findings.filter((f) => f.ruleId === 'aws-access-token');
    expect(aws.map((f) => f.fingerprint).sort()).toEqual(
      [KEY_A, KEY_B].map((k) => secretFingerprint('u.py', 'aws-access-token', sha(k))).sort(),
    );
  });

  it('finds GitHub tokens inside base64, in test files too', async () => {
    const [bare, login] = [randomGithubToken('ghp_'), randomGithubToken('gho_')];
    const result = await scan(
      tree({
        'src/a.ts': `// one\n// two\nconst a = '${Buffer.from(bare).toString('base64')}';\n`,
        'src/b.test.ts': `// one\nconst h = 'Authorization: basic ${encodedGithubLogin(login)}';\n`,
        'src/fake.test.ts': `const f = '${fakeGithubToken('gho_')}';\nconst e = '${encodedGithubLogin(fakeGithubToken('gho_'))}';\n`,
      }),
    );
    const github = result.findings.filter((f) => f.ruleId.startsWith('github-'));
    expect(github.map((f) => [f.filePath, f.line, f.ruleId, f.fingerprint]).sort()).toEqual([
      ['src/a.ts', 3, 'github-pat', secretFingerprint('src/a.ts', 'github-pat', sha(bare))],
      [
        ...['src/b.test.ts', 2, 'github-oauth'],
        secretFingerprint('src/b.test.ts', 'github-oauth', sha(login)),
      ],
    ]);
    for (const f of github) expect(f.description.endsWith(ENCODED_NOTE)).toBe(true);
    const out = JSON.stringify(result);
    for (const s of [bare, login, encodedGithubLogin(login)]) expect(out).not.toContain(s);
  });

  it('never emits a raw secret, from either scanner', async () => {
    const token = 'itk_a1b2c3d4a1b2c3d4a1b2c3d4a1b2c3d4';
    const dir = tree({
      'a.ts': `const k = "${KEY_A}";\nconst t = "${token}";\n`,
      '.gitleaks.toml': `[[rules]]\nid = "internal"\ndescription = "like ${KEY_B}"\nregex = '''itk_[a-z0-9]{32}'''\nkeywords = ["itk_"]\n`,
    });
    const builtin = await scan(dir);
    const repo = await createRepoRulesSecretsScanner().run({
      projectId: 'p',
      ref: 'r',
      workdir: dir,
    });
    expect(builtin.findings.some((f) => f.ruleId === 'aws-access-token')).toBe(true);
    expect(repo.findings.length).toBeGreaterThan(0);
    const out = JSON.stringify([builtin, repo]);
    for (const s of [KEY_A, KEY_B, token, 'a1b2c3d4a1b2']) expect(out).not.toContain(s);
  });

  describe('allowlist', () => {
    const files = {
      'docs/setup.md': `aws_access_key_id = "${KEY_A}"\n`,
      'src/app.py': `aws_access_key_id = "${KEY_B}"\n`,
      '.gitleaks.toml': [
        '[extend]',
        'path = "/etc/passwd"',
        '[allowlist]',
        'paths = ["^src/"]',
        '[[rules]]',
        'id = "noop"',
        'regex = "zzzzzzzzzz"',
        '[rules.allowlist]',
        'paths = ["^docs/"]',
      ].join('\n'),
    };
    const run = (secretsAllowlist: Record<string, unknown>) =>
      createSecretsScanner().run({
        projectId: 'p',
        ref: 'r',
        workdir: tree(files),
        secretsAllowlist,
      });
    const byFile = (r: Awaited<ReturnType<typeof run>>) =>
      Object.fromEntries(
        r.findings
          .filter((f) => f.ruleId === 'aws-access-token')
          .map((f) => [f.filePath, f.suppressedBy ?? null]),
      );

    it('suppresses by path, secret regex and stopword, evaluated by gitleaks', async () => {
      expect(byFile(await run({ paths: ['^docs/'] }))).toEqual({
        'docs/setup.md': 'allowlisted: path ^docs/',
        'src/app.py': null,
      });
      expect(byFile(await run({ regexes: ['(?i)gHj2k$'] }))).toEqual({
        'docs/setup.md': null,
        'src/app.py': 'allowlisted: regex (?i)gHj2k$',
      });
      expect(byFile(await run({ stopwords: ['qwertyuiop'] }))).toEqual({
        'docs/setup.md': 'allowlisted: stopword qwertyuiop',
        'src/app.py': null,
      });
    });

    it('applies the repo [allowlist] only when opted in, never [extend] or rule allowlists', async () => {
      expect(byFile(await run({}))).toEqual({ 'docs/setup.md': null, 'src/app.py': null });
      const on = byFile(await run({ useRepoAllowlist: true }));
      expect(on['docs/setup.md']).toBeNull();
      expect(on['src/app.py']).toMatch(/^allowlisted: repo \.gitleaks\.toml path [0-9a-f]{10}$/);
    });
  });
});
