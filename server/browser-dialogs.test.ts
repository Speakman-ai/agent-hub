import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  currentBrowserDialog,
  disposeBrowserDialogs,
  installBrowserDialogs,
  parseBrowserDialogOptions,
  subscribeBrowserDialogs,
  withBrowserDialogs,
} from './browser-dialogs.js';
import type { BrowserSession } from './browser.js';

function fixture() {
  const page = {};
  const context = new EventEmitter();
  const host: BrowserSession = {
    id: 'dialogs',
    page,
    context,
    timeoutMs: 30_000,
    createdAt: 0,
    close: vi.fn(async () => {}),
  };
  const opened = (type = 'confirm', message = 'Continue?', source = page) => {
    let resolve!: (accepted: boolean | string) => void;
    const settled = new Promise<boolean | string>((r) => {
      resolve = r;
    });
    const dialog = {
      type: () => type,
      message: () => message,
      page: () => source,
      accept: vi.fn(async (text?: string) => {
        resolve(type === 'prompt' ? (text ?? '') : true);
      }),
      dismiss: vi.fn(async () => {
        resolve(false);
      }),
    };
    context.emit('dialog', dialog);
    return { settled, dialog };
  };
  return { host, context, opened };
}

afterEach(() => vi.useRealTimers());

describe('native dialogs', () => {
  it.each(['accept', 'dismiss'] as const)(
    'reports and %ss a confirm-guarded action',
    async (choice) => {
      const f = fixture();
      let changed = false;
      const result = await withBrowserDialogs(f.host, { dialog: choice }, async () => {
        if (await f.opened().settled) changed = true;
        return { markdown: 'Clicked' };
      });
      expect(changed).toBe(choice === 'accept');
      expect(result.markdown).toContain(
        `Native confirm dialog opened: "Continue?"; ${choice === 'accept' ? 'accepted' : 'dismissed'}.`,
      );
      expect(currentBrowserDialog(f.host.id)).toBeNull();
      disposeBrowserDialogs(f.host);
    },
  );

  it('supplies prompt text exactly, including an empty string', async () => {
    const f = fixture();
    for (const dialogText of ['Ada "Lovelace"\nHello', '']) {
      let value: unknown;
      const result = await withBrowserDialogs(
        f.host,
        { dialog: 'accept', dialogText },
        async () => {
          value = await f.opened('prompt', 'Your name?').settled;
          return { markdown: 'Clicked' };
        },
      );
      expect(value).toBe(dialogText);
      expect(result.markdown).toContain('Native prompt dialog opened: "Your name?"; accepted.');
    }
    disposeBrowserDialogs(f.host);
  });

  it('shows an unanswered dialog, dismisses it within ten seconds and frees the next step', async () => {
    vi.useFakeTimers();
    const f = fixture();
    const notices: unknown[] = [];
    const off = subscribeBrowserDialogs((id) => notices.push(currentBrowserDialog(id)));
    let changed = false;
    const step = withBrowserDialogs(f.host, {}, async () => {
      if (await f.opened().settled) changed = true;
      return { markdown: 'Clicked' };
    });
    expect(currentBrowserDialog(f.host.id)).toEqual({ type: 'confirm', message: 'Continue?' });
    await vi.advanceTimersByTimeAsync(9999);
    expect(currentBrowserDialog(f.host.id)).not.toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    expect((await step).markdown).toContain('dismissed because it was not answered');
    expect(changed).toBe(false);
    expect(notices).toEqual([{ type: 'confirm', message: 'Continue?' }, null]);
    const next = await withBrowserDialogs(f.host, {}, async () => ({
      markdown: 'Clicked ordinary button',
    }));
    expect(next.markdown).toBe('Clicked ordinary button');
    off();
    disposeBrowserDialogs(f.host);
  });

  it.each(['alert', 'beforeunload'])('reports %s without blocking', async (type) => {
    const f = fixture();
    const result = await withBrowserDialogs(f.host, { dialog: 'accept' }, async () => {
      await f.opened(type, 'Notice').settled;
      return { markdown: 'Done' };
    });
    expect(result.markdown).toContain(`Native ${type} dialog opened: "Notice"; accepted.`);
    disposeBrowserDialogs(f.host);
  });

  it('does not apply the same acceptance to a popup or a second confirm', async () => {
    vi.useFakeTimers();
    const f = fixture();
    const accepted: unknown[] = [];
    const step = withBrowserDialogs(f.host, { dialog: 'accept' }, async () => {
      accepted.push(await f.opened().settled);
      accepted.push(await f.opened('confirm', 'Another action').settled);
      accepted.push(await f.opened('confirm', 'Popup', {}).settled);
      return { markdown: 'Done' };
    });
    await vi.runAllTimersAsync();
    await step;
    expect(accepted).toEqual([true, false, false]);
    disposeBrowserDialogs(f.host);
  });

  it('cleans up listeners and wakes the wait when the browser closes', async () => {
    vi.useFakeTimers();
    const f = fixture();
    installBrowserDialogs(f.host);
    const pending = f.opened();
    disposeBrowserDialogs(f.host);
    await expect(pending.settled).resolves.toBe(false);
    expect(f.context.listenerCount('dialog')).toBe(0);
    expect(currentBrowserDialog(f.host.id)).toBeNull();
  });

  it('rejects malformed options instead of silently accepting', () => {
    expect(parseBrowserDialogOptions({ dialog: 'accept', dialogText: '' })).toEqual({
      dialog: 'accept',
      dialogText: '',
    });
    for (const raw of [
      { dialog: true },
      { dialog: 'yes' },
      { dialogText: 'Hi' },
      { dialog: 'accept', dialogText: 42 },
    ]) {
      expect(typeof parseBrowserDialogOptions(raw)).toBe('string');
    }
  });
});
