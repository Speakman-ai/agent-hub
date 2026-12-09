/**
 * Runs the workflow scanner against the real zizmor binary over the
 * workflows in `__fixtures__/workflows`. Skipped where zizmor is not
 * installed (it is in the server image; point ZIZMOR_BIN at the pinned build
 * to run it elsewhere).
 */
import '../../test/setup.js';
import { cpSync, existsSync, mkdirSync, mkdtempSync } from 'fs';
import os from 'os';
import path from 'path';
import { describe, expect, it } from 'vitest';
import config from '../../config.js';
import { createActionsScanner } from './actions.js';

const FIXTURE = path.join(path.dirname(new URL(import.meta.url).pathname), '__fixtures__');

describe.skipIf(!existsSync(config.zizmorBin))('workflow scanner (real zizmor)', () => {
  it('flags each key workflow risk offline, ignore comments included', async () => {
    const workdir = mkdtempSync(path.join(os.tmpdir(), 'actions-real-'));
    mkdirSync(path.join(workdir, '.github'), { recursive: true });
    cpSync(path.join(FIXTURE, 'workflows'), path.join(workdir, '.github', 'workflows'), {
      recursive: true,
    });
    const res = await createActionsScanner().run({ projectId: 'p', ref: 'r', workdir });
    expect(res.unavailable).toBeUndefined();
    const rules = new Set(res.findings.map((f) => f.ruleId));
    for (const rule of [
      'dangerous-triggers',
      'unsafe-checkout',
      'template-injection',
      'unpinned-uses',
      'excessive-permissions',
    ])
      expect(rules).toContain(rule);
    // bad.yml carries a zizmor ignore comment on its injection.
    expect(
      res.findings.some(
        (f) => f.ruleId === 'template-injection' && f.filePath === '.github/workflows/bad.yml',
      ),
    ).toBe(true);
    expect(res.incompletePaths).toBeUndefined();
    expect(res.toolVersion).toMatch(/zizmor/);
  }, 120_000);
});
