import { describe, expect, it, vi } from 'vitest';
import type { RunnerPreviewStatusFrame } from '../../shared/utils/desktopRunnerProtocol.js';
import { desktopPreviewEvent } from './hub-preview.js';
import {
  createLocalPreviewManager,
  isCodeServerHealthBody,
  probeCodeServer,
  type DevServerHost,
} from './local-preview.js';
import { excludedPorts, type DetectExclusions, type SessionDetection } from './port-detect.js';

const flush = () => new Promise((r) => setImmediate(r));
const EDITOR_PORT = 60166;

const devServers: DevServerHost = {
  start: () => 'sh1',
  stop: async () => {},
  status: () => null,
  logTail: () => [],
  onEnded: () => () => {},
};

/**
 * Detection stand-in: the folder holds the editor on 60166 and, optionally,
 * a dev server on 3000. Applies exclusions by port like the real detector.
 */
function setup(opts: { devServer?: boolean; isEditorPort?: (port: number) => Promise<boolean> }) {
  const sent: RunnerPreviewStatusFrame[] = [];
  const seen: DetectExclusions[] = [];
  const detect = vi.fn(
    async (
      _folder: string,
      _roots: ReadonlySet<number>,
      _known: ReadonlyMap<number, string>,
      ex: DetectExclusions,
    ): Promise<SessionDetection> => {
      seen.push(ex);
      const skip = excludedPorts(ex);
      const all = [
        { pid: 201, port: EDITOR_PORT, start: 'e1' },
        ...(opts.devServer ? [{ pid: 206, port: 3000, start: 'd1' }] : []),
      ].filter((l) => !skip.has(l.port));
      return {
        ports: all.map((l) => l.port).sort((a, b) => a - b),
        owned: new Map(all.map((l) => [l.pid, l.start])),
        listeners: all,
      };
    },
  );
  const clock = { now: 1_000 };
  const manager = createLocalPreviewManager({
    platform: 'darwin',
    leaseMs: 1_000,
    now: () => clock.now,
    detect,
    devServers,
    send: (_hub, frame) => sent.push(frame),
    hostPid: 4242,
    ...(opts.isEditorPort ? { isEditorPort: opts.isEditorPort } : {}),
    setInterval: () => 1,
    clearInterval: () => {},
  });
  return { manager, sent, detect, seen, clock };
}

const EXCLUSIONS = {
  editors: [{ pid: 200, port: EDITOR_PORT }],
  appPids: [100],
  appPorts: [3051],
  editorDirs: ['/data/code-server'],
};

describe('local preview and the Code mode editor', () => {
  it('a preview already on the editor port recovers when main sends exclusions', async () => {
    const t = setup({});
    t.manager.watch('s1', 'https://hub', '/w/app');
    await flush();
    // Before main told the server about the editor: the bug.
    expect(t.sent.at(-1)?.ports).toEqual([EDITOR_PORT]);

    t.manager.setExclusions(EXCLUSIONS);
    await flush();
    expect(t.seen.at(-1)).toEqual({ ...EXCLUSIONS, hostPid: 4242 });
    const last = t.sent.at(-1)!;
    expect(last.ports).toEqual([]);
    // The Hub turns an empty report into no preview, not a page.
    const event = desktopPreviewEvent(
      's1',
      { machineId: 'm', machineName: null, frame: last },
      null,
    );
    expect(event).toBeNull();
  });

  it('re-detects a session that still reports ports even with no watcher', async () => {
    const t = setup({ devServer: true });
    t.manager.watch('s1', 'https://hub', '/w/app');
    await flush();
    const calls = t.detect.mock.calls.length;
    // The watch lease ran out, but its last report still had ports.
    t.clock.now += 10_000;
    t.manager.setExclusions(EXCLUSIONS);
    await flush();
    expect(t.detect.mock.calls.length).toBe(calls + 1);
    expect(t.manager.snapshot('s1')?.ports).toEqual([3000]);
  });

  it('drops a port that answers like code-server, asking once per listener', async () => {
    const probe = vi.fn(async (port: number) => port === EDITOR_PORT);
    const t = setup({ devServer: true, isEditorPort: probe });
    t.manager.watch('s1', 'https://hub', '/w/app');
    await flush();
    expect(t.sent.at(-1)?.ports).toEqual([3000]);
    await t.manager.refresh('s1');
    expect(probe.mock.calls.map((c) => c[0]).sort()).toEqual([3000, EDITOR_PORT]);
  });

  it('a failing probe never hides a real dev server', async () => {
    const t = setup({ devServer: true, isEditorPort: async () => Promise.reject(new Error('x')) });
    t.manager.watch('s1', 'https://hub', '/w/app');
    await flush();
    expect(t.sent.at(-1)?.ports).toEqual([3000, EDITOR_PORT]);
  });
});

describe('code-server response check', () => {
  it('recognizes the /healthz body', () => {
    expect(isCodeServerHealthBody('{"status":"expired","lastHeartbeat":0}')).toBe(true);
    expect(isCodeServerHealthBody('{"status":"alive","lastHeartbeat":1764870000000}')).toBe(true);
    expect(isCodeServerHealthBody('{"status":"ok"}')).toBe(false);
    expect(isCodeServerHealthBody('<!doctype html><html></html>')).toBe(false);
    expect(isCodeServerHealthBody('[]')).toBe(false);
  });

  it('probes 127.0.0.1/healthz and treats errors as not the editor', async () => {
    const json = (body: string, status = 200) =>
      new Response(body, { status, headers: { 'content-type': 'application/json' } });
    const f = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) =>
      json('{"status":"alive","lastHeartbeat":5}'),
    );
    expect(await probeCodeServer(EDITOR_PORT, f as unknown as typeof fetch)).toBe(true);
    expect(f.mock.calls[0][0]).toBe(`http://127.0.0.1:${EDITOR_PORT}/healthz`);
    expect(f.mock.calls[0][1]?.redirect).toBe('manual');

    const html = vi.fn(
      async () => new Response('<html></html>', { headers: { 'content-type': 'text/html' } }),
    );
    expect(await probeCodeServer(3000, html as unknown as typeof fetch)).toBe(false);
    const missing = vi.fn(async () => json('{"status":"alive","lastHeartbeat":5}', 404));
    expect(await probeCodeServer(3000, missing as unknown as typeof fetch)).toBe(false);
    const down = vi.fn(async () => Promise.reject(new Error('ECONNREFUSED')));
    expect(await probeCodeServer(3000, down as unknown as typeof fetch)).toBe(false);
  });
});
