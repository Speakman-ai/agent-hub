import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { fireEvent, render, waitFor } from '@testing-library/react';
import { chromium, type Browser } from '@playwright/test';
import postcss from 'postcss';
import tailwindcss from 'tailwindcss';
import loadConfig from 'tailwindcss/loadConfig';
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
}, 30_000);
afterAll(async () => {
  await browser?.close();
});

it('fits completed shell, editor and browser stills through later resizing and movement', async () => {
  const measure = vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue({
    x: 220,
    y: 40,
    left: 220,
    top: 40,
    width: 800,
    height: 600,
  } as DOMRect);
  const snapshot = vi.fn(async () => [
    { x: 220, y: 40, width: 800, height: 600, dataUrl: 'data:image/png;base64,AA==' },
    { x: 220, y: 40, width: 480, height: 600, dataUrl: 'data:image/png;base64,AA==' },
    { x: 700, y: 40, width: 320, height: 600, dataUrl: 'data:image/png;base64,AA==' },
  ]);
  const setOverlayHidden = vi.fn(async () => {});
  const controller = {
    api: { snapshot, setRect: vi.fn(), setOverlayHidden },
    onScreen: true,
    session: null,
    layout: { side: 'right', width: 380, collapsed: false },
    column: { tab: 'chat' },
    updateLayout: vi.fn(),
  } as unknown as CodeViewController;
  const view = render(
    <CodeViewFrame controller={controller} epic={{}} onOpenView={vi.fn()}>
      Chat
    </CodeViewFrame>,
  );
  const page = await browser.newPage();
  try {
    fireEvent.pointerDown(view.getByTestId('code-view-divider'), { button: 0, pointerId: 1 });
    await waitFor(() => expect(setOverlayHidden).toHaveBeenCalledWith(true));
    expect(view.container.querySelectorAll('img')).toHaveLength(3);
    // Keep exactly the captured DOM. Resize its real flex layout in Chromium
    // without recapturing or replacing the images after each movement.
    await page.setContent(
      `<style>${css}</style><main style="display:flex;height:600px">${view.container.innerHTML}</main>`,
    );
    for (const [width, chatWidth, left, height] of [
      [1185, 380, false, 600],
      [1500, 300, false, 720],
      [1400, 480, true, 480],
    ] as const) {
      await page.setViewportSize({ width, height: 800 });
      await page.locator('main').evaluate((el, height) => {
        el.style.height = `${height}px`;
      }, height);
      await page.getByTestId('code-view-chat-column').evaluate(
        (el, { chatWidth, left }) => {
          el.style.width = `${chatWidth}px`;
          el.style.order = left ? '0' : '2';
        },
        { chatWidth, left },
      );
      await page.getByTestId('code-view-workbench').evaluate((el, left) => {
        el.style.order = left ? '2' : '0';
      }, left);
      const slot = (await page.getByTestId('code-view-workbench').boundingBox())!;
      const images = page.getByTestId('code-view-workbench').locator('img');
      for (const [index, offset, fraction] of [
        [0, 0, 1],
        [1, 0, 0.6],
        [2, 0.6, 0.4],
      ]) {
        const box = (await images.nth(index).boundingBox())!;
        expect(box.x).toBeCloseTo(slot.x + slot.width * offset, 1);
        expect(box.y).toBeCloseTo(slot.y, 1);
        expect(box.width).toBeCloseTo(slot.width * fraction, 1);
        expect(box.height).toBeCloseTo(slot.height, 1);
      }
    }
    expect(snapshot).toHaveBeenCalledTimes(1);
  } finally {
    view.unmount();
    measure.mockRestore();
    await page.close();
  }
});
