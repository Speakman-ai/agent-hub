/**
 * The formal-verify CI job installs only root dependencies. Its npm scripts
 * must run the root-installed tsx; `npx tsx` without a local copy downloads it
 * from the registry on every run and fails on a restricted-egress runner.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import { FORMAL_NPM_SCRIPTS } from './change-detection.js';

const repoRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const pkg = JSON.parse(readFileSync(path.join(repoRoot, 'package.json'), 'utf8')) as {
  scripts: Record<string, string>;
  devDependencies?: Record<string, string>;
  dependencies?: Record<string, string>;
};

describe('formal npm scripts', () => {
  it('root package.json depends on tsx', () => {
    expect(pkg.devDependencies?.tsx ?? pkg.dependencies?.tsx).toBeTruthy();
  });

  for (const name of FORMAL_NPM_SCRIPTS) {
    it(`${name} runs the local tsx, not npx`, () => {
      const cmd = pkg.scripts[name];
      expect(cmd).toMatch(/^tsx scripts\/formal\//);
      expect(cmd).not.toMatch(/\bnpx\b/);
    });
  }
});
