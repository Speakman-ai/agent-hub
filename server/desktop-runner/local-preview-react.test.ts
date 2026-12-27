import { describe, expect, it, vi } from 'vitest';
import type { LocalPreviewDriveFn, LocalPreviewSnapshot } from './local-preview.js';
import {
  desktopRunPreviewStep,
  primaryLocalPort,
  runLocalPreviewReActStep,
} from './local-preview-react.js';

function snap(over: Partial<LocalPreviewSnapshot> = {}): LocalPreviewSnapshot {
  return {
    sessionId: 's1',
    ports: [5173],
    server: 'idle',
    message: null,
    logTail: [],
    configuredPort: null,
    hasDevServer: false,
    ...over,
  };
}

function deps(s: LocalPreviewSnapshot | null, drive: LocalPreviewDriveFn) {
  return {
    manager: {
      refresh: vi.fn(async () => s),
      snapshot: vi.fn(() => s),
      start: vi.fn(() => ({ ok: true as const })),
    },
    drive,
  };
}

describe('local preview tool', () => {
  it('uses only the configured port when one is set, else the lowest', () => {
    expect(primaryLocalPort({ ports: [3000, 5173], configuredPort: 5173 })).toBe(5173);
    expect(primaryLocalPort({ ports: [3000, 5173], configuredPort: 8080 })).toBeNull();
    expect(primaryLocalPort({ ports: [5173, 3000], configuredPort: null })).toBe(3000);
    expect(primaryLocalPort({ ports: [], configuredPort: 8080 })).toBeNull();
  });

  it('reports state with the localhost URL', async () => {
    const d = deps(snap({ ports: [3000, 5173] }), vi.fn());
    const r = await runLocalPreviewReActStep('s1', { op: 'state' }, d);
    expect(r.hostExit).toBe(0);
    expect(r.markdown).toContain('"url": "http://localhost:3000"');
    expect(r.markdown).toContain('"ports": [\n    3000,\n    5173\n  ]');
  });

  it('forwards drive ops to Electron, pinned to the origin, with the cloud trailer', async () => {
    const drive = vi.fn<LocalPreviewDriveFn>(async (req) => ({
      ok: true,
      op: req.op,
      data: { text: 'Hello' },
      url: 'http://localhost:5173/about',
    }));
    const r = await runLocalPreviewReActStep(
      's1',
      { op: 'click', target: '#go' },
      deps(snap(), drive),
    );
    expect(drive).toHaveBeenCalledWith({
      sessionId: 's1',
      origin: 'http://localhost:5173',
      op: 'click',
      args: { target: '#go' },
    });
    expect(r.hostExit).toBe(0);
    expect(r.markdown).toContain(
      "Surface: preview (this session's dev preview, pinned to http://localhost:5173",
    );
    expect(r.markdown).toContain('URL: http://localhost:5173/about');
  });

  it('passes the click button and the pressed key to the desktop window', async () => {
    const drive = vi.fn<LocalPreviewDriveFn>(async (req) => ({
      ok: true,
      op: req.op,
      url: 'http://localhost:5173/',
    }));
    await runLocalPreviewReActStep(
      's1',
      { op: 'click', target: '#card', button: 'right' },
      deps(snap(), drive),
    );
    await runLocalPreviewReActStep('s1', { op: 'press', key: 'Escape' }, deps(snap(), drive));
    expect(drive.mock.calls.map(([req]) => [req.op, req.args])).toEqual([
      ['click', { target: '#card', button: 'right' }],
      ['press', { key: 'Escape' }],
    ]);
  });

  it('withholds content captured off the preview origin and reverts to the root', async () => {
    const drive = vi.fn<LocalPreviewDriveFn>(async (req) =>
      req.op === 'read_page'
        ? { ok: true, op: 'read_page', data: { text: 'secret' }, url: 'https://evil.example/x' }
        : { ok: true, op: req.op, url: 'http://localhost:5173/' },
    );
    const r = await runLocalPreviewReActStep('s1', { op: 'read_page' }, deps(snap(), drive));
    expect(r.hostExit).toBe(1);
    expect(r.markdown).not.toContain('secret');
    expect(r.markdown).toContain('navigated off the preview origin (to https://evil.example)');
    expect(drive).toHaveBeenLastCalledWith(
      expect.objectContaining({ op: 'navigate', args: { route: '/' } }),
    );
  });

  it('refuses full URLs for navigate', async () => {
    const drive = vi.fn<LocalPreviewDriveFn>();
    const r = await runLocalPreviewReActStep(
      's1',
      { op: 'navigate', route: 'https://example.com' },
      deps(snap(), drive),
    );
    expect(r.hostExit).toBe(1);
    expect(drive).not.toHaveBeenCalled();
  });

  it('saves screenshots and keeps the bytes out of the markdown', async () => {
    const drive = vi.fn<LocalPreviewDriveFn>(async () => ({
      ok: true,
      op: 'screenshot',
      data: { mime: 'image/jpeg' },
      imageBase64: 'QUJD',
      url: 'http://localhost:5173/',
    }));
    const save = vi.fn(() => ['', 'Screenshot saved to /tmp/x.jpg']);
    const r = await runLocalPreviewReActStep(
      's1',
      { op: 'screenshot' },
      { ...deps(snap(), drive), saveScreenshot: save },
    );
    expect(save).toHaveBeenCalledWith('QUJD', 'image/jpeg');
    expect(r.markdown).not.toContain('QUJD');
    expect(r.markdown).toContain('Screenshot saved to /tmp/x.jpg');
    expect(r.ui?.screenshotWsUrl).toBe('data:image/jpeg;base64,QUJD');
  });

  it('asks the agent to start something when nothing listens', async () => {
    const drive = vi.fn<LocalPreviewDriveFn>();
    const r = await runLocalPreviewReActStep(
      's1',
      { op: 'screenshot' },
      deps(snap({ ports: [] }), drive),
    );
    expect(r.hostExit).toBe(2);
    expect(r.hostDetail).toBe('no_preview');
    expect(drive).not.toHaveBeenCalled();
  });

  it('start runs the dev server unless an app already listens', async () => {
    const idle = deps(snap({ ports: [] }), vi.fn());
    expect((await runLocalPreviewReActStep('s1', { op: 'start' }, idle)).hostDetail).toBe(
      'start:requested',
    );
    expect(idle.manager.start).toHaveBeenCalledWith('s1');
    const running = deps(snap(), vi.fn());
    expect((await runLocalPreviewReActStep('s1', { op: 'start' }, running)).hostDetail).toBe(
      'start:already_ready',
    );
    expect(running.manager.start).not.toHaveBeenCalled();
  });

  it('routes only cloud-run sessions with a wired context', () => {
    const context = { manager: {} as never, drive: vi.fn() };
    expect(
      desktopRunPreviewStep('s1', { op: 'state' }, { isCloudRunSession: () => false, context }),
    ).toBeNull();
    expect(
      desktopRunPreviewStep(
        's1',
        { op: 'state' },
        { isCloudRunSession: () => true, context: null },
      ),
    ).toBeNull();
  });

  it('closes the preview window even after the app stopped listening', async () => {
    let s: LocalPreviewSnapshot | null = snap();
    const drive = vi.fn<LocalPreviewDriveFn>(async (req) => ({
      ok: true,
      op: req.op,
      ...(req.op === 'screenshot' ? { imageBase64: 'QUJD', data: { mime: 'image/jpeg' } } : {}),
      url: req.op === 'close' ? null : 'http://localhost:5173/',
    }));
    const d = {
      manager: {
        refresh: vi.fn(async () => s),
        snapshot: vi.fn(() => s),
        start: vi.fn(() => ({ ok: true as const })),
      },
      drive,
    };
    await runLocalPreviewReActStep('s1', { op: 'screenshot' }, d);
    s = snap({ ports: [] });
    const r = await runLocalPreviewReActStep('s1', { op: 'close' }, d);
    expect(r.hostExit).toBe(0);
    expect(drive).toHaveBeenLastCalledWith(
      expect.objectContaining({ sessionId: 's1', op: 'close' }),
    );
  });

  it('start launches the configured dev server when only an unrelated port listens', async () => {
    const d = deps(snap({ ports: [3000], configuredPort: 5173, hasDevServer: true }), vi.fn());
    const r = await runLocalPreviewReActStep('s1', { op: 'start' }, d);
    expect(r.hostDetail).toBe('start:requested');
    expect(d.manager.start).toHaveBeenCalledWith('s1');
    const state = await runLocalPreviewReActStep('s1', { op: 'state' }, d);
    expect(state.markdown).toContain('"status": "none"');
    const shot = await runLocalPreviewReActStep('s1', { op: 'screenshot' }, d);
    expect(shot.hostDetail).toBe('no_preview');
    expect(shot.markdown).toContain('configured for port 5173');
  });

  it('drives an app on port 80 with the canonical origin and accepts its pages', async () => {
    const drive = vi.fn<LocalPreviewDriveFn>(async (req) => ({
      ok: true,
      op: req.op,
      data: { text: 'Home' },
      url: 'http://localhost/about',
    }));
    const r = await runLocalPreviewReActStep(
      's1',
      { op: 'read_page' },
      deps(snap({ ports: [80], configuredPort: 80 }), drive),
    );
    expect(drive).toHaveBeenCalledWith(expect.objectContaining({ origin: 'http://localhost' }));
    expect(r.hostExit).toBe(0);
    expect(r.markdown).toContain('Home');
  });
});

describe('local preview verify: unverifiable', () => {
  const FEATURES = `version: 1
features:
  - id: project-settings
    name: Project settings
    steps: [Open project settings]
    proof: [The settings page renders]
    paths: ['client/settings/**']
`;
  /** Just the git a verify issues, for one changed settings file. */
  const io = {
    exists: async (p: string) => p === '.agent-hub/features.yaml',
    readFile: async () => Buffer.from(FEATURES),
    git: async (args: string[]) => {
      const ok = (stdout: string) => ({ stdout, exitCode: 0 });
      if (args[0] === 'rev-parse' && args[1] === 'HEAD') return ok(`${'a'.repeat(40)}\n`);
      if (args[0] === 'rev-parse') return ok('origin/main\n');
      if (args[0] === 'merge-base') return ok(`${'b'.repeat(40)}\n`);
      if (args[0] === 'diff') return ok('M\0client/settings/Page.tsx\0');
      if (args[0] === 'ls-files') return ok('');
      if (args[0] === 'hash-object') return ok(`${'c'.repeat(40)}\n`);
      throw new Error(`unexpected git ${args.join(' ')}`);
    },
  };

  function verification() {
    return {
      folderOf: () => '/linked',
      record: vi.fn(async () => ({ ok: true as const, recordedId: 'e1', evidence: [] })),
      evidence: vi.fn(async () => ({ ok: true as const, evidence: [] })),
    };
  }

  it('records with the note and no screenshot when no preview is running', async () => {
    const v = verification();
    const drive = vi.fn<LocalPreviewDriveFn>();
    const r = await runLocalPreviewReActStep(
      's1',
      { op: 'verify', feature: 'project-settings', result: 'unverifiable', note: 'desktop only' },
      { ...deps(null, drive), verification: v, worktreeIo: () => io },
    );
    expect(r.hostExit).toBe(0);
    expect(r.hostDetail).toBe('verify:project-settings:unverifiable');
    expect(drive).not.toHaveBeenCalled();
    expect(v.record).toHaveBeenCalledWith(
      's1',
      expect.objectContaining({ result: 'unverifiable', note: 'desktop only', screenshot: null }),
    );
  });

  it('rejects unverifiable without a note', async () => {
    const v = verification();
    const r = await runLocalPreviewReActStep(
      's1',
      { op: 'verify', feature: 'project-settings', result: 'unverifiable' },
      { ...deps(snap(), vi.fn<LocalPreviewDriveFn>()), verification: v, worktreeIo: () => io },
    );
    expect(r.hostDetail).toBe('bad_verify');
    expect(v.record).not.toHaveBeenCalled();
  });
});
