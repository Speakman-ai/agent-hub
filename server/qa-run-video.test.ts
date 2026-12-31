/** The recorder with fake pages and stores. The database and the files are real. */
import './test/setup.js';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ArtifactStore } from './artifacts/artifact-store.js';
import {
  __resetBrowserRegistryForTests,
  __unregisterBrowserSessionForTests,
  incrementBrowserToolOpEntered,
  notifyBrowserSessionPageChanged,
  notifyBrowserToolOpEnded,
} from './browser.js';
import { currentDbHandle, getDb, getStmts, initDb } from './db.js';
import { deleteProjectScopedRows } from './project-owner-cascade.js';
import {
  __resetQaRunVideoForTests,
  __waitForQaRunVideosForTests,
  finishQaRunVideos,
  installQaRunVideo,
  isQaRunVideoLive,
  noteQaVerdict,
  type QaVideoLimits,
} from './qa-run-video.js';
import { qaVideoRunDir, qaVideoTmpRoot, sweepQaRunVideos } from './qa-run-video-files.js';
import {
  listVideoParts,
  qaRunVideoLink,
  readVideoRow,
  viewQaRunVideo,
} from './qa-run-video-store.js';
import {
  broken,
  createRunningQaRun,
  fakePage,
  fakeWebm,
  openFakeBrowser,
  openVideoTestDb,
  type Fault,
} from './qa-run-video.testkit.js';
import { cancelQaRun, completeQaRunIfCovered, finishQaRun, recordQaResult } from './qa-status.js';
import type { Project } from './types.js';

vi.mock('./project-members-store.js', () => ({ removeAllProjectMembers: vi.fn() }));

const config = openVideoTestDb();
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** One agent step. */
async function step(id: string, fn: () => void = () => {}) {
  incrementBrowserToolOpEntered(id);
  fn();
  // Well over the clock's resolution: a case of 0 ms has no range in the video.
  await sleep(10);
  notifyBrowserToolOpEnded(id);
}

const FAST: Partial<QaVideoLimits> = {
  startMs: 40,
  stopMs: 40,
  recoverMs: 0,
  closeMs: 60,
  tickMs: 10_000,
};
const broadcast = vi.fn();
const install = (
  opts: { limits?: Partial<QaVideoLimits>; store?: ArtifactStore; uploadTimeoutMs?: number } = {},
) =>
  installQaRunVideo({
    config,
    broadcast,
    uploadRetryMs: [5],
    ...opts,
    limits: { ...FAST, ...opts.limits },
  });

const view = (runId: string) =>
  viewQaRunVideo(currentDbHandle(), currentDbHandle().stmts.getQaRun.get(runId)!, {
    retentionDays: 30,
    partUrl: (i) => `/part/${i}`,
    urlsExpireAt: null,
  });
const statesSent = (runId: string) =>
  broadcast.mock.calls
    .map(([e]) => e)
    .filter((e) => e.runId === runId)
    .map((e) => e.videoState);

const handle = () => [{ orgId: 'o', handle: currentDbHandle(), error: null }];
const sweep = (over: Partial<Parameters<typeof sweepQaRunVideos>[0]> = {}) =>
  sweepQaRunVideos({ config, broadcast, ...over }, undefined, handle);

let warn: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  broadcast.mockClear();
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  warn.mockRestore();
  __resetQaRunVideoForTests();
  __resetBrowserRegistryForTests();
});

describe('recording a QA run', () => {
  it.each([
    ['a passing run', 'pass', 'passed'],
    ['a failing run', 'fail', 'failed'],
  ] as const)('stores one video of %s, with its case times', async (_name, verdict, status) => {
    install();
    const run = createRunningQaRun();
    const page = fakePage();
    openFakeBrowser(run.sessionId, page);
    for (const caseId of run.cases) {
      await step(run.sessionId);
      recordQaResult(run.runId, caseId, { verdict });
      noteQaVerdict(run.runId, caseId, verdict);
    }
    expect(view(run.runId).state).toBe('recording');
    expect(completeQaRunIfCovered(run.runId)?.status).toBe(status);
    await __waitForQaRunVideosForTests();

    const video = view(run.runId);
    expect(video).toMatchObject({ state: 'ready', reason: null, durationMs: 5000 });
    expect(video.parts).toMatchObject([{ index: 0, startMs: 0, url: '/part/0', width: 1280 }]);
    expect(video.cases.map((c) => c.caseId)).toEqual(run.cases);
    expect(video.cases.flatMap((c) => c.ranges.map((r) => r.verdict))).toEqual(
      run.cases.map(() => verdict),
    );
    expect(page.starts).toEqual([{ width: 1280, height: 720 }]);
    expect(statesSent(run.runId)).toEqual(['recording', 'saving', 'ready']);
    const [part] = listVideoParts(currentDbHandle(), run.runId);
    expect(existsSync(path.join(config.dataDir, 'artifacts', part!.storage_key!))).toBe(true);
    expect(existsSync(qaVideoRunDir(config, run.runId))).toBe(false);
    // It belongs to the QA session, but is not one of its artifacts.
    expect(part!.storage_key).toContain(run.sessionId);
    expect(currentDbHandle().stmts.getArtifactsBySession.all(run.sessionId)).toEqual([]);
  });

  it('keeps what there is of a run that is stopped, or finished with cases missing', async () => {
    install();
    for (const end of [cancelQaRun, finishQaRun]) {
      const run = createRunningQaRun();
      openFakeBrowser(`preview:${run.sessionId}`, fakePage());
      await step(`preview:${run.sessionId}`);
      end(run.runId);
      await __waitForQaRunVideosForTests();
      expect(view(run.runId)).toMatchObject({ state: 'ready', cases: [] });
    }
  });

  it('goes on when the page or browser is replaced, or the agent switches tools', async () => {
    install();
    const run = createRunningQaRun();
    const preview = `preview:${run.sessionId}`;
    const pages = [fakePage(), fakePage(), fakePage(), fakePage()];
    const first = openFakeBrowser(preview, pages[0]!);
    await step(preview);
    first.page = pages[1]!;
    notifyBrowserSessionPageChanged(preview);
    await step(preview);
    // The browser dies and is launched again.
    pages[1]!.emit('close');
    __unregisterBrowserSessionForTests(preview);
    openFakeBrowser(preview, pages[2]!);
    await step(preview);
    openFakeBrowser(run.sessionId, pages[3]!);
    await step(run.sessionId);
    cancelQaRun(run.runId);
    await __waitForQaRunVideosForTests();
    const video = view(run.runId);
    expect(video.parts.map((p) => [p.index, p.startMs])).toEqual([
      [0, 0],
      [1, 5000],
      [2, 10_000],
      [3, 15_000],
    ]);
    expect(pages.map((p) => p.screencast.start.mock.calls.length)).toEqual([1, 1, 1, 1]);
  });

  it('goes on with the video when the run goes on in another session', async () => {
    install();
    const run = createRunningQaRun();
    openFakeBrowser(run.sessionId, fakePage());
    await step(run.sessionId);
    noteQaVerdict(run.runId, run.cases[0]!, 'pass');
    const s = getStmts();
    const next = `${run.sessionId}-again`;
    s.createSession.run(next, 'proj-qa', 'QA', 'claude-code', 'sonnet', 0, 0, 1);
    s.setQaRunSession.run(next, run.runId);
    openFakeBrowser(next, fakePage());
    await step(next);
    noteQaVerdict(run.runId, run.cases[1]!, 'fail');
    cancelQaRun(run.runId);
    await __waitForQaRunVideosForTests();
    const video = view(run.runId);
    expect(video.parts.map((p) => p.index)).toEqual([0, 1]);
    expect(video.cases.map((c) => c.caseId)).toEqual(run.cases.slice(0, 2));
  });

  it('starts a new file when one gets long, without recording a page twice at once', async () => {
    install({ limits: { tickMs: 10, partMs: 25 } });
    const run = createRunningQaRun();
    const page = fakePage();
    openFakeBrowser(run.sessionId, page);
    await step(run.sessionId);
    await sleep(120);
    cancelQaRun(run.runId);
    await __waitForQaRunVideosForTests();
    const video = view(run.runId);
    expect(video).toMatchObject({ state: 'ready', reason: null });
    expect(video.parts.length).toBeGreaterThan(1);
  });

  it('does not take a watching person for the agent', async () => {
    install();
    const run = createRunningQaRun();
    openFakeBrowser(run.sessionId, fakePage());
    incrementBrowserToolOpEntered(run.sessionId, { viewer: true });
    await step(run.sessionId);
    await step(run.sessionId);
    notifyBrowserToolOpEnded(run.sessionId, { viewer: true });
    const { actions } = JSON.parse(readVideoRow(currentDbHandle(), run.runId)!.events);
    expect(actions).toHaveLength(2);
    expect(actions.every(([, end]: [number, number | null]) => end !== null)).toBe(true);
  });

  it('records only QA runs that are going, and not their script browser', async () => {
    install();
    const run = createRunningQaRun();
    const [other, script, late] = [fakePage(), fakePage(), fakePage()];
    openFakeBrowser('some-chat', other);
    await step('some-chat');
    openFakeBrowser(`script:${run.sessionId}`, script);
    await step(`script:${run.sessionId}`);
    cancelQaRun(run.runId);
    openFakeBrowser(run.sessionId, late);
    await step(run.sessionId);
    for (const page of [other, script, late]) {
      expect(page.screencast.start).not.toHaveBeenCalled();
    }
    expect(view(run.runId)).toMatchObject({
      state: 'none',
      reason: 'No browser was recorded in this QA run.',
    });
  });
});

describe('a finished run without a recording', () => {
  // A database of its own: no other run may have been recorded in it.
  beforeEach(() => void openVideoTestDb());
  afterEach(() => void initDb(config.dataDir));
  /** Start the Hub again on this data. An open database is not set up twice, so on a copy. */
  const restart = () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'ah-qa-video-'));
    getDb().prepare('VACUUM INTO ?').run(path.join(dir, 'agent-hub.db'));
    initDb(dir);
  };
  const videos = () => getDb().prepare('SELECT COUNT(*) FROM qa_run_videos').pluck().get();

  it('says so, also when nothing was ever recorded here', () => {
    const run = createRunningQaRun();
    cancelQaRun(run.runId);
    expect(videos()).toBe(0);
    const expected = { state: 'none', reason: 'No browser was recorded in this QA run.' };
    expect(view(run.runId)).toMatchObject(expected);
    restart();
    expect(view(run.runId)).toMatchObject(expected);
  });

  it('says nothing when it was over before runs were recorded', () => {
    const [old, going] = [createRunningQaRun(), createRunningQaRun()];
    cancelQaRun(old.runId);
    getDb().exec('ALTER TABLE qa_runs DROP COLUMN predates_video');
    restart();
    cancelQaRun(going.runId);
    expect(view(old.runId)).toMatchObject({ state: 'none', reason: null });
    expect(view(going.runId).reason).toMatch(/No browser/);
  });
});

it('links to the page that plays a run while there is a video, or will be', async () => {
  install();
  const run = createRunningQaRun();
  const link = () =>
    qaRunVideoLink(currentDbHandle(), 'https://hub.example/', 'proj', {
      planId: run.planId,
      runId: run.runId,
    });
  expect(link()).toBeNull();
  openFakeBrowser(run.sessionId, fakePage());
  await step(run.sessionId);
  const url = `https://hub.example/projects/proj/qa?plan=${run.planId}&run=${run.runId}`;
  expect(link()).toBe(url);
  cancelQaRun(run.runId);
  await __waitForQaRunVideosForTests();
  expect(link()).toBe(url);
  getDb().prepare('UPDATE qa_run_videos SET expired_at = 1 WHERE run_id = ?').run(run.runId);
  expect(link()).toBeNull();
});

describe('a recorder that breaks', () => {
  const goodStore = () => ({
    kind: 'local' as const,
    putFile: vi.fn(async () => {}),
    delete: vi.fn(async () => {}),
  });

  /** A whole run with these faults. Returns how long its steps and its end took. */
  async function runWith(
    faults: { start?: Fault; stop?: Fault },
    store?: ArtifactStore,
  ): Promise<{ runId: string; stepsMs: number; endMs: number }> {
    install({ store, uploadTimeoutMs: 30 });
    const run = createRunningQaRun();
    openFakeBrowser(run.sessionId, fakePage(faults));
    const begun = performance.now();
    for (const caseId of run.cases) {
      await step(run.sessionId);
      recordQaResult(run.runId, caseId, { verdict: 'pass' });
      noteQaVerdict(run.runId, caseId);
    }
    const stepsMs = performance.now() - begun;
    expect(completeQaRunIfCovered(run.runId)?.status).toBe('passed');
    const ending = performance.now();
    await finishQaRunVideos([run.runId, null]);
    const endMs = performance.now() - ending;
    await __waitForQaRunVideosForTests();
    return { runId: run.runId, stepsMs, endMs };
  }

  it.each(['hangs', 'throws'] as const)(
    'does not change or hold up the run when starting %s',
    async (start) => {
      const { runId, stepsMs, endMs } = await runWith({ start });
      expect(stepsMs).toBeLessThan(500);
      expect(endMs).toBeLessThan(500);
      const video = view(runId);
      expect(video).toMatchObject({ state: 'none', parts: [] });
      expect(video.reason).toMatch(/^The recording could not be made: .+\.$/);
      expect(warn).toHaveBeenCalled();
    },
  );

  it.each(['hangs', 'throws'] as const)('nor when stopping %s', async (stop) => {
    const { runId, endMs } = await runWith({ stop });
    expect(endMs).toBeLessThan(500);
    expect(view(runId)).toMatchObject({ state: 'none' });
  });

  it.each(['hangs', 'throws'] as const)(
    'nor when storing %s, and stores the file later',
    async (upload) => {
      const store = goodStore();
      store.putFile.mockImplementation(async () => void (await broken(upload, 'store')));
      const { runId, endMs } = await runWith({}, store as unknown as ArtifactStore);
      expect(endMs).toBeLessThan(500);
      expect(view(runId).state).toBe('saving');

      const working = goodStore();
      await sweep({ store: working as unknown as ArtifactStore });
      expect(working.putFile).toHaveBeenCalledOnce();
      expect(view(runId).state).toBe('ready');
      expect(statesSent(runId).at(-1)).toBe('ready');
    },
  );

  it.each([0, 1])('recovers its own file when parts overlap and stop %i fails', async (failing) => {
    install({ limits: { recoverMs: 1000 } });
    const run = createRunningQaRun();
    // Both encoder files are complete in the same directory at the same time.
    const pages = [0, 1].map((i) =>
      fakePage(i === failing ? { stop: 'throws' } : {}, {
        durationMs: 3000 + i * 1000,
        encodeMs: i === failing ? 30 : 0,
      }),
    );
    const browser = openFakeBrowser(run.sessionId, pages[0]!);
    await step(run.sessionId);
    browser.page = pages[1]!;
    await step(run.sessionId);
    cancelQaRun(run.runId);
    await __waitForQaRunVideosForTests();
    const video = view(run.runId);
    expect(video).toMatchObject({ state: 'ready', reason: null });
    expect(video.parts.map((p) => p.durationMs)).toEqual([3000, 4000]);
  });

  it('waits for a healthy upload before the environment may go', async () => {
    const store = goodStore();
    store.putFile.mockImplementation(async () => void (await sleep(20)));
    install({ store: store as unknown as ArtifactStore, limits: { closeMs: 1000 } });
    const run = createRunningQaRun();
    openFakeBrowser(run.sessionId, fakePage());
    await step(run.sessionId);
    await finishQaRunVideos([run.runId]);
    expect(listVideoParts(currentDbHandle(), run.runId).map((p) => p.status)).toEqual(['stored']);
  });

  it('leaves a page alone after a few failed starts', async () => {
    install();
    const run = createRunningQaRun();
    const page = fakePage({ start: 'throws' });
    openFakeBrowser(run.sessionId, page);
    for (let i = 0; i < 8; i++) await step(run.sessionId);
    expect(page.screencast.start).toHaveBeenCalledTimes(3);
  });

  it('survives a database that refuses its rows', async () => {
    install();
    const run = createRunningQaRun();
    openFakeBrowser(run.sessionId, fakePage());
    getDb().exec('ALTER TABLE qa_run_videos RENAME TO away');
    try {
      await step(run.sessionId);
      noteQaVerdict(run.runId, run.cases[0]!);
      expect(cancelQaRun(run.runId).status).toBe('cancelled');
      await sleep(10);
    } finally {
      getDb().exec('ALTER TABLE away RENAME TO qa_run_videos');
    }
  });
});

describe('sweepQaRunVideos', () => {
  async function storedRun() {
    install();
    const run = createRunningQaRun();
    openFakeBrowser(run.sessionId, fakePage());
    await step(run.sessionId);
    cancelQaRun(run.runId);
    await __waitForQaRunVideosForTests();
    const [part] = listVideoParts(currentDbHandle(), run.runId);
    return { ...run, file: path.join(config.dataDir, 'artifacts', part!.storage_key!) };
  }
  const age = (runId: string, days: number) =>
    getDb()
      .prepare('UPDATE qa_run_videos SET created_at = ? WHERE run_id = ?')
      .run(Date.now() - days * 86_400_000, runId);

  it('deletes a video that is too old, and says so', async () => {
    const old = await storedRun();
    age(old.runId, 29);
    await sweep();
    expect(view(old.runId).state).toBe('ready');
    age(old.runId, 31);
    await sweep({ config: { ...config, qaVideoRetentionDays: 0 } });
    expect(view(old.runId).state).toBe('ready');
    await sweep();
    expect(existsSync(old.file)).toBe(false);
    expect(view(old.runId)).toMatchObject({ state: 'expired', parts: [] });
    expect(statesSent(old.runId).at(-1)).toBe('expired');
    expect(currentDbHandle().stmts.getQaRun.get(old.runId)?.status).toBe('cancelled');
  });

  it('does not call a run without a video expired', async () => {
    install();
    const run = createRunningQaRun();
    openFakeBrowser(run.sessionId, fakePage({ start: 'throws' }));
    await step(run.sessionId);
    cancelQaRun(run.runId);
    await __waitForQaRunVideosForTests();
    age(run.runId, 31);
    await sweep();
    expect(view(run.runId)).toMatchObject({ state: 'none' });
  });

  it.each([
    [30, 29, 'saving'],
    [30, 31, 'none'],
    [0, 6, 'saving'],
    [0, 8, 'none'],
  ])('with %i days of retention, a file not stored for %i days is %s', async (days, old, state) => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const down = { kind: 'local', putFile: vi.fn().mockRejectedValue(new Error('down')) };
    const store = down as unknown as ArtifactStore;
    install({ store });
    const run = createRunningQaRun();
    openFakeBrowser(run.sessionId, fakePage());
    await step(run.sessionId);
    cancelQaRun(run.runId);
    await __waitForQaRunVideosForTests();
    age(run.runId, old);
    await sweep({ store, config: { ...config, qaVideoRetentionDays: days } });
    expect(view(run.runId).state).toBe(state);
    expect(existsSync(path.join(qaVideoRunDir(config, run.runId), 'part-0.webm'))).toBe(
      state === 'saving',
    );
  });

  it('tries again when deleting fails', async () => {
    const { runId, file } = await storedRun();
    age(runId, 31);
    const failing = { delete: vi.fn().mockRejectedValue(new Error('down')) };
    await sweep({ storeFor: () => failing as unknown as ArtifactStore });
    expect(failing.delete).toHaveBeenCalledOnce();
    expect(view(runId).state).toBe('expired');
    expect(existsSync(file)).toBe(true);
    await sweep();
    expect(existsSync(file)).toBe(false);
  });

  it('deletes the video and its rows once the plan or project is gone', async () => {
    const { runId, planId, file } = await storedRun();
    getDb().prepare('DELETE FROM qa_plans WHERE id = ?').run(planId);
    await sweep();
    expect(existsSync(file)).toBe(false);
    expect(readVideoRow(currentDbHandle(), runId)).toBeUndefined();
  });

  it.each(['while it is recorded', 'while its file is being completed'])(
    'deleting the project %s stops the recording and removes its files',
    async (when) => {
      install();
      const run = createRunningQaRun();
      const other = createRunningQaRun();
      const page = fakePage({}, { encodeMs: 20 });
      openFakeBrowser(run.sessionId, page);
      await step(run.sessionId);
      getDb()
        .prepare("UPDATE qa_plans SET project_id = 'elsewhere' WHERE id = ?")
        .run(other.planId);
      const dir = qaVideoRunDir(config, run.runId);
      expect(isQaRunVideoLive(run.runId)).toBe(true);
      expect(listVideoParts(currentDbHandle(), run.runId)).toHaveLength(1);
      if (when.includes('completed')) cancelQaRun(run.runId);

      deleteProjectScopedRows(getStmts(), { id: 'proj', agents: [] } as unknown as Project);
      await __waitForQaRunVideosForTests();
      expect(page.screencast.stop).toHaveBeenCalled();
      expect(isQaRunVideoLive(run.runId)).toBe(false);
      await sweepQaRunVideos({ config, broadcast }, isQaRunVideoLive, handle);
      expect(existsSync(dir)).toBe(false);
      expect(readVideoRow(currentDbHandle(), run.runId)).toBeUndefined();
      const stored = path.join(config.dataDir, 'artifacts', run.sessionId);
      expect(existsSync(stored) ? readdirSync(stored) : []).toEqual([]);
      expect(getStmts().getQaRun.get(other.runId)?.status).toBe('running');
    },
  );

  it('after a crash stores finished files and removes the rest', async () => {
    const parts = ['saving', 'recording', 'recording'];
    const run = createRunningQaRun();
    const dir = qaVideoRunDir(config, run.runId);
    const raw = (i: number) => path.join(dir, `raw-${i}`);
    parts.forEach((_, i) => mkdirSync(raw(i), { recursive: true }));
    getDb()
      .prepare(
        `INSERT INTO qa_run_videos (run_id, plan_id, project_id, session_id, created_at)
         VALUES (?, ?, 'proj', ?, ?)`,
      )
      .run(run.runId, run.planId, run.sessionId, Date.now());
    parts.forEach((status, i) =>
      getDb()
        .prepare(
          `INSERT INTO qa_run_video_parts (run_id, idx, status, started_at, duration_ms, width, height, raw_file, file_name)
           VALUES (?, ?, ?, ?, 3000, 1280, 720, ?, ?)`,
        )
        .run(
          run.runId,
          i,
          status,
          Date.now() + i * 5000,
          path.join(raw(i), 'x.webm'),
          `part-${i}.webm`,
        ),
    );
    writeFileSync(path.join(dir, 'part-0.webm'), fakeWebm(3000));
    // Completed by the encoder after the Hub was gone.
    writeFileSync(path.join(raw(1), 'x.webm'), fakeWebm(4000));
    // Cut off.
    writeFileSync(path.join(raw(2), 'x.webm'), Buffer.alloc(100));
    mkdirSync(path.join(qaVideoTmpRoot(config), 'no-such-run'), { recursive: true });

    // Not while the run can still go on.
    await sweep();
    expect(listVideoParts(currentDbHandle(), run.runId).map((p) => p.status)).toEqual(parts);
    expect(readdirSync(qaVideoTmpRoot(config))).not.toContain('no-such-run');

    cancelQaRun(run.runId);
    await sweep();
    const video = view(run.runId);
    expect(video).toMatchObject({ state: 'ready', durationMs: 7000 });
    expect(video.reason).toBe(
      'Part of this run is missing from the video. Agent Hub stopped while it was being recorded.',
    );
    expect(existsSync(dir)).toBe(false);
    const [first] = listVideoParts(currentDbHandle(), run.runId);
    const stored = path.join(config.dataDir, 'artifacts', first!.storage_key!);
    expect(readFileSync(stored)).toEqual(fakeWebm(3000));
  });

  it('keeps files when an organization cannot be read', async () => {
    const dir = path.join(qaVideoTmpRoot(config), 'elsewhere');
    mkdirSync(dir, { recursive: true });
    await sweepQaRunVideos({ config }, undefined, () => [
      ...handle(),
      { orgId: 'p', handle: null, error: 'locked' },
    ]);
    expect(existsSync(dir)).toBe(true);
  });
});
