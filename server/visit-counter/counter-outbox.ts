/**
 * The counts on the edge's disk, until the Hub has them. `state.json` is the counter's
 * own. `batch.json` is what goes to the Hub next: `edge-visits.sh` sends it and deletes
 * it once the Hub has it. There is at most one; while the Hub is away the counts behind
 * it add up by day, so a long outage takes no more room than its days.
 *
 * A batch keeps its id however often it is sent, also when it is written again after a
 * crash, and the Hub counts an id once.
 */
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { Counts, VisitCounter } from './visit-counter.js';
import type { VisitBatch } from './visit-wire.js';

/** How often a batch is made. The Hub's figures are about this old. */
export const BATCH_EVERY_MS = 5 * 60_000;

interface State {
  waiting: Counts;
  /** The last batch, until it is known to be gone. */
  batch: VisitBatch | null;
}

export function createOutbox(dir: string, counter: VisitCounter) {
  const batchFile = path.join(dir, 'batch.json');
  const stateFile = path.join(dir, 'state.json');
  const write = (file: string, value: unknown) => {
    writeFileSync(`${file}.new`, JSON.stringify(value), { mode: 0o600 });
    renameSync(`${file}.new`, file);
  };

  let batch: VisitBatch | null = null;
  /** `batch.json` was written, so once it is missing the Hub has it. */
  let handedOver = false;
  let madeAt = -Infinity;
  if (existsSync(stateFile)) {
    const state = JSON.parse(readFileSync(stateFile, 'utf8')) as State;
    counter.restore(state.waiting);
    batch = state.batch;
    // It was sent, or never written. Only the Hub can tell.
    if (batch && !existsSync(batchFile)) write(batchFile, batch);
    handedOver = batch !== null;
  }
  const save = () => write(stateFile, { waiting: counter.waiting(), batch } satisfies State);

  return {
    save,
    /** Every minute. Throws when the disk fails; the next call goes on from there. */
    tick(now: number): void {
      if (batch && handedOver && !existsSync(batchFile)) batch = null;
      if (!batch && now - madeAt >= BATCH_EVERY_MS) {
        madeAt = now;
        // Also without counts: it tells the Hub that counting goes on.
        batch = { id: randomUUID(), ...counter.take() };
        handedOver = false;
      }
      // First, or a crash in between would count the batch again under another id.
      save();
      if (batch && !handedOver) {
        write(batchFile, batch);
        handedOver = true;
      }
    },
  };
}
