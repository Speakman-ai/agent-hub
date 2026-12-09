import { describe, it, expect, vi } from 'vitest';

// The default branch is read at the start of the scan and again right before
// persisting; the second read reports a switch to another branch.
const hostedRepoDefaultBranch = vi.fn<(id: string, dataDir?: string) => Promise<string | null>>();
vi.mock('../git-host/repo-store.js', () => ({
  hostedRepoExists: () => true,
  hostedRepoDefaultBranch: (id: string, dataDir?: string) => hostedRepoDefaultBranch(id, dataDir),
  gitHostRepoPath: (id: string) => `/tmp/${id}.git`,
}));
// main never moves.
vi.mock('../native-pr/git-read.js', () => ({ revParse: async () => 'sha-main' }));

const { runSecurityScan } = await import('./run.js');
import type { Project } from '../types.js';
import type { SecurityAuditStore } from './findings-store.js';

describe('runSecurityScan default-branch switch', () => {
  it('persists nothing when the default branch changes mid-scan, even if its tip did not move', async () => {
    hostedRepoDefaultBranch.mockResolvedValueOnce('main').mockResolvedValue('release');
    const recordScanResults = vi.fn();
    const store = {
      transaction: (fn: () => unknown) => fn(),
      recordScanResults,
      listFindings: () => [],
    } as unknown as SecurityAuditStore;
    const cardGenerator = vi.fn();
    const result = await runSecurityScan(
      {
        stmts: {} as never,
        broadcast: vi.fn(),
        advisorySource: { query: async () => [] },
        store,
        reader: { listFiles: async () => [], readFile: async () => null },
        cardGenerator: cardGenerator as never,
        dataDir: '/tmp/data',
      },
      { project: { id: 'p1', gitHost: 'agenthub' } as Project },
    );
    expect(result.dryRun).toBe(true);
    expect(recordScanResults).not.toHaveBeenCalled();
    expect(cardGenerator).not.toHaveBeenCalled();
  });
});
