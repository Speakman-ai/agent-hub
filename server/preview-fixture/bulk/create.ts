/**
 * Run before the server in docker-compose.preview.yml. The server opens its
 * database as soon as its code loads, so this cannot be a step of its start.
 */
import { assertOwnDataDir } from '../../hub-data-owner.js';
import { previewBulkEnabled } from '../readiness.js';
import { createBulkHub } from './create-hub.js';

const dataDir = process.env.AGENT_HUB_DATA_DIR;
if (!dataDir || !previewBulkEnabled()) {
  console.error(
    '[preview-bulk] needs AGENT_HUB_DATA_DIR, AGENT_HUB_PREVIEW_FIXTURE=1 and AGENT_HUB_PREVIEW_BULK=1',
  );
  process.exit(1);
}
try {
  assertOwnDataDir(dataDir);
  const started = Date.now();
  const made = createBulkHub({ dataDir });
  if (!made) {
    console.log('[preview-bulk] there is a database already; kept as it is');
  } else {
    const rows = Object.values(made.counts).reduce((sum, n) => sum + n, 0);
    console.log(
      `[preview-bulk] ${rows} rows in ${Date.now() - started} ms: ${JSON.stringify(made.counts)}`,
    );
    if (made.skipped.length > 0) {
      console.warn(
        `[preview-bulk] not in the released schema, left out: ${made.skipped.join(', ')}`,
      );
    }
  }
} catch (err) {
  console.error(`[preview-bulk] ${(err as Error).message}`);
  process.exit(1);
}
