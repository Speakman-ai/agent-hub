/**
 * The screen of a QA case in a real Chromium, through the real `browser` and
 * `preview` steps. Skipped where Chromium is not installed, unless
 * AGENT_HUB_REQUIRE_BROWSER is set.
 */
import './test/setup.js';
import { existsSync, readFileSync } from 'fs';
import { createServer, type Server } from 'http';
import type { AddressInfo } from 'net';
import type { Page } from 'playwright';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  closeAllBrowserSessions,
  getBrowserSession,
  resolveDefaultChromiumPath,
} from './browser.js';
import type { BrowserScreen } from './browser-screen.js';
import { runBrowserReActStep, type BrowserReActActionInput } from './browser-tools.js';
import { runPreviewReActStep, type PreviewRuntimeForReact } from './preview/preview-react.js';

const chromium = await resolveDefaultChromiumPath();
const installed = !!chromium && existsSync(chromium);

const TABLET: BrowserScreen = {
  name: 'tablet',
  label: 'Tablet (744x1133), touch',
  width: 744,
  height: 1133,
  deviceScaleFactor: 2,
};
const PHONE: BrowserScreen = {
  name: 'phone',
  label: 'Phone (390x844), touch',
  width: 390,
  height: 844,
  deviceScaleFactor: 3,
};

const PAGE = `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">
<body style="margin:0;height:4000px">
<div style="height:1500px">top</div>
<button id="b" style="width:200px;height:60px">Clock in</button>
<p style="width:120px"><a id="two-lines" href="/next">a link that runs over several lines of text</a></p>
<script>
  window.touchAtLoad = 'ontouchstart' in window;
  window.log = [];
  for (const t of ['touchstart', 'touchend', 'click'])
    b.addEventListener(t, (e) => log.push(e.pointerType ? t + ':' + e.pointerType : t));
</script>`;

const DEVICE = `(() => {
  const m = (q) => matchMedia(q).matches;
  return {
    width: innerWidth, height: innerHeight, scale: devicePixelRatio,
    touchPoints: navigator.maxTouchPoints, touchAtLoad: window.touchAtLoad,
    pointer: m('(pointer: coarse)') ? 'coarse' : m('(pointer: fine)') ? 'fine' : 'none',
    hover: m('(hover: hover)'), portrait: m('(orientation: portrait)'),
  };
})()`;

const DESKTOP_DEVICE = {
  width: 1280,
  height: 720,
  scale: 1,
  touchPoints: 0,
  touchAtLoad: false,
  pointer: 'fine',
  hover: true,
  portrait: false,
};
const deviceOf = (s: BrowserScreen) => ({
  width: s.width,
  height: s.height,
  scale: s.deviceScaleFactor,
  touchPoints: 5,
  touchAtLoad: true,
  pointer: 'coarse',
  hover: false,
  portrait: true,
});

function jpegSize(file: string): string {
  const bytes = readFileSync(file);
  for (let i = 2; i < bytes.length; i += 2 + bytes.readUInt16BE(i + 2)) {
    if (bytes[i + 1]! >= 0xc0 && bytes[i + 1]! <= 0xc2) {
      return `${bytes.readUInt16BE(i + 7)}x${bytes.readUInt16BE(i + 5)}`;
    }
  }
  return '';
}

describe.skipIf(!installed && !process.env.AGENT_HUB_REQUIRE_BROWSER)(
  'QA case screens in Chromium',
  () => {
    let server: Server;
    let origin = '';
    const requests: string[] = [];

    beforeAll(async () => {
      server = createServer((req, res) => {
        if (req.url !== '/favicon.ico') requests.push(`${req.method} ${req.url}`);
        res.setHeader('content-type', 'text/html');
        res.end(PAGE);
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });
    afterEach(async () => {
      await closeAllBrowserSessions();
      requests.length = 0;
    });
    afterAll(() => void server.close());

    const runtime = () =>
      ({
        getActiveBySessionId: () => ({
          id: 'g',
          status: 'ready',
          url: origin,
          port: 1,
          started_at: '',
          last_active_at: '',
        }),
        getLogTail: () => [],
        touchPreview: () => {},
        serverReachableUrlForPort: () => origin,
      }) as unknown as PreviewRuntimeForReact;

    type Step = (
      input: BrowserReActActionInput & { route?: string },
      screen: BrowserScreen | null,
    ) => ReturnType<typeof runBrowserReActStep>;
    const surfaces: Array<{ name: string; id: string; step: Step }> = [
      {
        name: 'preview',
        id: 'preview:s1',
        step: (input, screen) =>
          runPreviewReActStep('s1', input, { runtime: runtime(), launchOpts: { screen } }),
      },
      {
        name: 'browser',
        id: 's1',
        step: ({ route, ...input }, screen) =>
          runBrowserReActStep(
            's1',
            { ...input, ...(route ? { url: origin + route } : {}) },
            { screen },
            { allowOrigins: [origin] },
          ),
      },
    ];

    describe.each(surfaces)('$name tool', ({ id, step }) => {
      const page = () => getBrowserSession(id)!.page as Page;
      const device = () => page().evaluate(DEVICE);
      const shot = async (screen: BrowserScreen | null) => {
        const r = await step({ op: 'screenshot' }, screen);
        expect(r.hostExit).toBe(0);
        return jpegSize(/"savedPath": "([^"]+)"/.exec(r.markdown)![1]!);
      };

      it('gives each step its screen and the default back', async () => {
        const first = await step({ op: 'navigate', route: '/jobs?day=1#open' }, null);
        expect(first.hostExit).toBe(0);
        expect(first.markdown).not.toContain('Screen:');
        expect(await device()).toEqual(DESKTOP_DEVICE);
        await page().evaluate(`sessionStorage.token = 'signed-in'; document.cookie = 'sid=1'`);
        expect(await shot(null)).toBe('1280x720');
        const same = page();
        requests.length = 0;

        // The first step of a tablet case, which does not open a page itself.
        const second = await step({ op: 'read_page' }, TABLET);
        expect(second.hostExit).toBe(0);
        expect(second.markdown).toContain('Screen: Tablet (744x1133), touch');
        expect(requests).toEqual(['GET /jobs?day=1']);
        expect(page()).toBe(same);
        expect(page().url()).toBe(`${origin}/jobs?day=1#open`);
        expect(await device()).toEqual(deviceOf(TABLET));
        expect(await page().evaluate(`[sessionStorage.token, document.cookie]`)).toEqual([
          'signed-in',
          'sid=1',
        ]);
        expect(await shot(TABLET)).toBe('1488x2266');
        expect(await device()).toEqual(deviceOf(TABLET));
        // Nothing is loaded again while the size stays.
        expect(requests).toHaveLength(1);

        await step({ op: 'navigate', route: '/' }, PHONE);
        expect(await device()).toEqual(deviceOf(PHONE));
        expect(await shot(PHONE)).toBe('1170x2532');

        const last = await step({ op: 'navigate', route: '/' }, null);
        expect(last.markdown).toContain("Screen: back to the browser's default size");
        expect(await device()).toEqual(DESKTOP_DEVICE);
        expect(await shot(null)).toBe('1280x720');
        expect(page().viewportSize()).toEqual({ width: 1280, height: 720 });
      }, 60_000);

      it('loads a new document when the next case differs only in the hash', async () => {
        await step({ op: 'navigate', route: '/app#desktop' }, null);
        for (const [route, screen] of [
          ['/app#tablet', TABLET],
          ['/app#desktop', null],
        ] as const) {
          requests.length = 0;
          const r = await step({ op: 'navigate', route }, screen);
          expect(r.hostExit).toBe(0);
          expect(page().url()).toBe(origin + route);
          expect(requests).toEqual(['GET /app']);
          expect(await device()).toEqual(screen ? deviceOf(screen) : DESKTOP_DEVICE);
        }
        // At the same size it stays the app's own navigation.
        requests.length = 0;
        await step({ op: 'navigate', route: '/app#other' }, null);
        expect(requests).toEqual([]);
      }, 60_000);

      it('opens the browser at the size of the first case', async () => {
        const r = await step({ op: 'navigate', route: '/' }, TABLET);
        expect(r.markdown).toContain('Screen: Tablet');
        expect(requests.filter((x) => x === 'GET /')).toHaveLength(1);
        expect(await device()).toEqual(deviceOf(TABLET));
      }, 60_000);

      it('touches on a touch screen and clicks on the default one', async () => {
        const log = () => page().evaluate('log.splice(0)');
        await step({ op: 'navigate', route: '/' }, null);
        expect((await step({ op: 'click', target: '#b' }, null)).hostExit).toBe(0);
        expect(await log()).toEqual(['click:mouse']);

        await step({ op: 'navigate', route: '/' }, TABLET);
        for (const target of ['#b', 'Clock in']) {
          expect((await step({ op: 'click', target }, TABLET)).hostExit).toBe(0);
          expect(await log()).toEqual(['touchstart', 'touchend', 'click:touch']);
        }
        // The page it opens is there when the step ends.
        const link = await step({ op: 'click', target: '#two-lines' }, TABLET);
        expect(link.hostExit).toBe(0);
        expect(link.markdown).toContain(`URL: ${origin}/next`);
        expect(await device()).toEqual(deviceOf(TABLET));
      }, 60_000);
    });
  },
);
