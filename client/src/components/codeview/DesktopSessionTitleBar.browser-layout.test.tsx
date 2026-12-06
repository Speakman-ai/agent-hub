import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { render } from '@testing-library/react';
import { chromium, type Browser } from '@playwright/test';
import postcss from 'postcss';
import tailwindcss from 'tailwindcss';
import loadConfig from 'tailwindcss/loadConfig';
import DesktopSessionTitleBar from './DesktopSessionTitleBar';
import { CodeViewToggle } from './CodeViewFrame';
import FinalizeButton from '../finalize/FinalizeButton';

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
          const toggle = await page.getByRole('group', { name: 'Session view' }).boundingBox();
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
