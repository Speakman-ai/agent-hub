/** A QA run in a real database, for the QA video tests. */
import { randomUUID } from 'crypto';
import { mkdirSync, mkdtempSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { vi } from 'vitest';
import { __registerBrowserSessionForTests, type BrowserSession } from './browser.js';
import { getDb, getStmts, initDb } from './db.js';
import { addQaCase, approveQaPlan, markQaRunRunning, startQaRun } from './qa-status.js';
import type { QaScreenSize } from '../shared/utils/qaScreenSize.js';
import type { QaVideoConfig } from './qa-run-video-files.js';

export const PROJECT = 'proj';

export function openVideoTestDb(): QaVideoConfig {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'ah-qa-video-'));
  initDb(dataDir);
  return { dataDir, artifactsBucket: null, artifactsBucketRegion: null, qaVideoRetentionDays: 30 };
}

let n = 0;

/** A running QA run with its hidden session. */
export function createRunningQaRun(opts: { kind?: string; screens?: QaScreenSize[] } = {}): {
  planId: string;
  runId: string;
  sessionId: string;
  cases: string[];
} {
  const s = getStmts();
  const planId = `plan-${++n}`;
  const sessionId = `qa-session-${n}`;
  s.insertQaPlan.run(planId, PROJECT, 'Plan', '', '', null, null, null, 0, 5, null);
  if (opts.kind)
    getDb().prepare('UPDATE qa_plans SET kind = ? WHERE id = ?').run(opts.kind, planId);
  const cases = ['One', 'Two', 'Three'].map(
    (title, i) => addQaCase(planId, { title, screenSize: opts.screens?.[i] }).id,
  );
  approveQaPlan(planId, 'u');
  const runId = startQaRun(planId).run.id;
  s.createSession.run(sessionId, 'proj-qa', 'QA', 'claude-code', 'sonnet', 0, 0, 1);
  s.setQaRunSession.run(sessionId, runId);
  markQaRunRunning(runId);
  return { planId, runId, sessionId, cases };
}

/** The start of a complete WebM file of this length, as the recorder reads it. */
export function fakeWebm(durationMs: number): Buffer {
  const length = Buffer.alloc(8);
  length.writeDoubleBE(durationMs);
  return Buffer.concat([
    Buffer.from([0x1a, 0x45, 0xdf, 0xa3]),
    Buffer.alloc(40),
    Buffer.from([0x44, 0x89, 0x88]),
    length,
    Buffer.alloc(400, 7),
  ]);
}

const never = () => new Promise<never>(() => {});
export type Fault = 'hangs' | 'throws';
export const broken = (fault: Fault | undefined, what: string) =>
  fault === 'hangs' ? never() : fault ? Promise.reject(new Error(`${what} broke`)) : null;

/**
 * Playwright's screencast as far as the recorder uses it. The encoder completes
 * its own file `encodeMs` after `stop` was asked for, also when that call fails.
 */
export function fakePage(
  faults: { start?: Fault; stop?: Fault } = {},
  opts: { durationMs?: number; encodeMs?: number } = {},
) {
  const video = fakeWebm(opts.durationMs ?? 5000);
  let file: string | null = null;
  let raw = '';
  const listeners = new Map<string, () => void>();
  const page = {
    url: () => 'http://app/',
    viewportSize: () => ({ width: 1281, height: 721 }),
    on: (event: string, fn: () => void) => void listeners.set(event, fn),
    off: (event: string) => void listeners.delete(event),
    emit: (event: string) => listeners.get(event)?.(),
    starts: [] as Array<{ width: number; height: number }>,
    screencast: {
      _artifact: undefined as { _initializer: { absolutePath: string } } | undefined,
      start: vi.fn(async (o: { path: string; size: never; onFrame: () => void }) => {
        await broken(faults.start, 'start');
        if (file) throw new Error('Screencast is already started');
        file = o.path;
        // One directory for all pages, as for the pages of one browser.
        raw = path.join(path.dirname(file), 'raw', `${randomUUID()}.webm`);
        mkdirSync(path.dirname(raw), { recursive: true });
        page.screencast._artifact = { _initializer: { absolutePath: raw } };
        page.starts.push(o.size);
        o.onFrame();
      }),
      stop: vi.fn(async () => {
        if (!file) return;
        await new Promise((resolve) => setTimeout(resolve, opts.encodeMs ?? 0));
        if (opts.encodeMs !== undefined) writeFileSync(raw, video);
        await broken(faults.stop, 'stop');
        mkdirSync(path.dirname(file), { recursive: true });
        writeFileSync(file, video);
        file = null;
      }),
    },
  };
  return page;
}

export function openFakeBrowser(id: string, page: ReturnType<typeof fakePage>) {
  const session = { id, page, createdAt: 0, timeoutMs: 1000, close: async () => {} };
  __registerBrowserSessionForTests(session as unknown as BrowserSession);
  return session;
}
