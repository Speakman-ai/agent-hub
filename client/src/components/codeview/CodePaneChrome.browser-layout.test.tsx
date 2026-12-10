import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { render } from '@testing-library/react';
import { chromium, type Browser } from '@playwright/test';
import { readFileSync } from 'node:fs';
import postcss from 'postcss';
import tailwindcss from 'tailwindcss';
import loadConfig from 'tailwindcss/loadConfig';
import { codeModeChromeCss } from '@shared/codeModeChrome';
import { codeModeLayout, flowBarHeight, offsetLayout } from '../../../../electron/code-mode-layout';
import CodeViewFrame from './CodeViewFrame';
import type { CodeViewController } from './useCodeView';

vi.mock('./useCodeViewSession', () => ({
  useCodeViewSession: () => ({ status: null, retry: vi.fn() }),
}));
let browser: Browser;
let css: string;
beforeAll(async () => {
  browser = await chromium.launch({ headless: true });
  css = (
    await postcss([tailwindcss(loadConfig(`${process.cwd()}/tailwind.config.js`))]).process(
      '@tailwind base; @tailwind components; @tailwind utilities;',
      { from: undefined },
    )
  ).css;
  css += codeModeChromeCss();
}, 30_000);
afterAll(async () => browser?.close());

it.each(['left', 'right'] as const)(
  'aligns Code tabs and a single seam with chat on the %s',
  async (side) => {
    const controller = {
      api: null,
      onScreen: true,
      session: null,
      layout: { side, width: 380, collapsed: false },
      column: { tab: 'chat' },
      updateLayout: vi.fn(),
    } as unknown as CodeViewController;
    const view = render(
      <CodeViewFrame controller={controller} epic={{}} onOpenView={vi.fn()}>
        <div className="code-pane-state">
          <p>Loading conversation</p>
        </div>
      </CodeViewFrame>,
    );
    const page = await browser.newPage();
    try {
      await page.setContent(
        `<style>${css}</style><main style="display:flex;height:600px">${view.container.innerHTML}</main>`,
      );
      const tab = page.getByRole('tab', { name: 'Chat', exact: true });
      expect((await tab.boundingBox())!.height).toBe(35);
      expect(await tab.evaluate((el) => getComputedStyle(el).boxShadow)).toBe(
        'rgb(56, 189, 248) 0px -2px 0px 0px inset',
      );
      expect(await tab.evaluate((el) => getComputedStyle(el).fontSize)).toBe('13px');
      const slot = (await page.getByTestId('code-view-workbench').boundingBox())!;
      const chat = (await page.getByTestId('code-view-chat-column').boundingBox())!;
      const seam = (await page.getByTestId('code-view-divider').boundingBox())!;
      expect(seam.width).toBe(1);
      const [first, last] = side === 'left' ? [chat, slot] : [slot, chat];
      expect(first.x + first.width).toBe(seam.x);
      expect(seam.x + seam.width).toBe(last.x);
      // Removing the switch makes the same content use its original web styling.
      await page
        .getByTestId('code-view')
        .evaluate((el) => el.classList.remove('code-view-surface'));
      expect(await tab.evaluate((el) => getComputedStyle(el).boxShadow)).toBe('none');
    } finally {
      view.unmount();
      await page.close();
    }
  },
);

it('keeps shell chrome and native page bounds aligned for recording and long prompts', async () => {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  try {
    await page.evaluate(() => {
      Object.assign(window, {
        codeModeShell: new Proxy(
          {},
          {
            get: (_, key: string) =>
              key.startsWith('on')
                ? (callback: (value: unknown) => void) =>
                    window.addEventListener(key, (event) => callback((event as CustomEvent).detail))
                : () => {},
          },
        ),
      });
    });
    await page.setContent(
      readFileSync(`${process.cwd()}/../electron/code-mode-shell.html`, 'utf8'),
    );
    // The Browser editor tab as a full group and as the lower half of a split.
    const placements = {
      group: { x: 680, y: 35, width: 760, height: 865 },
      split: { x: 0, y: 540, width: 1440, height: 360 },
    };
    for (const [name, rect] of Object.entries(placements)) {
      for (const count of [0, 2, 6]) {
        const flow = {
          state: count ? 'idle' : 'recording',
          steps: [],
          message: null,
          prompt: count
            ? {
                runId: `${name}-${count}`,
                flow: 'Sign in',
                fields: Array.from({ length: count }, (_, i) => ({
                  name: `f${i}`,
                  label: `Field ${i}`,
                })),
              }
            : null,
        };
        // The shell page is raised over the tab, so main sends the layout relative to it.
        const layout = offsetLayout(
          codeModeLayout(
            { width: 1440, height: 900 },
            { rect, chromeExtra: flowBarHeight(flow), problems: true },
          ),
          rect,
        );
        await page.evaluate(
          ({ layout, flow }) => {
            const send = (name: string, detail: unknown) =>
              window.dispatchEvent(new CustomEvent(name, { detail }));
            send('onLayout', {
              ...layout,
              panelWidth: 0,
              divider: 1,
              collapsed: true,
              focused: 'browser',
            });
            send('onBrowser', {
              activeId: 1,
              tabs: [
                {
                  id: 1,
                  title: 'Dev server',
                  url: 'http://localhost:3000',
                  crashed: { reason: 'crashed', exitCode: 1 },
                },
              ],
              flow,
            });
            send('onProblems', {
              open: true,
              filter: 'all',
              rows: [],
              counts: { errors: 0, warnings: 0, requests: 0 },
              badge: 0,
            });
          },
          { layout, flow },
        );
        expect((await page.locator('#browser-tabs-row').boundingBox())!.height).toBe(35);
        expect((await page.locator('#browser-bar').boundingBox())!.height).toBe(35);
        expect((await page.locator('#browser-content').boundingBox())!.y).toBe(
          layout.browser!.content.y,
        );
        expect((await page.locator('#browser-problems').boundingBox())!.y).toBe(
          layout.browser!.problems!.y,
        );
        expect((await page.locator('#problems-head').boundingBox())!.height).toBe(35);
        if (count) {
          const run = (await page.locator('#browser-flow-run').boundingBox())!;
          const chrome = (await page.locator('#browser-chrome').boundingBox())!;
          expect(run.y + run.height).toBeLessThanOrEqual(chrome.y + chrome.height);
          expect((await page.locator('#browser-flow-fields').boundingBox())!.height).toBe(
            Math.min(count, 4) * 35,
          );
        }
      }
    }
  } finally {
    await page.close();
  }
});
