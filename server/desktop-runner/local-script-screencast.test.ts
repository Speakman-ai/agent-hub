import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RunnerToHubFrame } from '../../shared/utils/desktopRunnerProtocol.js';
import {
  __registerBrowserSessionForTests,
  __resetBrowserRegistryForTests,
  DEFAULT_TIMEOUT_MS,
} from '../browser.js';
import { __resetBrowserScreencastForTests } from '../browser-screencast.js';
import { createLocalScriptScreencast } from './local-script-screencast.js';

const HUB = 'https://hub.example.com';

function scriptSession(sessionId: string) {
  const handlers = new Map<string, (p: unknown) => void>();
  const cdp = {
    send: vi.fn(async () => ({})),
    on: (ev: string, h: (p: unknown) => void) => handlers.set(ev, h),
    off: () => {},
    detach: async () => {},
  };
  const page = {
    url: () => 'http://localhost:4200/series/3',
    viewportSize: () => ({ width: 800, height: 500 }),
    keyboard: { insertText: vi.fn(async () => {}) },
  };
  __registerBrowserSessionForTests({
    id: `script:${sessionId}`,
    page,
    context: { newCDPSession: async () => cdp },
    createdAt: Date.now(),
    timeoutMs: DEFAULT_TIMEOUT_MS,
    close: async () => {},
  });
  return {
    page,
    paint: (data: string) =>
      handlers.get('Page.screencastFrame')?.({
        data,
        sessionId: 1,
        metadata: { deviceWidth: 800, deviceHeight: 500 },
      }),
  };
}

function setup() {
  const sent: RunnerToHubFrame[] = [];
  const relay = createLocalScriptScreencast({
    send: (_hub, f) => sent.push(f),
    hubKeyOf: (u) => u.replace(/\/+$/, ''),
  });
  return { sent, relay };
}

const start = (script: boolean) => ({
  type: 'screencast-start' as const,
  sessionId: 's1',
  remoteProjectId: 'p',
  maxWidth: 1280,
  maxHeight: 800,
  quality: 60,
  ...(script ? { script: true } : {}),
});

beforeEach(async () => {
  await __resetBrowserScreencastForTests();
  __resetBrowserRegistryForTests();
});
afterEach(async () => {
  await __resetBrowserScreencastForTests();
  __resetBrowserRegistryForTests();
});

describe('local script browser relay', () => {
  it("streams the session's script browser to a Hub that asked for it, tagged as script", async () => {
    const browser = scriptSession('s1');
    const t = setup();
    t.relay.handleHubFrame(HUB, start(true));

    await vi.waitFor(() =>
      expect(t.sent).toContainEqual(
        expect.objectContaining({ type: 'screencast-state', status: 'live', surface: 'script' }),
      ),
    );
    browser.paint('U0NS');
    expect(t.sent.at(-1)).toMatchObject({
      type: 'screencast-frame',
      sessionId: 's1',
      data: 'U0NS',
      width: 800,
      height: 500,
      surface: 'script',
    });

    t.relay.handleHubFrame(HUB, {
      type: 'screencast-input',
      sessionId: 's1',
      inputId: 'i1',
      input: { kind: 'text', text: 'a' },
      surface: 'script',
    });
    await vi.waitFor(() =>
      expect(t.sent.at(-1)).toEqual({
        type: 'screencast-input-result',
        sessionId: 's1',
        inputId: 'i1',
        ok: true,
      }),
    );
    expect(browser.page.keyboard.insertText).toHaveBeenCalledWith('a');

    t.relay.handleHubFrame(HUB, { type: 'screencast-stop', sessionId: 's1' });
    expect(t.relay.activeCount()).toBe(0);
    const count = t.sent.length;
    browser.paint('TEFURQ');
    expect(t.sent).toHaveLength(count);
  });

  it('sends nothing to a Hub that did not ask for the script browser', async () => {
    scriptSession('s1');
    const t = setup();
    t.relay.handleHubFrame(HUB, start(false));
    await new Promise((r) => setTimeout(r, 20));
    expect(t.sent).toEqual([]);
    expect(t.relay.activeCount()).toBe(0);
  });

  it('ignores input meant for the preview window and stops when the Hub goes away', async () => {
    const browser = scriptSession('s1');
    const t = setup();
    t.relay.handleHubFrame(HUB, start(true));
    t.relay.handleHubFrame(HUB, {
      type: 'screencast-input',
      sessionId: 's1',
      inputId: 'i1',
      input: { kind: 'text', text: 'a' },
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(browser.page.keyboard.insertText).not.toHaveBeenCalled();

    t.relay.hubClosed(`${HUB}/`);
    expect(t.relay.activeCount()).toBe(0);
  });
});
