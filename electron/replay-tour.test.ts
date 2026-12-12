import { readFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { describe, expect, it, vi } from 'vitest';
import {
  REPLAY_GIVE_UP_MS,
  REPLAY_RETRY_MS,
  REPLAY_TOUR_EVENT,
  REPLAY_TOUR_READY_FLAG,
  replayTourInWindow,
  replayTourScript,
} from './replay-tour.js';

const here = path.dirname(fileURLToPath(import.meta.url));

/** A window whose page runs the script for real against a fake `window`. */
function fakeWindow() {
  const page: Record<string, unknown> & { dispatched: string[]; details: unknown[] } = {
    dispatched: [],
    details: [],
  };
  const run = (code: string) =>
    new Function('window', 'CustomEvent', `return ${code}`)(
      {
        get [REPLAY_TOUR_READY_FLAG]() {
          return page[REPLAY_TOUR_READY_FLAG];
        },
        dispatchEvent: (e: { type: string; detail: unknown }) => {
          page.details.push(e.detail);
          return page.dispatched.push(e.type);
        },
      },
      class {
        constructor(
          public type: string,
          public init: { detail?: unknown } = {},
        ) {}
        get detail() {
          return this.init.detail;
        }
      },
    );
  const win = {
    isDestroyed: () => false,
    isMinimized: () => true,
    restore: vi.fn(),
    show: vi.fn(),
    focus: vi.fn(),
    webContents: { executeJavaScript: vi.fn(async (code: string) => run(code)) },
  };
  return { win, page };
}

async function settle() {
  for (let i = 0; i < 5; i++) await Promise.resolve();
}

describe('replayTourInWindow', () => {
  it('raises the window and replays at once in a page that listens', async () => {
    const { win, page } = fakeWindow();
    page[REPLAY_TOUR_READY_FLAG] = true;
    const timers: Array<() => void> = [];
    replayTourInWindow(win, (fn) => timers.push(fn));
    await settle();
    expect(win.restore).toHaveBeenCalled();
    expect(win.focus).toHaveBeenCalled();
    expect(page.dispatched).toEqual([REPLAY_TOUR_EVENT]);
    // No tour named: the page replays the tour of the surface it shows.
    expect(page.details).toEqual([{}]);
    expect(timers).toHaveLength(0);
  });

  it('keeps trying in a window just created until the app listens, then replays once', async () => {
    const { win, page } = fakeWindow();
    const timers: Array<() => void> = [];
    replayTourInWindow(win, (fn, ms) => {
      expect(ms).toBe(REPLAY_RETRY_MS);
      timers.push(fn);
    });
    await settle();
    expect(page.dispatched).toEqual([]);
    timers.shift()!();
    await settle();
    expect(page.dispatched).toEqual([]);
    page[REPLAY_TOUR_READY_FLAG] = true;
    timers.shift()!();
    await settle();
    expect(page.dispatched).toEqual([REPLAY_TOUR_EVENT]);
    expect(timers).toHaveLength(0);
  });

  it('gives up on a page that never mounts the app', async () => {
    const { win } = fakeWindow();
    const timers: Array<() => void> = [];
    replayTourInWindow(win, (fn) => timers.push(fn));
    let attempts = 1;
    while (timers.length) {
      await settle();
      const next = timers.shift();
      if (!next) break;
      next();
      attempts += 1;
      await settle();
    }
    expect(attempts).toBeLessThanOrEqual(REPLAY_GIVE_UP_MS / REPLAY_RETRY_MS + 2);
  });

  it('uses the event and flag names the web app uses', () => {
    const client = readFileSync(path.join(here, '../client/src/tour/controller.ts'), 'utf8');
    expect(client).toContain(`REPLAY_TOUR_EVENT = '${REPLAY_TOUR_EVENT}'`);
    expect(client).toContain(`REPLAY_TOUR_READY_FLAG = '${REPLAY_TOUR_READY_FLAG}'`);
    expect(replayTourScript()).not.toContain('tourId');
    expect(replayTourScript('code-mode')).toContain('{ tourId: "code-mode" }');
  });
});
