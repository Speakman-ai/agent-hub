import { existsSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  __resetChatsWithBrowserForTests,
  browserClick,
  browserPress,
  browserToolStartLabel,
  runBrowserReActStep,
} from './browser-tools.js';
import {
  __registerBrowserSessionForTests,
  __resetBrowserRegistryForTests,
  DEFAULT_TIMEOUT_MS,
  resolveDefaultChromiumPath,
  type BrowserSession,
} from './browser.js';
import { parseReActBlock } from './chat.js';

const parse = (action: Record<string, unknown>) =>
  parseReActBlock(`<agenthub:react>${JSON.stringify({ actions: [action] })}</agenthub:react>`);

describe.each(['browser', 'preview'])('parsing %s click buttons and key presses', (tool) => {
  it('keeps the button, and takes right_click as a right-button click', () => {
    for (const a of [{ op: 'click', button: 'Right' }, { op: 'right_click' }]) {
      const r = parse({ tool, target: '#card', ...a });
      if ('error' in r) throw new Error(r.detail);
      expect(r.actions[0]).toMatchObject({ op: 'click', target: '#card', button: 'right' });
    }
  });

  it('rejects an unknown button instead of left-clicking', () => {
    expect(parse({ tool, op: 'click', target: '#card', button: 'secondary' })).toMatchObject({
      error: 'malformed',
    });
  });

  it('press needs a key but no target', () => {
    const r = parse({ tool, op: 'press', key: 'Escape' });
    if ('error' in r) throw new Error(r.detail);
    expect(r.actions[0]).toMatchObject({ op: 'press', key: 'Escape' });
    expect(parse({ tool, op: 'press' })).toMatchObject({ error: 'malformed' });
  });
});

describe('runBrowserReActStep pointer and key ops', () => {
  const press = vi.fn(async () => {});
  const click = vi.fn(async () => {});
  beforeEach(() => {
    __resetBrowserRegistryForTests();
    __resetChatsWithBrowserForTests();
    press.mockClear();
    click.mockClear();
    __registerBrowserSessionForTests({
      id: 'pk',
      page: {
        url: () => 'https://shop.example/',
        evaluate: async () => '',
        locator: () => ({ click }),
        keyboard: { press },
      },
      createdAt: Date.now(),
      timeoutMs: DEFAULT_TIMEOUT_MS,
      close: async () => {},
    } as unknown as BrowserSession);
  });
  afterEach(() => __resetBrowserRegistryForTests());

  it('right-clicks and presses keys', async () => {
    const c = await runBrowserReActStep('pk', { op: 'click', target: '#card', button: 'right' });
    expect(c.hostExit).toBe(0);
    expect(c.ui?.summary).toBe('Right-click completed');
    expect(click).toHaveBeenCalledWith(expect.objectContaining({ button: 'right' }));
    const p = await runBrowserReActStep('pk', { op: 'press', key: 'ctrl+a' });
    expect(p.hostExit).toBe(0);
    expect(press).toHaveBeenCalledWith('Control+a');
  });

  it('puts press through the site gate', async () => {
    const gate = vi.fn(async () => ({
      proceed: false as const,
      markdown: 'refused',
      hostDetail: 'blocked_domain',
      summary: 'Blocked',
      halt: 'blocked',
    }));
    const r = await runBrowserReActStep(
      'pk',
      { op: 'press', key: 'Enter' },
      {},
      undefined,
      {},
      Object.assign(gate, { blockedBy: () => null }) as never,
    );
    expect(gate).toHaveBeenCalledWith(expect.objectContaining({ op: 'press', key: 'Enter' }));
    expect(r.hostExit).toBe(2);
    expect(press).not.toHaveBeenCalled();
  });

  it('reports an unknown key without pressing anything', async () => {
    const r = await runBrowserReActStep('pk', { op: 'press', key: 'Hyper+Q' });
    expect(r.hostExit).toBe(1);
    expect(r.markdown).toContain('not a modifier');
    expect(press).not.toHaveBeenCalled();
  });

  it('labels the steps', () => {
    expect(browserToolStartLabel({ op: 'click', target: '#card', button: 'right' })).toBe(
      'Right-clicking #card…',
    );
    expect(browserToolStartLabel({ op: 'press', key: 'Escape' })).toBe('Pressing Escape…');
  });
});

const chromiumPath = await resolveDefaultChromiumPath();
const chromiumInstalled = Boolean(chromiumPath && existsSync(chromiumPath));

describe.skipIf(!chromiumInstalled)('context menu and keys against real Chromium', () => {
  it('opens a context menu by selector or text, closes it with Escape, submits with Enter', async () => {
    const { chromium } = await import('playwright');
    const browser = await chromium.launch({
      headless: true,
      executablePath: chromiumPath ?? undefined,
      args: ['--no-sandbox'],
    });
    try {
      const page = await browser.newPage();
      await page.setContent(`
        <div id="card">Fix the login page</div><div id="menu" hidden>Start session</div>
        <form><label>Full name <input id="name"></label></form><output></output>
        <script>
          const menu = document.getElementById('menu');
          const out = document.querySelector('output');
          document.getElementById('card').addEventListener('click', () => { out.value = 'opened'; });
          document.getElementById('card').addEventListener('contextmenu', (e) => {
            e.preventDefault(); menu.hidden = false;
          });
          document.addEventListener('keydown', (e) => { if (e.key === 'Escape') menu.hidden = true; });
          document.querySelector('form').addEventListener('submit', (e) => {
            e.preventDefault(); out.value = 'submitted';
          });
        </script>`);
      const host = { page };
      for (const target of ['#card', 'Fix the login page']) {
        const r = await browserClick(host, target, 'right');
        expect(r.ok, r.error).toBe(true);
        expect(await page.isVisible('#menu')).toBe(true);
        expect(await page.textContent('output')).toBe('');
        expect((await browserPress(host, 'Escape')).ok).toBe(true);
        expect(await page.isVisible('#menu')).toBe(false);
      }
      const enter = await browserPress(host, 'Enter', 'Full name');
      expect(enter.ok, enter.error).toBe(true);
      expect(await page.textContent('output')).toBe('submitted');

      // Shift chords give the shifted character, as text and as event.key.
      await page.setContent(`<input id="t"><script>
        window.keys = [];
        document.addEventListener('keydown', (e) => window.keys.push(e.key));
      </script>`);
      for (const key of ['Shift+a', 'Shift+1', 'Control+Shift+k']) {
        const r = await browserPress(host, key, '#t');
        expect(r.ok, r.error).toBe(true);
      }
      expect(await page.inputValue('#t')).toBe('A!');
      const keys = (await page.evaluate('window.keys')) as string[];
      expect(keys.filter((k) => k.length === 1)).toEqual(['A', '!', 'K']);
    } finally {
      await browser.close();
    }
  }, 30_000);
});
