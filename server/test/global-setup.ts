import { execFileSync } from 'child_process';
import { mkdtempSync } from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { enterRunTmpDir } from './run-tmp-dir.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));

/**
 * Give the run its temp folder, which the test processes inherit, and build the
 * database template test files copy from (`seedTestDbFromTemplate` in db-safety.ts).
 * The template is built in a child process because vitest's `test.env` does not reach
 * this one, and importing server/config.ts here would read the host's.
 */
export default async function setup(): Promise<() => Promise<void>> {
  const leaveRunTmpDir = await enterRunTmpDir();
  const dir = mkdtempSync(path.join(os.tmpdir(), 'agent-hub-test-template-'));
  try {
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
  } catch (err) {
    await leaveRunTmpDir();
    throw err;
  }
  process.env.AGENT_HUB_TEST_DB_TEMPLATE = path.join(dir, 'agent-hub.db');
  return leaveRunTmpDir;
}
