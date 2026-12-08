import '../test/setup.js';
import { mkdtempSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';
import { describe, expect, it, vi } from 'vitest';

// Simulates a lexer gap: verification after the rewrite still finds an
// unsafe source.
vi.mock('./hcl-module-sources.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./hcl-module-sources.js')>();
  return {
    ...actual,
    neutralizeTerraformSources: () => ({
      ok: false as const,
      message: 'a Terraform module source could not be neutralized',
    }),
  };
});

import { ScanTreeError, buildScanTree } from './scan-tree.js';

function tree(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'scan-tree-fail-'));
  writeFileSync(path.join(dir, 'main.tf'), 'module "m" {\n  source = "x/y/z"\n}\n');
  return dir;
}

describe('when a module source cannot be neutralized', () => {
  it('buildScanTree throws instead of writing an emptied file', async () => {
    const dest = mkdtempSync(path.join(os.tmpdir(), 'scan-tree-fail-dest-'));
    await expect(buildScanTree('trivy', tree(), dest)).rejects.toBeInstanceOf(ScanTreeError);
  });
});
