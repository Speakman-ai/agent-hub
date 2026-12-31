/**
 * Whether the preview fixture has loaded. The seed runs through the Hub's own
 * REST routes, so the server is listening before the data exists; `/api/health`
 * reads this so a preview environment is not reported ready while empty.
 */
import type { SeedResult } from './seed.js';

export type PreviewFixtureState = 'off' | 'seeding' | 'ready' | 'failed';

export function previewFixtureEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.AGENT_HUB_PREVIEW_FIXTURE === '1';
}

/** Whether the preview also has the generated Hub of `bulk/`. */
export function previewBulkEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.AGENT_HUB_PREVIEW_FIXTURE === '1' && env.AGENT_HUB_PREVIEW_BULK === '1';
}

export function createPreviewFixtureReadiness(enabled: boolean) {
  let state: PreviewFixtureState = enabled ? 'seeding' : 'off';
  let settle = () => {};
  const settled = new Promise<void>((resolve) => (settle = resolve));
  return {
    state: (): PreviewFixtureState => state,
    /**
     * Runs `start` once the seed has ended, or now without a fixture. For the WAL
     * checkpoints: one holds SQLite's write lock while it copies, and a transaction
     * that reads before it writes then fails at once with "database is locked",
     * whatever the busy timeout. The seed has many of those and is not retried.
     */
    afterSeed(start: () => void): void {
      if (enabled) void settled.then(start);
      else start();
    },
    /** Follow one seed run. Never rejects; the outcome is logged and kept. */
    async track(seed: Promise<SeedResult>): Promise<void> {
      try {
        const { projectId, importStatus } = await seed;
        // Anything else means rows are missing.
        const complete = importStatus === 'completed' || importStatus === 'already_imported';
        state = complete ? 'ready' : 'failed';
        (complete ? console.log : console.error)(`[preview-fixture] ${projectId}: ${importStatus}`);
      } catch (e) {
        state = 'failed';
        console.error('[preview-fixture]', (e as Error).message);
      } finally {
        settle();
      }
    },
  };
}
