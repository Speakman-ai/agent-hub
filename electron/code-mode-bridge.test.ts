import { readFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { describe, expect, it, vi } from 'vitest';
import {
  CODE_MODE_FOCUS_LAST_CHANNEL,
  CODE_MODE_MENU_CHANNEL,
  CODE_MODE_OPEN_CHANNEL,
  authorizeCodeModeOpen,
  createCodeModeFolderClient,
  routeCodeModeMenu,
} from './code-mode-bridge.js';
import {
  DESKTOP_RUNNER_IPC_CODE_MODE_FOLDER,
  DESKTOP_RUNNER_IPC_CODE_MODE_FOLDER_RESULT,
} from '../shared/utils/desktopRunnerProtocol.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const HUB = 'https://hub.example.com';
const opts = {
  remoteBases: [HUB],
  localOrigins: ['http://localhost:3051', 'http://localhost:3050'],
};
const payload = { hubUrl: HUB, projectId: 'proj', sessionId: 'abc-123' };

describe('authorizeCodeModeOpen', () => {
  it('accepts a configured Hub asking about its own session', () => {
    expect(authorizeCodeModeOpen(HUB, payload, opts)).toEqual({ ok: true, value: payload });
  });

  it('refuses the local UI and unknown pages', () => {
    expect(authorizeCodeModeOpen('http://localhost:3051', payload, opts).ok).toBe(false);
    expect(authorizeCodeModeOpen('https://evil.example', payload, opts).ok).toBe(false);
    expect(authorizeCodeModeOpen(null, payload, opts).ok).toBe(false);
  });

  it('refuses a Hub naming another Hub', () => {
    const other = { remoteBases: [HUB, 'https://other.example.com'], localOrigins: [] };
    const result = authorizeCodeModeOpen(
      HUB,
      { ...payload, hubUrl: 'https://other.example.com' },
      other,
    );
    expect(result).toEqual({
      ok: false,
      error: 'A Hub can only open Code mode for its own sessions.',
    });
  });

  it('rejects malformed ids', () => {
    expect(authorizeCodeModeOpen(HUB, { ...payload, sessionId: '../etc' }, opts).ok).toBe(false);
    expect(authorizeCodeModeOpen(HUB, { ...payload, projectId: '' }, opts).ok).toBe(false);
    expect(authorizeCodeModeOpen(HUB, null, opts).ok).toBe(false);
  });

  it('passes a panel tab and the wait-for-editor flag through', () => {
    expect(
      authorizeCodeModeOpen(HUB, { ...payload, tab: 'chat', waitForEditor: true }, opts),
    ).toEqual({ ok: true, value: { ...payload, tab: 'chat', waitForEditor: true } });
    expect(authorizeCodeModeOpen(HUB, { ...payload, waitForEditor: false }, opts)).toEqual({
      ok: true,
      value: payload,
    });
  });

  it('rejects an unknown tab or a non-boolean wait flag', () => {
    expect(authorizeCodeModeOpen(HUB, { ...payload, tab: 'settings' }, opts)).toEqual({
      ok: false,
      error: 'tab must be one of chat, board, epic, wiki.',
    });
    expect(authorizeCodeModeOpen(HUB, { ...payload, waitForEditor: 'yes' }, opts).ok).toBe(false);
  });
});

describe('createCodeModeFolderClient', () => {
  const query = { hubUrl: HUB, hubId: 'hub-1', sessionId: 'abc-123', remoteProjectId: 'proj' };

  it('sends the request to the server and resolves with its reply', async () => {
    const sent: Array<Record<string, unknown>> = [];
    const client = createCodeModeFolderClient({
      send: (msg) => sent.push(msg) > 0,
      newId: () => 'r1',
    });
    const result = client.request(query);
    expect(sent).toEqual([{ type: DESKTOP_RUNNER_IPC_CODE_MODE_FOLDER, id: 'r1', ...query }]);
    expect(
      client.handleServerMessage({
        type: DESKTOP_RUNNER_IPC_CODE_MODE_FOLDER_RESULT,
        id: 'r1',
        ok: true,
        folder: '/w/session-abc',
      }),
    ).toBe(true);
    await expect(result).resolves.toEqual({ ok: true, folder: '/w/session-abc' });
  });

  it('passes the server refusal through', async () => {
    const client = createCodeModeFolderClient({ send: () => true, newId: () => 'r1' });
    const result = client.request(query);
    client.handleServerMessage({
      type: DESKTOP_RUNNER_IPC_CODE_MODE_FOLDER_RESULT,
      id: 'r1',
      ok: false,
      error: 'No folder on this computer is linked to proj.',
    });
    await expect(result).resolves.toEqual({
      ok: false,
      error: 'No folder on this computer is linked to proj.',
    });
  });

  it('fails fast when the server is not running, and times out when it is silent', async () => {
    const down = createCodeModeFolderClient({ send: () => false });
    await expect(down.request(query)).resolves.toMatchObject({ ok: false });
    vi.useFakeTimers();
    try {
      const silent = createCodeModeFolderClient({ send: () => true, timeoutMs: 1000 });
      const result = silent.request(query);
      vi.advanceTimersByTime(1000);
      await expect(result).resolves.toEqual({
        ok: false,
        error: 'The local server did not answer in time.',
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('ignores messages that are not its replies', () => {
    const client = createCodeModeFolderClient({ send: () => true });
    expect(client.handleServerMessage({ type: 'other' })).toBe(false);
    expect(client.handleServerMessage(null)).toBe(false);
  });
});

describe('preload wiring', () => {
  it('exposes Code mode only inside the gated local-session block, on the channels main handles', () => {
    const preload = readFileSync(path.join(here, 'preload.cjs'), 'utf8');
    const main = readFileSync(path.join(here, 'main.ts'), 'utf8');
    const gated = preload.slice(preload.indexOf("sendSync('local-session:allowed')"));
    for (const channel of [
      CODE_MODE_OPEN_CHANNEL,
      CODE_MODE_FOCUS_LAST_CHANNEL,
      CODE_MODE_MENU_CHANNEL,
    ]) {
      expect(gated).toContain(`'${channel}'`);
    }
    expect(preload.indexOf("'code-mode:open'")).toBeGreaterThan(
      preload.indexOf("sendSync('local-session:allowed')"),
    );
    expect(main).toMatch(/ipcMain\.handle\(CODE_MODE_OPEN_CHANNEL/);
    expect(main).toMatch(/ipcMain\.handle\(CODE_MODE_FOCUS_LAST_CHANNEL/);
    expect(main).toMatch(/webContents\.send\(CODE_MODE_MENU_CHANNEL\)/);
  });
});

describe('routeCodeModeMenu', () => {
  function route(mainPageUrl: string | null) {
    const sendToMainPage = vi.fn();
    const focusLast = vi.fn(() => true);
    const result = routeCodeModeMenu({
      mainPageUrl,
      isBridgePage: (origin) => origin === HUB,
      sendToMainPage,
      focusLast,
    });
    return { result, sendToMainPage, focusLast };
  }

  it('asks a gated Hub page to open its current session', () => {
    const r = route(`${HUB}/#/chat`);
    expect(r.result).toBe('page');
    expect(r.sendToMainPage).toHaveBeenCalledTimes(1);
    expect(r.focusLast).not.toHaveBeenCalled();
  });

  it('focuses the last editor when the main window shows a page without the bridge', () => {
    const r = route('http://localhost:3051/#/chat');
    expect(r.result).toBe('focus-last');
    expect(r.sendToMainPage).not.toHaveBeenCalled();
    expect(r.focusLast).toHaveBeenCalledTimes(1);
  });

  it('focuses the last editor when there is no main window or it has no page yet', () => {
    expect(route(null).focusLast).toHaveBeenCalledTimes(1);
    expect(route('').focusLast).toHaveBeenCalledTimes(1);
    expect(route('about:blank').focusLast).toHaveBeenCalledTimes(1);
  });
});
