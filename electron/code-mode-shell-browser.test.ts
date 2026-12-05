import { readFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { JSDOM } from 'jsdom';
import { describe, expect, it, vi } from 'vitest';

const html = readFileSync(
  path.join(path.dirname(fileURLToPath(import.meta.url)), 'code-mode-shell.html'),
  'utf8',
);

type Tab = {
  id: number;
  title: string;
  url: string;
  favicon: string | null;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  crashed: null;
  capture?: 'recording' | 'paused' | 'detached' | null;
  unmasked?: boolean;
  control?: {
    badge: string | null;
    detail: string[];
    acting: boolean;
    paused?: { where: string; reason: string; autoResumeAt: number } | null;
  } | null;
};

const tab = (id: number, extra: Partial<Tab> = {}): Tab => ({
  id,
  title: `Tab ${id}`,
  url: `http://localhost:300${id}/`,
  favicon: null,
  loading: false,
  canGoBack: false,
  canGoForward: false,
  crashed: null,
  ...extra,
});

/** The shell page with its real script, driven through a fake preload API. */
function shell() {
  let onBrowser: (state: unknown) => void = () => {};
  const browserCommand = vi.fn();
  const dom = new JSDOM(html, {
    runScripts: 'dangerously',
    pretendToBeVisual: true,
    beforeParse(window) {
      (window as unknown as { codeModeShell: unknown }).codeModeShell = {
        onStatus() {},
        onLayout() {},
        onPanel() {},
        onBrowser: (cb: (s: unknown) => void) => (onBrowser = cb),
        onBrowserFocusAddress() {},
        browserCommand,
        browserChromeFocus: vi.fn(),
        browserDragEnd() {},
        retry() {},
        retryPanel() {},
        dragStart() {},
        dragEnd() {},
      };
      // jsdom has no layout.
      window.HTMLElement.prototype.scrollIntoView = () => {};
    },
  });
  const doc = dom.window.document;
  const push = (tabs: Tab[], activeId: number, masking?: unknown) =>
    onBrowser({ tabs, activeId, message: null, visible: true, masking });
  const tabEl = (id: number) => doc.querySelector(`[data-tab-id="${id}"]`) as HTMLElement;
  return { dom, doc, push, tabEl, browserCommand };
}

describe('the browser tab strip in the window page', () => {
  it('shows whether the active tab is recorded and toggles it', () => {
    const { push, doc, browserCommand } = shell();
    const button = doc.getElementById('browser-capture') as HTMLButtonElement;
    push([tab(1)], 1);
    expect(button.hidden).toBe(true);
    push([tab(1, { capture: 'recording' }), tab(2, { capture: 'paused' })], 1);
    expect(button.hidden).toBe(false);
    expect(button.dataset.state).toBe('recording');
    expect(button.getAttribute('aria-pressed')).toBe('true');
    expect(button.title).toContain('Click to pause');
    push([tab(1, { capture: 'recording' }), tab(2, { capture: 'paused' })], 2);
    expect(button.dataset.state).toBe('paused');
    expect(button.getAttribute('aria-pressed')).toBe('false');
    expect(doc.getElementById('browser-capture-label')!.textContent).toBe('Paused');
    button.click();
    expect(browserCommand).toHaveBeenCalledWith({ op: 'capture' });
  });

  it('shows whether the agent sees the site credentials and asks main for the menu', () => {
    const { push, doc, tabEl, browserCommand } = shell();
    const button = doc.getElementById('browser-masking') as HTMLButtonElement;
    const site = 'http://localhost:3001';
    push([tab(1)], 1, { site, masked: true, unmaskedSites: [] });
    expect(button.hidden).toBe(false);
    expect(button.dataset.state).toBe('on');
    expect(button.textContent).toBe('Masked');
    expect(button.title).toContain('hidden from the agent');

    push([tab(1, { unmasked: true }), tab(2)], 1, { site, masked: false, unmaskedSites: [site] });
    expect(button.dataset.state).toBe('off');
    expect(button.textContent).toBe('Credentials visible');
    expect(button.title).toContain(site);
    expect(tabEl(1).classList.contains('unmasked')).toBe(true);
    expect(tabEl(2).classList.contains('unmasked')).toBe(false);

    // Another tab on a masked site says how many sites still show credentials.
    push([tab(1, { unmasked: true }), tab(2)], 2, {
      site: 'http://localhost:3002',
      masked: true,
      unmaskedSites: [site],
    });
    expect(button.dataset.state).toBe('on');
    expect(button.title).toContain('1 site show them');

    button.click();
    expect(browserCommand).toHaveBeenLastCalledWith({
      op: 'masking',
      anchor: { x: expect.any(Number), y: expect.any(Number) },
    });
    expect(`${button.title}${button.textContent}`).not.toMatch(/[\u2013\u2014]/);
  });

  it("shows the agent's interception and emulation with a one-click Reset, and when it acts", () => {
    const { push, doc, browserCommand } = shell();
    const badge = doc.getElementById('browser-control') as HTMLElement;
    const acting = doc.getElementById('browser-acting') as HTMLElement;
    push([tab(1, { control: { badge: null, detail: [], acting: false } })], 1);
    expect(badge.hidden).toBe(true);
    expect(acting.hidden).toBe(true);
    push(
      [
        tab(1, {
          control: {
            badge: '1 intercept · Slow 3G',
            detail: ['Intercept r1 stub 200 */api/* (2 hits)'],
            acting: true,
          },
        }),
        tab(2),
      ],
      1,
    );
    expect(badge.hidden).toBe(false);
    expect(doc.getElementById('browser-control-label')!.textContent).toBe('1 intercept · Slow 3G');
    expect(badge.title).toContain('r1 stub 200');
    expect(acting.hidden).toBe(false);
    (doc.getElementById('browser-control-reset') as HTMLButtonElement).click();
    expect(browserCommand).toHaveBeenLastCalledWith({ op: 'resetControl', tabId: 1 });
    // Another tab with nothing active hides it.
    push([tab(1, { control: { badge: 'x', detail: [], acting: false } }), tab(2)], 2);
    expect(badge.hidden).toBe(true);
    expect(`${badge.title}${acting.textContent}`).not.toMatch(/[\u2013\u2014]/);
  });

  it('shows when the agent has the page paused, with a Resume the person can press', () => {
    const { push, doc, browserCommand } = shell();
    const bar = doc.getElementById('browser-paused') as HTMLElement;
    push([tab(1, { control: { badge: null, detail: [], acting: false, paused: null } })], 1);
    expect(bar.hidden).toBe(true);
    push(
      [
        tab(1, {
          control: {
            badge: '1 breakpoint',
            detail: ['b1 breakpoint src/app.ts:12'],
            acting: false,
            paused: {
              where: 'src/app.ts:12:3',
              reason: 'other',
              autoResumeAt: Date.now() + 30_000,
            },
          },
        }),
      ],
      1,
    );
    expect(bar.hidden).toBe(false);
    expect(doc.getElementById('browser-paused-label')!.textContent).toBe(
      'Paused by agent at src/app.ts:12:3',
    );
    expect(bar.title).toMatch(/resumes on its own/);
    (doc.getElementById('browser-paused-resume') as HTMLButtonElement).click();
    expect(browserCommand).toHaveBeenLastCalledWith({ op: 'resumeDebugger', tabId: 1 });
    expect(`${bar.title}${bar.textContent}`).not.toMatch(/[\u2013\u2014]/);
  });

  it('a click on a tab while the address bar has focus activates that tab', () => {
    const { dom, doc, push, tabEl, browserCommand } = shell();
    push([tab(1), tab(2)], 2);
    const address = doc.getElementById('browser-address') as HTMLInputElement;
    address.focus();
    address.value = 'typing';
    address.dispatchEvent(new dom.window.Event('input'));
    const target = tabEl(1);
    // The pointer goes down on the tab: the address bar blurs first, then the click lands.
    target.focus();
    expect(doc.activeElement).toBe(target);
    expect(tabEl(1)).toBe(target);
    target.click();
    expect(browserCommand).toHaveBeenCalledWith({ op: 'activate', tabId: 1 });
    // Blurring reset only the address text.
    expect(address.value).toBe('http://localhost:3002/');
  });

  it('a close button click survives the blur and state pushes in between', () => {
    const { push, tabEl, browserCommand, doc } = shell();
    push([tab(1), tab(2)], 1);
    (doc.getElementById('browser-address') as HTMLInputElement).focus();
    const close = tabEl(2).querySelector('button') as HTMLButtonElement;
    close.focus();
    // A load finishing in a tab pushes state between mousedown and click.
    push([tab(1, { loading: true }), tab(2, { title: 'Loaded' })], 1);
    expect(close.isConnected).toBe(true);
    close.click();
    expect(browserCommand).toHaveBeenCalledWith({ op: 'closeTab', tabId: 2 });
    expect(browserCommand).not.toHaveBeenCalledWith({ op: 'activate', tabId: 2 });
  });

  it('keeps tab elements and keyboard focus across updates, and follows adds, removals and order', () => {
    const { push, tabEl, doc } = shell();
    push([tab(1), tab(2), tab(3)], 1);
    const two = tabEl(2);
    two.focus();
    push([tab(1, { title: 'Renamed' }), tab(2, { loading: true }), tab(3)], 1);
    expect(tabEl(2)).toBe(two);
    expect(doc.activeElement).toBe(two);
    expect(tabEl(1).querySelector('.title')!.textContent).toBe('Renamed');
    expect(two.classList.contains('loading')).toBe(true);

    push([tab(3), tab(2), tab(4)], 4);
    const ids = [...doc.querySelectorAll('#browser-tabs [data-tab-id]')].map(
      (el) => (el as HTMLElement).dataset.tabId,
    );
    expect(ids).toEqual(['3', '2', '4']);
    expect(tabEl(2)).toBe(two);
    expect(tabEl(1)).toBeNull();
    expect(tabEl(4).getAttribute('aria-selected')).toBe('true');
    expect(tabEl(4).tabIndex).toBe(0);
    expect(two.tabIndex).toBe(-1);
  });

  it('shows only data URL favicons and swaps the icon when it changes', () => {
    const { push, tabEl } = shell();
    push([tab(1, { favicon: 'https://evil.example/f.ico' })], 1);
    expect(tabEl(1).querySelector('img')).toBeNull();
    push([tab(1, { favicon: 'data:image/png;base64,AQID' })], 1);
    expect(tabEl(1).querySelector('img')!.getAttribute('src')).toBe('data:image/png;base64,AQID');
    expect(tabEl(1).children).toHaveLength(3);
  });
});
