import { readFileSync, existsSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { stripComments } from '../shared/sourceComments.js';

// Entry-point guard: a compatibility request must never resurrect a session window.
describe('retired session windows', () => {
  it('has no BrowserWindow factory or panel route implementation', () => {
    for (const file of ['code-mode-window.ts', 'code-mode-panel.ts']) {
      expect(existsSync(new URL(file, import.meta.url))).toBe(false);
    }
    const main = stripComments(
      'main.ts',
      readFileSync(new URL('main.ts', import.meta.url), 'utf8'),
    );
    expect(main).not.toContain('createCodeModeWindow(');
    expect(main).not.toContain('codeModePanels');
  });
});
