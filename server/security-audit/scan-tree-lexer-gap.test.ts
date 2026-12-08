import '../test/setup.js';
import { mkdtempSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';
import { describe, expect, it, vi } from 'vitest';

// A lexer gap: the rewrite sees no module and leaves the remote source.
vi.mock('./hcl-module-sources.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./hcl-module-sources.js')>();
  return {
    ...actual,
    neutralizeTerraformSources: (text: string) => ({ ok: true as const, text }),
  };
});

import { ScanTreeError, buildScanTree } from './scan-tree.js';

describe('a gap in the rewrite lexer', () => {
  it('is caught by the HCL parser check before Trivy can read the file', async () => {
    const src = mkdtempSync(path.join(os.tmpdir(), 'scan-tree-gap-'));
    writeFileSync(
      path.join(src, 'main.tf'),
      'module "m" {\n  source = "http://127.0.0.1:1234/m.zip"\n}\n',
    );
    const dest = mkdtempSync(path.join(os.tmpdir(), 'scan-tree-gap-dest-'));
    const pending = buildScanTree('trivy', src, dest);
    await expect(pending).rejects.toBeInstanceOf(ScanTreeError);
    await expect(pending).rejects.toThrow(/main\.tf: HCL parser found a module source/);
  });
});
