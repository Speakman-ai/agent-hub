vi.mock('../../hooks/useOnDemandReview', () => ({ useOnDemandReview: () => ({ review: null }) }));
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { chromium, type Browser } from '@playwright/test';
import postcss from 'postcss';
import tailwindcss from 'tailwindcss';
import loadConfig from 'tailwindcss/loadConfig';
import StatusBar from './StatusBar';
import type { CodeViewApi } from './codeViewModel';
vi.mock('../../utils/api', () => ({
  api: {
    getSessionWorktreeChanges: async () => ({ branch: 'feature/status-bar', commitsAhead: 2 }),
  },
}));
vi.mock('../../hooks/useFinalizeRun', () => ({
  useFinalizeRun: () => ({ run: { id: 'r' }, status: 'reviewing' }),
  describeRunPhase: () => 'reviewing',
}));
vi.mock('../finalize/ChecksPanel', () => ({ default: () => null }));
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
it('reserves exactly 24px across the window, leaving the workbench above the bar', async () => {
  const ref = { hubUrl: 'https://hub.test', projectId: 'p', sessionId: 's' };
  const view = render(
    <div className="flex flex-col h-screen">
      <div className="flex-1 min-h-0" data-testid="workbench" />
      <StatusBar
        desktop
        api={null}
        sessionRef={ref}
        session={{ id: 's' }}
        codeActive={false}
        engine="codex-cli"
      />
    </div>,
  );
  await screen.findByText('↑2');
  const page = await browser.newPage();
  try {
    await page.setContent(`<style>${css}</style>${view.container.innerHTML}`);
    for (const width of [800, 1024, 1440]) {
      await page.setViewportSize({ width, height: 700 });
      const bar = await page.getByLabel('Session status').boundingBox();
      const slot = await page.getByTestId('workbench').boundingBox();
      expect(bar).toEqual({ x: 0, y: 676, width, height: 24 });
      expect(slot!.y + slot!.height).toBe(bar!.y);
    }
  } finally {
    view.unmount();
    await page.close();
  }
});

it('keeps every status action reachable in Code at the minimum desktop width', async () => {
  const ref = { hubUrl: 'https://hub.test', projectId: 'p', sessionId: 's' };
  const api = {
    files: async () => ({
      ok: true,
      state: {
        path: 'a.ts',
        dirty: false,
        line: 999,
        column: 200,
        selectionSize: 120,
        language: 'typescript',
        problems: 20,
        focused: true,
        indentation: { tabSize: 4, insertSpaces: true },
        tabCompletion: { enabled: true, text: 'Tab: on', tooltip: 'On' },
      },
    }),
    automation: async () => ({ ok: true, state: { source: 'Epic manager', stopping: false } }),
  } as unknown as CodeViewApi;
  const view = render(
    <StatusBar
      desktop
      api={api}
      sessionRef={ref}
      session={{ id: 's', card_id: '12345678', finalize_automation: 'merge' }}
      codeActive
      engine="claude-code"
    />,
  );
  await screen.findByTestId('editor-status');
  const page = await browser.newPage({ viewport: { width: 800, height: 700 } });
  try {
    await page.setContent(`<style>${css}</style>${view.container.innerHTML}`);
    for (const title of [
      'Ship details',
      'Change language mode',
      'Open Problems',
      'Toggle Tab completion',
    ]) {
      const item =
        title === 'Ship details' || title === 'Toggle Tab completion'
          ? page.getByRole('button', { name: title })
          : page.getByTitle(title);
      await item.scrollIntoViewIfNeeded();
      expect(
        await item.evaluate((element) => {
          const r = element.getBoundingClientRect();
          return element.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
        }),
      ).toBe(true);
    }
  } finally {
    view.unmount();
    await page.close();
  }
});
