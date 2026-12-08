/**
 * Runs the secrets scanners against the real gitleaks binary, so the report
 * template and the identities it gives are checked on the engine itself,
 * including where gitleaks splits a large file into fragments. Skipped where
 * gitleaks is not installed (it is in the server image; point GITLEAKS_BIN at
 * the pinned build to run it elsewhere).
 */
import '../../test/setup.js';
import { createHash } from 'crypto';
import { existsSync, mkdtempSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';
import { describe, expect, it } from 'vitest';
import config from '../../config.js';
import {
  createRepoRulesSecretsScanner,
  createSecretsScanner,
  secretFingerprint,
} from './secrets.js';

const sha = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex');

function tree(files: Record<string, string>): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'secrets-real-'));
  for (const [name, text] of Object.entries(files)) writeFileSync(path.join(dir, name), text);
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
});
