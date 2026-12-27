import '../test/setup.js';
import { Worker } from 'worker_threads';
import { describe, expect, it } from 'vitest';
import { getDb, getStmts } from '../db.js';
import { createOrGetOpenPullRequest } from './store.js';

/** Holds the write lock from a second connection, as the WAL checkpoint worker does. */
async function holdWriteLock(dbPath: string, ms: number): Promise<Worker> {
  const worker = new Worker(
    `const { workerData, parentPort } = require('worker_threads');
     const Database = require('better-sqlite3');
     const db = new Database(workerData.dbPath);
     db.exec('BEGIN IMMEDIATE');
     parentPort.postMessage('locked');
     Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, workerData.ms);
     db.exec('COMMIT');
     db.close();`,
    { eval: true, workerData: { dbPath, ms } },
  );
  await new Promise<void>((resolve, reject) => {
    worker.once('message', () => resolve());
    worker.once('error', reject);
  });
  return worker;
}

describe('createOrGetOpenPullRequest', () => {
  it('waits for another connection to release the write lock instead of failing', async () => {
    const worker = await holdWriteLock(getDb().name, 500);
    const exited = new Promise((resolve) => worker.once('exit', resolve));
    try {
      const { row, created } = createOrGetOpenPullRequest(getStmts(), {
        projectId: 'write-lock-project',
        title: 'Locked',
        body: '',
        headBranch: 'feature/locked',
        baseBranch: 'main',
        headSha: 'a'.repeat(40),
        author: 'user-1',
      });
      expect(created).toBe(true);
      expect(row.number).toBe(1);
    } finally {
      await exited;
    }
  });
});
