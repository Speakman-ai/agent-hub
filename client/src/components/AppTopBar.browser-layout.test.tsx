import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { render } from '@testing-library/react';
import { chromium, type Browser } from '@playwright/test';
import postcss from 'postcss';
import tailwindcss from 'tailwindcss';
import loadConfig from 'tailwindcss/loadConfig';
import AppTopBar from './AppTopBar';
import WebDiffView from './codeview/WebDiffView';

// A long name in a fixed stand-in, so the switcher's real width rules apply.
vi.mock('./ProjectSwitcher', () => ({
  default: () => (
    <button type="button" className="flex w-full min-w-0 items-center">
      <span className="truncate">A very long project name for a phone screen</span>
    </button>
  ),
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

type Box = { x: number; y: number; width: number; height: number };
const right = (b: Box) => b.x + b.width;

describe('web top bar on narrow screens', () => {
  it.each([360, 390, 640, 768, 1024])('keeps every control apart at %ipx', async (width) => {
    const view = render(
      <AppTopBar
        projects={[{ id: 'p', name: 'A very long project name for a phone screen' }]}
        activeProjectId="p"
        onSelectProject={vi.fn()}
        sessions={[
          {
            id: 's',
            name: 'A very long selected session name that would push into the view switch',
          },
        ]}
        activeSessionId="s"
        onSelectSession={vi.fn()}
        view="chat"
        onViewChange={vi.fn()}
        moreGroups={[]}
        isDestinationActive={() => false}
        onOpenDestination={vi.fn()}
        onOpenSettings={vi.fn()}
        onToggleSidebar={vi.fn()}
      />,
    );
    const page = await browser.newPage();
    try {
      await page.setViewportSize({ width, height: 700 });
      await page.setContent(`<style>${css}</style>${view.container.innerHTML}`);
      const project = (await page.getByTestId('topbar-project-switcher').boundingBox())!;
      const toggle = (await page.getByRole('group', { name: 'Project view' }).boundingBox())!;
      const more = (await page.getByRole('button', { name: 'More' }).boundingBox())!;
      const settings = (await page.getByRole('button', { name: 'Settings' }).boundingBox())!;
      expect(right(project)).toBeLessThanOrEqual(toggle.x);
      // The session picker shows from 640px; with a long name it stays in its slot.
      const session = page.getByRole('button', { name: 'Switch session' });
      if (await session.isVisible()) {
        const box = (await session.boundingBox())!;
        expect(box.x).toBeGreaterThanOrEqual(right(project));
        expect(right(box)).toBeLessThanOrEqual(toggle.x);
        expect(box.width).toBeLessThanOrEqual(256);
      }
      expect(right(toggle)).toBeLessThanOrEqual(more.x);
      expect(right(settings)).toBeLessThanOrEqual(width);
      expect(project.width).toBeGreaterThan(40);
      const bar = (await page.getByTestId('app-topbar').boundingBox())!;
      expect(bar.height).toBe(44);
    } finally {
      view.unmount();
      await page.close();
    }
  });
});

describe('browser Code view below the lg breakpoint', () => {
  it('shows the changes rail and diff filling the session area at 768px', async () => {
    const view = render(
      <div className="flex h-[600px]">
        <WebDiffView sessionId="s" onClose={vi.fn()} />
      </div>,
    );
    const page = await browser.newPage();
    try {
      await page.setViewportSize({ width: 768, height: 700 });
      await page.setContent(`<style>${css}</style>${view.container.innerHTML}`);
      const pane = await page.getByTestId('web-code-view').boundingBox();
      expect(pane?.width).toBe(768);
      const rail = (await page.getByTestId('web-code-rail').boundingBox())!;
      expect(rail.width).toBe(288);
      expect(await page.getByRole('button', { name: 'Back to chat' }).isVisible()).toBe(true);
    } finally {
      view.unmount();
      await page.close();
    }
  });
});
