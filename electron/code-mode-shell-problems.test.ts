import { readFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { JSDOM } from 'jsdom';
import { describe, expect, it, vi } from 'vitest';
import type { ProblemsView } from './debug-browser-problems.js';
import {
  codeModeLayout,
  PROBLEMS_DRAWER_HEIGHT,
  BROWSER_CHROME_HEIGHT,
} from './code-mode-layout.js';

const html = readFileSync(
  path.join(path.dirname(fileURLToPath(import.meta.url)), 'code-mode-shell.html'),
  'utf8',
);

/** The window page with its real scripts, driven through a fake preload API. */
function shell() {
  let onProblems: (view: ProblemsView) => void = () => {};
  const layouts: Array<(l: unknown) => void> = [];
  const browserCommand = vi.fn();
  const dom = new JSDOM(html, {
    runScripts: 'dangerously',
    pretendToBeVisual: true,
    beforeParse(window) {
      (window as unknown as { codeModeShell: unknown }).codeModeShell = {
        onStatus() {},
        onLayout: (cb: (l: unknown) => void) => layouts.push(cb),
        onPanel() {},
        onBrowser() {},
        onBrowserFocusAddress() {},
        onProblems: (cb: (v: ProblemsView) => void) => (onProblems = cb),
        browserCommand,
        browserChromeFocus: vi.fn(),
        browserDragEnd() {},
        retry() {},
        retryPanel() {},
        dragStart() {},
        dragEnd() {},
      };
      window.HTMLElement.prototype.scrollIntoView = () => {};
    },
  });
  const doc = dom.window.document;
  return {
    doc,
    browserCommand,
    push: (view: Partial<ProblemsView>) =>
      onProblems({
        open: true,
        filter: 'all',
        tabId: 1,
        rows: [],
        counts: { errors: 0, warnings: 0, requests: 0 },
        badge: 0,
        notice: null,
        canAsk: true,
        ...view,
      }),
    layout: (l: unknown) => layouts.forEach((cb) => cb(l)),
  };
}

const rows: ProblemsView['rows'] = [
  {
    id: 9,
    kind: 'exception',
    ts: 0,
    message: '<img src=x onerror=alert(1)> is undefined',
    detail: null,
    frame: {
      label: 'render (src/App.tsx:12:9)',
      path: 'src/App.tsx',
      line: 12,
      column: 9,
      url: 'http://localhost:5173/src/App.tsx',
    },
  },
  {
    id: 8,
    kind: 'request',
    ts: 0,
    message: 'GET https://cdn.example.com/w.js',
    detail: '404 Not Found · script',
    frame: {
      label: 'https://cdn.example.com/w.js:1:9',
      path: null,
      line: 1,
      column: 9,
      url: 'https://cdn.example.com/w.js',
    },
  },
];

describe('the Problems drawer in the window page', () => {
  it('shows the count on the toolbar button and toggles the drawer', () => {
    const { doc, push, browserCommand } = shell();
    const toggle = doc.getElementById('browser-problems-toggle')!;
    const count = doc.getElementById('browser-problems-count')!;
    push({ open: false, badge: 3, counts: { errors: 2, warnings: 0, requests: 1 } });
    expect(count.hidden).toBe(false);
    expect(count.textContent).toBe('3');
    expect(doc.getElementById('browser-problems')!.hidden).toBe(true);
    toggle.click();
    expect(browserCommand).toHaveBeenLastCalledWith({ op: 'problems' });
    push({ open: true, badge: 0 });
    expect(count.hidden).toBe(true);
    expect(toggle.getAttribute('aria-pressed')).toBe('true');
    expect(doc.getElementById('browser-problems')!.hidden).toBe(false);
  });

  it('draws rows as text, with editor links only for worktree frames', () => {
    const { doc, push, browserCommand } = shell();
    push({ rows });
    const items = doc.querySelectorAll('#problems-list li');
    expect(items).toHaveLength(2);
    // Page text never becomes markup.
    expect(doc.querySelector('#problems-list img')).toBeNull();
    expect(items[0].querySelector('.message')!.textContent).toContain('<img');
    const link = items[0].querySelector('button.frame') as HTMLButtonElement;
    expect(link.textContent).toBe('render (src/App.tsx:12:9)');
    link.click();
    expect(browserCommand).toHaveBeenLastCalledWith({ op: 'problemsOpen', id: 9 });
    // A frame outside the worktree is plain text with Copy URL.
    expect(items[1].querySelector('button.frame')).toBeNull();
    expect(items[1].querySelector('span.frame')!.textContent).toBe(
      'https://cdn.example.com/w.js:1:9',
    );
    const copy = [...items[1].querySelectorAll('button')].find(
      (b) => b.textContent === 'Copy URL',
    )!;
    copy.click();
    expect(browserCommand).toHaveBeenLastCalledWith({ op: 'problemsCopy', id: 8 });
    const ask = [...items[0].querySelectorAll('button')].find(
      (b) => b.textContent === 'Ask agent',
    )!;
    ask.click();
    expect(browserCommand).toHaveBeenLastCalledWith({ op: 'problemsAsk', id: 9 });
  });

  it('filters, clears and shows notices and the empty state', () => {
    const { doc, push, browserCommand } = shell();
    push({
      rows: [],
      notice: 'Could not open src/App.tsx: The editor is not connected to Agent Hub.',
    });
    expect(doc.getElementById('problems-empty')!.hidden).toBe(false);
    expect(doc.getElementById('problems-notice')!.textContent).toMatch(/editor is not connected/);
    (doc.querySelector('[data-filter="requests"]') as HTMLButtonElement).click();
    expect(browserCommand).toHaveBeenLastCalledWith({ op: 'problemsFilter', filter: 'requests' });
    push({ filter: 'requests', rows });
    expect(doc.querySelector('[data-filter="requests"]')!.getAttribute('aria-pressed')).toBe(
      'true',
    );
    (doc.getElementById('problems-clear') as HTMLButtonElement).click();
    expect(browserCommand).toHaveBeenLastCalledWith({ op: 'problemsClear' });
  });

  it('hides Ask agent when the panel cannot take it', () => {
    const { doc, push } = shell();
    push({ rows, canAsk: false });
    const labels = [...doc.querySelectorAll('#problems-list button')].map((b) => b.textContent);
    expect(labels).not.toContain('Ask agent');
  });

  it('takes the height main gives it', () => {
    const { doc, layout } = shell();
    const r = { x: 0, y: 0, width: 100, height: 400 };
    layout({
      browser: {
        orientation: 'side',
        rect: r,
        divider: r,
        chrome: r,
        content: r,
        problems: { x: 0, y: 280, width: 100, height: 120 },
      },
    });
    expect((doc.getElementById('browser-problems') as HTMLElement).style.height).toBe('120px');
  });
});

describe('the browser layout with the Problems drawer', () => {
  const split = {
    visible: true,
    orientation: 'bottom' as const,
    sizes: { side: 560, bottom: 500 },
  };

  it('gives the drawer room under the page', () => {
    const closed = codeModeLayout({ width: 1600, height: 900 }, split).browser!;
    const open = codeModeLayout(
      { width: 1600, height: 900 },
      {
        ...split,
        problems: true,
      },
    ).browser!;
    expect(closed.problems).toBeNull();
    expect(open.content.height).toBe(closed.content.height - PROBLEMS_DRAWER_HEIGHT);
    expect(open.problems).toEqual({
      x: open.rect.x,
      y: open.content.y + open.content.height,
      width: open.rect.width,
      height: PROBLEMS_DRAWER_HEIGHT,
    });
  });

  it('keeps some of the page in a short browser', () => {
    const open = codeModeLayout(
      { width: 1600, height: 500 },
      {
        ...split,
        sizes: { side: 560, bottom: 200 },
        problems: true,
      },
    ).browser!;
    expect(open.problems!.height).toBe(200 - BROWSER_CHROME_HEIGHT - 60);
    expect(open.content.height).toBe(60);
  });
});
