import { execFileSync } from 'child_process';
import { mkdtempSync, rmSync } from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';

const HERE = path.dirname(fileURLToPath(import.meta.url));

/**
 * Build the database template test files copy from (`seedTestDbFromTemplate` in
 * db-safety.ts). It runs in a child process because vitest's `test.env` does not
 * reach this one, and importing server/config.ts here would read the host's.
 */
export default function setup(): () => void {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'agent-hub-test-template-'));
  execFileSync(
    process.execPath,
    ['--import', 'tsx', path.join(HERE, 'build-db-template.ts'), dir],
    {
      cwd: path.dirname(HERE),
      env: {
        ...process.env,
        AGENT_HUB_TEST_MODE: '1',
        AGENT_HUB_DATA_DIR: dir,
        AGENT_HUB_PROJECTS_DIR: path.join(dir, 'projects'),
        AGENT_HUB_TEST_DB_TEMPLATE: '',
      },
      stdio: ['ignore', 'ignore', 'inherit'],
    },
  );
  process.env.AGENT_HUB_TEST_DB_TEMPLATE = path.join(dir, 'agent-hub.db');
  return () => rmSync(dir, { recursive: true, force: true });
}
