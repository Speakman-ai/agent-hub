import { execFileSync } from 'child_process';
import { existsSync, mkdtempSync, readdirSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { expect, it } from 'vitest';

const SERVER = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

it('does not open the data folder it inherits, which in a session is the running Hub', () => {
  const inherited = mkdtempSync(path.join(tmpdir(), 'openapi-inherited-'));
  const out = path.join(mkdtempSync(path.join(tmpdir(), 'openapi-out-')), 'openapi.yaml');
  execFileSync(process.execPath, ['--import', 'tsx', 'openapi/generate.ts', '--out', out], {
    cwd: SERVER,
    env: { ...process.env, AGENT_HUB_DATA_DIR: inherited, AGENT_HUB_TEST_DB_TEMPLATE: '' },
    stdio: 'ignore',
  });
  expect(existsSync(out)).toBe(true);
  expect(readdirSync(inherited)).toEqual([]);
}, 120_000);
