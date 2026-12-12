import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { render } from '@testing-library/react';
import { chromium, type Browser } from '@playwright/test';
import postcss from 'postcss';
import tailwindcss from 'tailwindcss';
import loadConfig from 'tailwindcss/loadConfig';
import { layout } from '@shared/designTokens';
import AppTopBar from './AppTopBar';
import { topBarActionsQuery } from '../utils/topBarActions';
import TopBarStatusActions from './TopBarStatusActions';
import WebDiffView from './codeview/WebDiffView';

// A long name in a fixed stand-in, so the switcher's real width rules apply.
// Bug reporting on, so the widest set of actions renders.
vi.mock('../utils/bugReport', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../utils/bugReport')>()),
  BUG_REPORT_ENABLED: true,
}));

vi.mock('./ProjectSwitcher', () => ({
  default: () => (
    <button type="button" className="flex w-full min-w-0 items-center">
      <span className="truncate">A very long project name for a phone screen</span>
    </button>
  ),
}));

const originalElectronAPI = window.electronAPI;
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

const actionsMinWidth = (desktop: boolean) =>
  Number(/min-width: (\d+)px/.exec(topBarActionsQuery(desktop))![1]);

const SURFACES = [
  ...[360, 390, 640, 768, 1024].map((width) => ({ surface: 'web', width, platform: null })),
  // Desktop windows can be 800px wide; Windows reserves its caption buttons on the right.
  ...[800, 1023, 1024, 1280].map((width) => ({ surface: 'win32', width, platform: 'win32' })),
  ...[800, 1024].map((width) => ({ surface: 'darwin', width, platform: 'darwin' })),
] as const;

describe('top bar on narrow screens and windows', () => {
  afterEach(() => {
    window.electronAPI = originalElectronAPI;
  });

  it.each(SURFACES)(
    'keeps every control apart: $surface at $width px',
    async ({ width, platform }) => {
      const desktop = platform !== null;
      if (platform) {
        window.electronAPI = { isElectron: true, platform, titleBarOverlay: true } as any;
      }
      const view = render(
        <AppTopBar
          desktop={desktop}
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
          onOpenSettings={vi.fn()}
          onToggleSidebar={vi.fn()}
          onOpenHub={vi.fn()}
          actions={
            <TopBarStatusActions
              connected
              reconnecting={false}
              projects={[]}
              onOpenNotificationTarget={vi.fn()}
              onOpenNotificationSettings={vi.fn()}
            />
          }
        />,
      );
      const page = await browser.newPage();
      try {
        await page.setViewportSize({ width, height: 700 });
        await page.setContent(`<style>${css}</style>${view.container.innerHTML}`);
        const project = (await page.getByTestId('topbar-project-switcher').boundingBox())!;
        const toggle = (await page.getByRole('group', { name: 'Project view' }).boundingBox())!;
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
        const actions = page.getByTestId('topbar-actions');
        // Too narrow: status, inbox and bug report stay in the sidebar instead.
        const fits = width >= actionsMinWidth(desktop);
        expect(await actions.isVisible()).toBe(fits);
        if (fits) {
          const box = (await actions.boundingBox())!;
          const status = (await page.getByTestId('topbar-connection-status').boundingBox())!;
          expect(status.width).toBeGreaterThan(8);
          expect(status.x).toBeGreaterThanOrEqual(box.x);
          expect(right(toggle)).toBeLessThanOrEqual(box.x);
          expect(right(box)).toBeLessThanOrEqual(settings.x);
          for (const name of ['Notifications', 'Report a bug']) {
            expect(await page.getByRole('button', { name }).isVisible()).toBe(true);
          }
        }
        expect(right(toggle)).toBeLessThanOrEqual(settings.x);
        expect(right(settings)).toBeLessThanOrEqual(width);
        expect(project.width).toBeGreaterThan(40);
        const bar = (await page.getByTestId('app-topbar').boundingBox())!;
        expect(bar.height).toBe(desktop ? layout.titleBar : 44);
      } finally {
        view.unmount();
        await page.close();
      }
    },
  );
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
