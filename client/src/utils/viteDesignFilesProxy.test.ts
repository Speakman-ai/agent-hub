import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import { buildDevApiProxy } from './previewServerConfig';

const viteConfigPath = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'vite.config.ts');

describe('Vite dev proxy', () => {
  it('proxies /design-files to the API port so Electron+Vite can load design artifacts', () => {
    const raw = readFileSync(viteConfigPath, 'utf8');
    expect(raw).toMatch(/proxy:\s*buildDevApiProxy\(apiPort\)/);
    expect(buildDevApiProxy('3051')?.['/design-files']).toMatchObject({
      target: 'http://localhost:3051',
    });
  });
});
