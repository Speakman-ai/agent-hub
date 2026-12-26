/**
 * A QA run recorded with the real browser module in a real Chromium, then
 * played back from the real route in another page: the file has the right
 * length, can be seeked, and shows an event at its stored time. Skipped where
 * Chromium or Playwright's ffmpeg is not installed, unless
 * AGENT_HUB_REQUIRE_BROWSER is set.
 */
import './test/setup.js';
import express from 'express';
import { existsSync, readdirSync } from 'fs';
import type { AddressInfo } from 'net';
import path from 'path';
import type { Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  closeAllBrowserSessions,
  closeBrowserSession,
  incrementBrowserToolOpEntered,
  launchBrowserSession,
  notifyBrowserToolOpEnded,
  resolveDefaultChromiumPath,
} from './browser.js';
import { attachBrowserScreencastViewer } from './browser-screencast.js';
import { currentDbHandle } from './db.js';
import {
  __resetQaRunVideoForTests,
  __waitForQaRunVideosForTests,
  installQaRunVideo,
  noteQaVerdict,
} from './qa-run-video.js';
import { listVideoParts } from './qa-run-video-store.js';
import { cancelQaRun } from './qa-status.js';
import { createRunningQaRun, openVideoTestDb, PROJECT } from './qa-run-video.testkit.js';
import createQaRunVideoRoutes from './routes/qa-run-video.js';
import type { QaRunVideo } from '../shared/utils/qaRunVideo.js';
import type { Project, RouteDeps } from './types.js';

const chromium = await resolveDefaultChromiumPath();
const required = !!process.env.AGENT_HUB_REQUIRE_BROWSER;
const installed =
  !!chromium &&
  existsSync(chromium) &&
  readdirSync(path.resolve(chromium, '../../..')).some((d) => d.startsWith('ffmpeg'));

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function jpegWidth(base64: string): number {
  const bytes = Buffer.from(base64, 'base64');
  for (let i = 2; i < bytes.length; i += 2 + bytes.readUInt16BE(i + 2)) {
    if (bytes[i + 1]! >= 0xc0 && bytes[i + 1]! <= 0xc2) return bytes.readUInt16BE(i + 7);
  }
  return 0;
}

/** One agent step on the browser. */
async function step<T>(id: string, fn: () => Promise<T>): Promise<T> {
  incrementBrowserToolOpEntered(id);
  try {
    return await fn();
  } finally {
    notifyBrowserToolOpEnded(id);
  }
}

describe.skipIf(!installed && !required)('QA run video in Chromium', () => {
  const config = openVideoTestDb();
  let base = '';
  let server: ReturnType<ReturnType<typeof express>['listen']>;

  beforeAll(async () => {
    const app = express();
    app.use(
      createQaRunVideoRoutes({
        findProject: () => ({ id: PROJECT }) as Project,
        config,
      } as unknown as RouteDeps),
    );
    app.get('/player', (_req, res) => void res.type('html').send('<p>player</p>'));
    server = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    installQaRunVideo({ config, broadcast: vi.fn(), limits: { tickMs: 500, quietMs: 1000 } });
  });

  afterAll(async () => {
    await closeAllBrowserSessions();
    __resetQaRunVideoForTests();
    server.close();
  });

  const readVideo = async (runId: string): Promise<QaRunVideo> => {
    await __waitForQaRunVideosForTests();
    return (await fetch(`${base}/api/projects/${PROJECT}/qa/runs/${runId}/video`)).json();
  };

  it('plays, seeks and shows an event at its stored time', async () => {
    const run = createRunningQaRun();
    const id = `preview:${run.sessionId}`;
    const page = await step(id, async () => {
      const session = await launchBrowserSession({ id });
      const p = session.page as Page;
      await p.setContent('<body style="margin:0;background:rgb(255,0,0);height:3000px"></body>');
      return p;
    });
    await sleep(600);
    const quiet = await page.screenshot();

    // Someone watches with a smaller picture meanwhile.
    const frames: number[] = [];
    const detach = attachBrowserScreencastViewer(run.sessionId, {
      id: 'viewer',
      maxWidth: 640,
      maxHeight: 360,
      onFrame: (f) => frames.push(jpegWidth(f.data)),
      onState: () => {},
    });
    await sleep(400);
    expect(await page.screenshot()).toEqual(quiet);
    expect(page.viewportSize()).toEqual({ width: 1280, height: 720 });

    // The agent thinks, then its next action turns the page blue.
    noteQaVerdict(run.runId, run.cases[0]!);
    await sleep(3500);
    await step(id, () =>
      page.evaluate(() => {
        document.body.style.background = 'rgb(0,0,255)';
      }),
    );
    await sleep(700);
    detach();
    await step(id, () =>
      page.evaluate(() => void (document.body.style.background = 'rgb(0,255,0)')),
    );
    await sleep(800);
    noteQaVerdict(run.runId, run.cases[1]!);
    // The first is a still in the page's own size.
    expect(frames.length).toBeGreaterThan(2);
    expect(new Set(frames.slice(1))).toEqual(new Set([640]));

    cancelQaRun(run.runId);
    await closeBrowserSession(id);
    const video = await readVideo(run.runId);
    expect(video).toMatchObject({ state: 'ready', reason: null });
    expect(video.parts).toHaveLength(1);
    const [part] = video.parts;
    expect(part).toMatchObject({ width: 1280, height: 720 });
    expect(video.pauses.length).toBeGreaterThan(0);
    const blueAt = video.cases.find((c) => c.caseId === run.cases[1])!.ranges[0]!.startMs;

    const player = await launchBrowserSession({ id: 'player' });
    const p = player.page as Page;
    await p.goto(`${base}/player`);
    const seen = await p.evaluate(
      async ({ url, times }) => {
        const video = document.createElement('video');
        video.muted = true;
        video.src = url;
        await new Promise((resolve, reject) => {
          video.onloadeddata = resolve;
          video.onerror = () => reject(new Error(video.error?.message));
        });
        const canvas = document.createElement('canvas');
        canvas.width = canvas.height = 4;
        const colors: number[][] = [];
        for (const t of times) {
          await new Promise((resolve) => {
            video.onseeked = resolve;
            video.currentTime = t / 1000;
          });
          const c = canvas.getContext('2d')!;
          c.drawImage(video, 600, 300, 4, 4, 0, 0, 4, 4);
          colors.push([...c.getImageData(1, 1, 1, 1).data.slice(0, 3)]);
        }
        return { duration: video.duration * 1000, colors };
      },
      // Also backwards, which needs an earlier part of the file.
      { url: part!.url, times: [blueAt + 400, blueAt - 400, video.durationMs - 100, blueAt + 400] },
    );
    expect(Math.abs(seen.duration - video.durationMs)).toBeLessThan(100);
    const main = seen.colors.map((c) => 'rgb'[c.indexOf(Math.max(...c))]);
    expect(main).toEqual(['b', 'r', 'g', 'b']);
  }, 60_000);

  it('keeps what was recorded when the browser is killed, and goes on in the next one', async () => {
    const run = createRunningQaRun();
    const id = run.sessionId;
    const first = await step(id, () => launchBrowserSession({ id }));
    await sleep(1500);
    const cdp = await (first.page as Page).context().browser()!.newBrowserCDPSession();
    void cdp.send('Browser.crash').catch(() => {});
    await sleep(500);
    await closeBrowserSession(id);
    await step(id, () => launchBrowserSession({ id }));
    await sleep(1000);
    cancelQaRun(run.runId);
    const video = await readVideo(run.runId);
    expect(video).toMatchObject({ state: 'ready', reason: null });
    expect(video.parts.map((p) => p.index)).toEqual([0, 1]);
    expect(video.parts[0]!.durationMs).toBeGreaterThan(1200);
    expect(listVideoParts(currentDbHandle(), run.runId).map((p) => p.status)).toEqual([
      'stored',
      'stored',
    ]);
  }, 60_000);
});
