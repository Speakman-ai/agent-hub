import { describe, expect, it, vi } from 'vitest';
import type {
  LocalDevServerSpec,
  RunnerPreviewStatusFrame,
} from '../../shared/utils/desktopRunnerProtocol.js';
import {
  createLocalPreviewManager,
  devServerShellCommand,
  LOCAL_PREVIEW_WINDOWS_START_UNAVAILABLE,
  type DevServerHost,
} from './local-preview.js';
import type { SessionDetection } from './port-detect.js';

const SPEC: LocalDevServerSpec = {
  startCommand: 'npm run dev',
  buildCommand: null,
  cwd: null,
  env: {},
  port: 3000,
};
const PLACE = { hubUrl: 'https://hub', folder: '/w/app', projectId: 'local' };
const flush = () => new Promise((r) => setImmediate(r));

/** A fake background shell runtime: shells run until `end` is called. */
function fakeHost() {
  const shells = new Map<string, { running: boolean; status: string; exitCode: number | null }>();
  const listeners = new Set<(id: string) => void>();
  let n = 0;
  const host = {
    start: vi.fn(
      (_input: { sessionId: string; projectId: string; command: string; cwd: string }) => {
        const id = `sh${++n}`;
        shells.set(id, { running: true, status: 'running', exitCode: null });
        return id;
      },
    ),
    // Like the runtime: stop resolves once the process group is gone.
    stop: vi.fn(async (_id: string) => {}),
    status: (id: string) => shells.get(id) ?? null,
    logTail: vi.fn((_id: string, _limit: number) => ['$ npm run dev', 'ready']),
    onEnded: (l: (id: string) => void) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
  } satisfies DevServerHost;
  const end = (id: string, status: string, exitCode: number | null) => {
    shells.set(id, { running: false, status, exitCode });
    for (const l of listeners) l(id);
  };
  return { host, end };
}

function setup(detected: number[][] = [[]], rootPids: number[] = []) {
  const sent: RunnerPreviewStatusFrame[] = [];
  let tick: (() => void) | null = null;
  let call = 0;
  const detect = vi.fn(
    async (_folder: string, _roots: ReadonlySet<number>, _known: ReadonlyMap<number, string>) => ({
      ports: detected[Math.min(call++, detected.length - 1)],
      owned: new Map([[4242, 'start-a']]),
      listeners: [],
    }),
  );
  const { host, end } = fakeHost();
  let now = 1_000;
  const manager = createLocalPreviewManager({
    platform: 'linux',
    detect,
    devServers: host,
    send: (_hub, frame) => sent.push(frame),
    sessionRootPids: () => rootPids,
    leaseMs: 60_000,
    now: () => now,
    setInterval: (fn) => {
      tick = fn;
      return 1;
    },
    clearInterval: () => {
      tick = null;
    },
  });
  return {
    manager,
    sent,
    detect,
    host,
    end,
    tick: async () => {
      tick?.();
      await flush();
    },
    advance: (ms: number) => {
      now += ms;
    },
    polling: () => tick !== null,
  };
}

describe('devServerShellCommand', () => {
  it('exports plain env and PORT, quoted for sh, then runs build && start', () => {
    expect(
      devServerShellCommand({
        startCommand: 'npm run dev',
        buildCommand: 'npm run build',
        cwd: null,
        env: { GREETING: "it's here" },
        port: 5173,
      }),
    ).toBe("export GREETING='it'\\''s here'; export PORT='5173'; npm run build && npm run dev");
  });
});

describe('local preview manager', () => {
  it('polls only while watched and reports port changes once', async () => {
    const t = setup([[], [5173], [5173]]);
    expect(t.polling()).toBe(false);
    t.manager.watch('s1', 'https://hub', '/w/app');
    await flush();
    expect(t.polling()).toBe(true);
    expect(t.sent.map((f) => f.ports)).toEqual([[]]);
    await t.tick();
    await t.tick();
    expect(t.sent.map((f) => f.ports)).toEqual([[], [5173]]);
    t.advance(61_000);
    await t.tick();
    expect(t.polling()).toBe(false);
  });

  it('keeps polling while a hold is active', () => {
    const t = setup();
    const release = t.manager.hold('s1', 'https://hub', '/w/app');
    expect(t.polling()).toBe(true);
    release();
    release();
    expect(t.polling()).toBe(false);
  });

  it('starts the dev server as a background shell in the folder and marks it ready on its port', async () => {
    const t = setup([[3000]]);
    expect(t.manager.start('s1', PLACE, { ...SPEC, cwd: 'web' })).toEqual({ ok: true });
    expect(t.host.start).toHaveBeenCalledWith({
      sessionId: 's1',
      projectId: 'local',
      command: "export PORT='3000'; npm run dev",
      cwd: '/w/app/web',
    });
    expect(t.polling()).toBe(true);
    await flush();
    expect(t.manager.snapshot('s1')).toMatchObject({
      server: 'ready',
      ports: [3000],
      logTail: ['$ npm run dev', 'ready'],
    });
    expect(t.manager.start('s1')).toEqual({ ok: true });
    expect(t.host.start).toHaveBeenCalledTimes(1);
  });

  it('refuses a cwd outside the folder and a project without a dev server', () => {
    const t = setup();
    expect(t.manager.start('s1', PLACE, { ...SPEC, cwd: '../other' })).toMatchObject({ ok: false });
    expect(t.sent.at(-1)).toMatchObject({ server: 'failed' });
    expect(t.manager.start('s2', PLACE)).toMatchObject({ ok: false });
    expect(t.manager.start('s3')).toMatchObject({ ok: false });
    expect(t.host.start).not.toHaveBeenCalled();
  });

  it('forgets a dev server the project no longer configures', () => {
    const t = setup();
    t.manager.setSpec('s1', 'https://hub', '/w/app', SPEC, 'local');
    t.manager.setSpec('s1', 'https://hub', '/w/app', null, 'local');
    expect(t.manager.start('s1')).toMatchObject({ ok: false });
    expect(t.host.start).not.toHaveBeenCalled();
  });

  it('starts from the spec a turn delivered (agent start)', () => {
    const t = setup();
    t.manager.setSpec('s1', 'https://hub', '/w/app', SPEC, 'local');
    expect(t.manager.start('s1')).toEqual({ ok: true });
    expect(t.host.start).toHaveBeenCalledTimes(1);
  });

  it('stays polled while stopping and publishes released ports once the shell runtime ends it', async () => {
    const t = setup([[3000], [3000], []]);
    t.manager.start('s1', PLACE, SPEC);
    await flush();
    t.manager.stop('s1');
    expect(t.host.stop).toHaveBeenCalledWith('sh1');
    expect(t.polling()).toBe(true);
    expect(t.manager.start('s1')).toMatchObject({
      ok: false,
      error: expect.stringContaining('still stopping'),
    });
    await t.tick();
    expect(t.sent.at(-1)).toMatchObject({ server: 'stopped', ports: [3000] });
    t.end('sh1', 'stopped', null);
    await flush();
    expect(t.polling()).toBe(false);
    expect(t.sent.at(-1)).toMatchObject({ server: 'stopped', message: 'Stopped.', ports: [] });
    // The next start is a new shell.
    expect(t.manager.start('s1')).toEqual({ ok: true });
  });

  it('reports a crashed dev server with its exit code and publishes a final detection', async () => {
    const t = setup([[3000], []]);
    const release = t.manager.hold('s1', 'https://hub', '/w/app');
    t.manager.start('s1', PLACE, SPEC);
    await flush();
    release();
    expect(t.polling()).toBe(true);
    t.end('sh1', 'failed', 1);
    await flush();
    expect(t.polling()).toBe(false);
    expect(t.sent.at(-1)).toMatchObject({
      server: 'failed',
      message: 'The dev server exited with code 1.',
      ports: [],
    });
  });

  it('publishes a final detection when the watch lease runs out', async () => {
    const t = setup([[3000], []]);
    t.manager.watch('s1', 'https://hub', '/w/app');
    await flush();
    expect(t.sent.at(-1)?.ports).toEqual([3000]);
    t.advance(61_000);
    await t.tick();
    expect(t.polling()).toBe(false);
    expect(t.sent.at(-1)?.ports).toEqual([]);
  });

  it("passes the session's live processes as detection roots and identities from the last poll", async () => {
    const t = setup([[3000]], [7000]);
    t.manager.watch('s1', 'https://hub', '/w/app');
    await flush();
    expect(t.detect.mock.lastCall?.[1]).toEqual(new Set([7000]));
    await t.manager.refresh('s1');
    expect(t.detect.mock.lastCall?.[2]).toEqual(new Map([[4242, 'start-a']]));
  });

  it('applies only the newest of overlapping detections', async () => {
    const resolvers: Array<(v: SessionDetection) => void> = [];
    const m = createLocalPreviewManager({
      platform: 'linux',
      detect: () => new Promise((r) => resolvers.push(r)),
      devServers: fakeHost().host,
      send: () => {},
      setInterval: () => 1,
      clearInterval: () => {},
    });
    m.watch('s1', 'https://hub', '/w/app');
    const second = m.refresh('s1');
    resolvers[1]({ ports: [], owned: new Map(), listeners: [] });
    await second;
    resolvers[0]({ ports: [3000], owned: new Map(), listeners: [] });
    await flush();
    expect(m.snapshot('s1')?.ports).toEqual([]);
  });

  it('on Windows, refuses Start with guidance and never hands a POSIX command to the shell runtime', () => {
    const { host } = fakeHost();
    const sent: RunnerPreviewStatusFrame[] = [];
    const m = createLocalPreviewManager({
      platform: 'win32',
      detect: async () => ({ ports: [], owned: new Map(), listeners: [] }),
      devServers: host,
      send: (_hub, f) => sent.push(f),
      setInterval: () => 1,
      clearInterval: () => {},
    });
    const r = m.start(
      's1',
      { hubUrl: 'https://hub', folder: 'C:\\w\\app', projectId: 'local' },
      SPEC,
    );
    expect(r).toEqual({ ok: false, error: LOCAL_PREVIEW_WINDOWS_START_UNAVAILABLE });
    expect(host.start).not.toHaveBeenCalled();
    expect(sent.at(-1)).toMatchObject({
      server: 'failed',
      message: LOCAL_PREVIEW_WINDOWS_START_UNAVAILABLE,
    });
  });
});
