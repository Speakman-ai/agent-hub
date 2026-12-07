import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { render } from '@testing-library/react';
import { chromium, type Browser } from '@playwright/test';
import postcss from 'postcss';
import tailwindcss from 'tailwindcss';
import loadConfig from 'tailwindcss/loadConfig';
import DesktopSessionTitleBar from './DesktopSessionTitleBar';
import CodeViewToggle from './SessionViewSwitch';
import FinalizeButton from '../finalize/FinalizeButton';
import AppTopBar from '../AppTopBar';

// The switcher loads group labels on mount; a fixed-width stand-in keeps the layout honest.
vi.mock('../ProjectSwitcher', () => ({
  default: () => <button type="button">A long project name</button>,
}));

const finalizeState = vi.hoisted(() => ({ running: false }));
vi.mock('../../hooks/useFinalizeRun', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../hooks/useFinalizeRun')>()),
  useFinalizeRun: () => ({
    run: finalizeState.running ? { id: 'r' } : null,
    steps: [],
    status: finalizeState.running ? 'running' : null,
  }),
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

describe('desktop title bar browser layout', () => {
  it.each(
    ['darwin', 'win32', 'linux'].flatMap((platform) =>
      [false, true].map((running) => ({ platform, running })),
    ),
  )(
    'centers the switch in the window at every supported width on $platform (running=$running)',
    async ({ platform, running }) => {
      finalizeState.running = running;
      const original = window.electronAPI;
      window.electronAPI = { isElectron: true, platform, titleBarOverlay: platform === 'win32' };
      const view = render(
        <DesktopSessionTitleBar
          session={{ name: 'A long session name', worktree_branch: 'feature/a-long-branch' }}
          projectName="A long project name"
          onRename={vi.fn()}
          viewToggle={<CodeViewToggle view="code" onChange={vi.fn()} />}
          finalizeStatus="ready_to_push"
          finalizeAction={
            <FinalizeButton
              projectId="p"
              sessionId="s"
              branchLabel="feature/work"
              variant="titlebar"
              pendingChanges={{ hasUncommitted: true }}
            />
          }
        >
          Session actions
        </DesktopSessionTitleBar>,
      );
      window.electronAPI = original;
      const page = await browser.newPage();
      try {
        await page.setContent(`<style>${css}</style>${view.container.innerHTML}`);
        for (const width of [800, 1024, 1279, 1440]) {
          await page.setViewportSize({ width, height: 600 });
          const bar = await page.getByTestId('desktop-session-titlebar').boundingBox();
          const toggle = await page.getByRole('group', { name: 'Project view' }).boundingBox();
          expect(bar?.height).toBe(40);
          expect(Math.abs(toggle!.x + toggle!.width / 2 - width / 2)).toBeLessThan(1);
          const actions = await page.getByRole('button', { name: 'Session menu' }).boundingBox();
          expect(actions!.x).toBeGreaterThan(toggle!.x + toggle!.width);
          const finalize = await page.getByTestId('finalize-button').boundingBox();
          expect(finalize!.x).toBeGreaterThan(toggle!.x + toggle!.width);
          expect(finalize!.y + finalize!.height).toBeLessThanOrEqual(40);
          expect(actions!.x + actions!.width).toBeLessThanOrEqual(
            width - (platform === 'win32' ? 150 : 12),
          );
        }
      } finally {
        view.unmount();
        await page.close();
      }
    },
  );
});

describe('app top bar browser layout in the desktop app', () => {
  it.each(['darwin', 'win32', 'linux'])(
    'is the 40px title bar with the switch centered and controls inside the insets on %s',
    async (platform) => {
      const original = window.electronAPI;
      window.electronAPI = { isElectron: true, platform, titleBarOverlay: platform === 'win32' };
      const view = render(
        <AppTopBar
          desktop
          projects={[{ id: 'p', name: 'A long project name' }]}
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
        />,
      );
      window.electronAPI = original;
      const page = await browser.newPage();
      try {
        await page.setContent(`<style>${css}</style>${view.container.innerHTML}`);
        for (const width of [800, 1024, 1440]) {
          await page.setViewportSize({ width, height: 600 });
          const bar = await page.getByTestId('app-topbar').boundingBox();
          const toggle = await page.getByRole('group', { name: 'Project view' }).boundingBox();
          expect(bar?.height).toBe(40);
          expect(Math.abs(toggle!.x + toggle!.width / 2 - width / 2)).toBeLessThan(1);
          const settings = await page.getByRole('button', { name: 'Settings' }).boundingBox();
          expect(settings!.x).toBeGreaterThan(toggle!.x + toggle!.width);
          expect(settings!.x + settings!.width).toBeLessThanOrEqual(
            width - (platform === 'win32' ? 150 : 12),
          );
          const project = await page
            .getByRole('button', { name: 'A long project name' })
            .boundingBox();
          expect(project!.x).toBeGreaterThanOrEqual(platform === 'darwin' ? 80 : 12);
          expect(project!.x + project!.width).toBeLessThanOrEqual(toggle!.x);
          const session = await page.getByRole('button', { name: 'Switch session' }).boundingBox();
          expect(session!.x).toBeGreaterThanOrEqual(project!.x + project!.width);
          expect(session!.x + session!.width).toBeLessThanOrEqual(toggle!.x);
        }
      } finally {
        view.unmount();
        await page.close();
      }
    },
  );
});
