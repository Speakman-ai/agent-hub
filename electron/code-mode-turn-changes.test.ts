import { execFileSync } from 'child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'fs';
import os from 'os';
import path from 'path';
import {
  DESKTOP_RUNNER_IPC_TURN_SNAPSHOT,
  DESKTOP_RUNNER_IPC_TURN_SNAPSHOT_CANCEL,
  DESKTOP_RUNNER_IPC_TURN_SNAPSHOT_RESULT,
} from '../shared/utils/desktopRunnerProtocol.js';
import { createEditorBridge } from './code-mode-editor-bridge.js';
import {
  parseEditorBridgeEvent,
  parseEditorBridgeRequest,
  type EditorBridgeEventBody,
  type TurnChangesSummary,
} from './code-mode-editor-protocol.js';
import { createTurnChanges, type TurnSnapshots } from './code-mode-turn-changes.js';

const TURN: TurnChangesSummary = {
  turnId: 't1',
  startedAt: '2026-12-03T10:00:00.000Z',
  finishedAt: '2026-12-03T10:01:00.000Z',
  files: [{ path: 'src/a.ts', status: 'modified', additions: 1, deletions: 0 }],
  truncated: false,
};

const flush = () => new Promise((r) => setTimeout(r, 0));

describe('turn change protocol', () => {
  it('parses the turn requests and refuses bad ids and paths', () => {
    expect(parseEditorBridgeRequest({ type: 'turns' })).toEqual({
      ok: true,
      value: { type: 'turns' },
    });
    expect(parseEditorBridgeRequest({ type: 'turnFile', turnId: 't1', path: 'src/a.ts' })).toEqual({
      ok: true,
      value: { type: 'turnFile', turnId: 't1', path: 'src/a.ts' },
    });
    expect(
      parseEditorBridgeRequest({ type: 'discardFile', turnId: 't1', path: 'a' }),
    ).toMatchObject({ ok: true });
    for (const path of ['/etc/passwd', '../x', 'a/../../b', 'C:/x', '']) {
      expect(parseEditorBridgeRequest({ type: 'discardFile', turnId: 't1', path }).ok).toBe(false);
    }
    expect(parseEditorBridgeRequest({ type: 'turnFile', turnId: '../t', path: 'a' }).ok).toBe(
      false,
    );
    expect(
      parseEditorBridgeRequest({ type: 'turnFile', turnId: 't1', path: 'a', at: 'end' }),
    ).toEqual({ ok: true, value: { type: 'turnFile', turnId: 't1', path: 'a', at: 'end' } });
    expect(
      parseEditorBridgeRequest({ type: 'turnFile', turnId: 't1', path: 'a', at: 'later' }).ok,
    ).toBe(false);
  });

  it('parses a turnChanges event and drops files that do not validate', () => {
    expect(parseEditorBridgeEvent({ type: 'turnChanges', id: 'e1', turn: TURN })).toEqual({
      type: 'turnChanges',
      id: 'e1',
      turn: TURN,
    });
    const bad = parseEditorBridgeEvent({
      type: 'turnChanges',
      id: 'e2',
      turn: {
        ...TURN,
        files: [
          ...TURN.files,
          { path: '/abs', status: 'added', additions: 1, deletions: 0 },
          { path: 'r.ts', status: 'renamed', additions: 0, deletions: 0 },
          { path: 'bin', status: 'added', additions: null, deletions: null },
        ],
      },
    });
    expect(bad?.type === 'turnChanges' && bad.turn.files.map((f) => f.path)).toEqual([
      'src/a.ts',
      'bin',
    ]);
    expect(bad?.type === 'turnChanges' && bad.turn.truncated).toBe(true);
    expect(parseEditorBridgeEvent({ type: 'turnRemoved', id: 'e4', turnId: 't1' })).toEqual({
      type: 'turnRemoved',
      id: 'e4',
      turnId: 't1',
    });
    expect(parseEditorBridgeEvent({ type: 'turnRemoved', id: 'e5', turnId: '../x' })).toBeNull();
    expect(parseEditorBridgeEvent({ type: 'turnChanges', id: 'e3', turn: { turnId: 1 } })).toBe(
      null,
    );
  });
});

function fakeSnapshots(overrides: Partial<TurnSnapshots> = {}): TurnSnapshots {
  return {
    recordTurnStart: vi.fn(async () => {}),
    recordTurnEnd: vi.fn(async () => true),
    deleteTurnSnapshot: vi.fn(async () => {}),
    readTurn: vi.fn(async () => TURN),
    listTurns: vi.fn(async () => [TURN]),
    readTurnFile: vi.fn(async () => ({ kind: 'text' as const, text: 'before' })),
    restoreTurnFile: vi.fn(async () => ({ ok: true as const })),
    isGitRepository: vi.fn(async () => true),
    initRepository: vi.fn(async () => {}),
    ...overrides,
  };
}

describe('a folder that is not a git repository', () => {
  function setup() {
    const snapshots = fakeSnapshots({ isGitRepository: vi.fn(async () => false) });
    const log = vi.fn();
    const push = vi.fn(async () => ({ ok: true as const }));
    const changes = createTurnChanges({ folderOf: () => '/home/me/notes', push, snapshots, log });
    return { snapshots, log, push, changes };
  }

  it('skips turn snapshots quietly', async () => {
    const t = setup();
    const replies: unknown[] = [];
    for (const phase of ['start', 'end'] as const) {
      t.changes.handleServerMessage(
        {
          type: DESKTOP_RUNNER_IPC_TURN_SNAPSHOT,
          id: phase,
          phase,
          sessionId: 's1',
          turnId: 't1',
          folder: '/home/me/notes',
        },
        (r) => replies.push(r),
      );
    }
    await flush();
    await flush();
    expect(replies).toHaveLength(2);
    expect(t.snapshots.recordTurnStart).not.toHaveBeenCalled();
    expect(t.snapshots.recordTurnEnd).not.toHaveBeenCalled();
    expect(t.push).not.toHaveBeenCalled();
    expect(t.log).not.toHaveBeenCalled();
  });

  it('answers the turn list with not-git, and initializes a repository on request', async () => {
    const t = setup();
    expect(await t.changes.turns('s1')).toEqual({
      ok: false,
      error: 'not-git',
      message: 'This folder is not a git repository.',
    });
    expect(await t.changes.initRepo('s1')).toEqual({ ok: true, value: null });
    expect(t.snapshots.initRepository).toHaveBeenCalledWith('/home/me/notes');
  });

  it('leaves a folder that already is a repository alone', async () => {
    const snapshots = fakeSnapshots();
    const changes = createTurnChanges({ folderOf: () => '/w', push: vi.fn(), snapshots });
    expect((await changes.initRepo('s1')).ok).toBe(true);
    expect(snapshots.initRepository).not.toHaveBeenCalled();
  });

  it('carries not-git and initRepo over the editor bridge', async () => {
    const t = setup();
    const bridge = createEditorBridge({
      focusPanelTab: () => true,
      loadContext: async () => ({ sessionId: 's1', card: null, epicId: null }),
      turns: {
        list: (id) => t.changes.turns(id),
        file: (id, turn, p) => t.changes.turnFile(id, turn, p),
        discard: (id, turn, p) => t.changes.discardFile(id, turn, p),
        initRepo: (id) => t.changes.initRepo(id),
      },
      newToken: () => 'tok',
    });
    const reg = bridge.register({ sessionId: 's1', hubUrl: 'http://127.0.0.1:1', projectId: 'p' });
    expect(await bridge.handle('tok', { type: 'turns' })).toEqual({
      status: 409,
      body: { ok: false, error: 'not-git', message: 'This folder is not a git repository.' },
    });
    expect(await bridge.handle('tok', { type: 'initRepo' })).toEqual({
      status: 200,
      body: { ok: true },
    });
    reg.revoke();
    await bridge.close();
  });
});

describe('turn snapshots requested by the bundled server', () => {
  function setup(snapshots = fakeSnapshots(), folder: string | null = '/work/s1') {
    const push = vi.fn(async (_s: string, _e: EditorBridgeEventBody) => ({ ok: true as const }));
    const replies: unknown[] = [];
    const changes = createTurnChanges({ folderOf: () => folder, push, snapshots });
    const ask = (phase: 'start' | 'end', extra: Record<string, unknown> = {}) =>
      changes.handleServerMessage(
        {
          type: DESKTOP_RUNNER_IPC_TURN_SNAPSHOT,
          id: `${phase}-1`,
          phase,
          sessionId: 's1',
          turnId: 't1',
          folder: '/work/s1',
          ...extra,
        },
        (r) => replies.push(r),
      );
    return { changes, push, replies, ask, snapshots };
  }

  it('answers once the start snapshot is written', async () => {
    let release!: () => void;
    const snapshots = fakeSnapshots({
      recordTurnStart: vi.fn(() => new Promise<void>((r) => (release = r))),
    });
    const { ask, replies } = setup(snapshots);
    expect(ask('start')).toBe(true);
    await flush();
    expect(replies).toEqual([]);
    release();
    await flush();
    await flush();
    expect(snapshots.recordTurnStart).toHaveBeenCalledWith('/work/s1', 's1', 't1', {
      signal: expect.any(AbortSignal),
    });
    expect(replies).toEqual([{ type: DESKTOP_RUNNER_IPC_TURN_SNAPSHOT_RESULT, id: 'start-1' }]);
  });

  it('pushes the finished turn to the editor after the end snapshot', async () => {
    const { ask, push, replies } = setup();
    ask('end');
    await vi.waitFor(() => expect(push).toHaveBeenCalled());
    expect(push).toHaveBeenCalledWith('s1', { type: 'turnChanges', turn: TURN });
    expect(replies).toHaveLength(1);
  });

  it('still answers when the snapshot fails, and pushes nothing', async () => {
    const snapshots = fakeSnapshots({
      recordTurnEnd: vi.fn(async () => {
        throw new Error('not a git repository');
      }),
    });
    const { ask, push, replies } = setup(snapshots);
    ask('end');
    await vi.waitFor(() => expect(replies).toHaveLength(1));
    await flush();
    expect(push).not.toHaveBeenCalled();
  });

  it('does not push when no Code mode window is open', async () => {
    const { ask, push, replies } = setup(fakeSnapshots(), null);
    ask('end');
    await vi.waitFor(() => expect(replies).toHaveLength(1));
    await flush();
    expect(push).not.toHaveBeenCalled();
  });

  it('drops a start snapshot that finishes after the server stopped waiting', async () => {
    let release!: () => void;
    let signal: AbortSignal | undefined;
    const snapshots = fakeSnapshots({
      recordTurnStart: vi.fn((_f, _s, _t, opts) => {
        signal = opts?.signal;
        return new Promise<void>((r) => (release = r));
      }),
    });
    const { ask, changes, replies } = setup(snapshots);
    ask('start');
    await flush();
    changes.handleServerMessage(
      { type: DESKTOP_RUNNER_IPC_TURN_SNAPSHOT_CANCEL, id: 'start-1' },
      () => {},
    );
    expect(signal?.aborted).toBe(true);
    expect(snapshots.deleteTurnSnapshot).not.toHaveBeenCalled();
    // Main's git finishes late and writes the ref anyway: it is deleted.
    release();
    await vi.waitFor(() =>
      expect(snapshots.deleteTurnSnapshot).toHaveBeenCalledWith('/work/s1', 's1', 't1', 'start'),
    );
    expect(replies).toHaveLength(1);
  });

  it('drops an end snapshot whose reply crossed the cancel, and pushes nothing for it', async () => {
    let release!: (v: boolean) => void;
    const snapshots = fakeSnapshots({
      recordTurnEnd: vi.fn(() => new Promise<boolean>((r) => (release = r))),
    });
    const { ask, changes, push, replies } = setup(snapshots);
    ask('end');
    await flush();
    changes.handleServerMessage(
      { type: DESKTOP_RUNNER_IPC_TURN_SNAPSHOT_CANCEL, id: 'end-1' },
      () => {},
    );
    release(true);
    await vi.waitFor(() => expect(replies).toHaveLength(1));
    await vi.waitFor(() =>
      expect(snapshots.deleteTurnSnapshot).toHaveBeenCalledWith('/work/s1', 's1', 't1', 'end'),
    );
    expect(push).not.toHaveBeenCalled();
  });

  it('pushes nothing when the cancel lands while the finished turn is being read', async () => {
    let releaseRead!: (t: TurnChangesSummary) => void;
    const snapshots = fakeSnapshots({
      readTurn: vi.fn(() => new Promise<TurnChangesSummary>((r) => (releaseRead = r))),
    });
    const { ask, changes, push, replies } = setup(snapshots);
    ask('end');
    await vi.waitFor(() => expect(snapshots.readTurn).toHaveBeenCalled());
    expect(replies).toHaveLength(1);
    changes.handleServerMessage(
      { type: DESKTOP_RUNNER_IPC_TURN_SNAPSHOT_CANCEL, id: 'end-1' },
      () => {},
    );
    releaseRead(TURN);
    await vi.waitFor(() =>
      expect(snapshots.deleteTurnSnapshot).toHaveBeenCalledWith('/work/s1', 's1', 't1', 'end'),
    );
    await flush();
    expect(push).not.toHaveBeenCalled();
  });

  it('takes back a turn already pushed when the cancel arrives afterwards', async () => {
    const { ask, changes, push } = setup();
    ask('end');
    await vi.waitFor(() =>
      expect(push).toHaveBeenCalledWith('s1', { type: 'turnChanges', turn: TURN }),
    );
    changes.handleServerMessage(
      { type: DESKTOP_RUNNER_IPC_TURN_SNAPSHOT_CANCEL, id: 'end-1' },
      () => {},
    );
    await vi.waitFor(() =>
      expect(push).toHaveBeenLastCalledWith('s1', { type: 'turnRemoved', turnId: 't1' }),
    );
  });

  it('drops a snapshot already answered when the cancel arrives afterwards', async () => {
    const { ask, changes, replies, snapshots } = setup();
    ask('start');
    await vi.waitFor(() => expect(replies).toHaveLength(1));
    changes.handleServerMessage(
      { type: DESKTOP_RUNNER_IPC_TURN_SNAPSHOT_CANCEL, id: 'start-1' },
      () => {},
    );
    await vi.waitFor(() => expect(snapshots.deleteTurnSnapshot).toHaveBeenCalledTimes(1));
    // A cancel for an unknown request is ignored.
    changes.handleServerMessage(
      { type: DESKTOP_RUNNER_IPC_TURN_SNAPSHOT_CANCEL, id: 'zzz' },
      () => {},
    );
    await flush();
    expect(snapshots.deleteTurnSnapshot).toHaveBeenCalledTimes(1);
  });

  it('answers malformed requests without snapshotting, and ignores other messages', async () => {
    const { ask, replies, snapshots, changes } = setup();
    ask('start', { folder: 'relative/path' });
    ask('start', { turnId: '../../x' });
    await flush();
    expect(snapshots.recordTurnStart).not.toHaveBeenCalled();
    expect(replies).toHaveLength(2);
    expect(changes.handleServerMessage({ type: 'something-else' }, () => {})).toBe(false);
  });
});

describe('turn requests over the editor bridge', () => {
  function bridgeWith(snapshots = fakeSnapshots(), folder: string | null = '/work/s1') {
    const changes = createTurnChanges({
      folderOf: () => folder,
      push: async () => ({ ok: true }),
      snapshots,
    });
    const bridge = createEditorBridge({
      focusPanelTab: () => true,
      loadContext: async () => ({ sessionId: 's1', card: null, epicId: null }),
      turns: {
        list: (s) => changes.turns(s),
        file: (s, t, p, at) => changes.turnFile(s, t, p, at),
        discard: (s, t, p) => changes.discardFile(s, t, p),
      },
      newToken: () => 'tok',
    });
    bridge.register({ sessionId: 's1', hubUrl: 'https://hub.example.com', projectId: 'p' });
    return { bridge, snapshots };
  }

  it('lists turns and serves turn-start content', async () => {
    const { bridge } = bridgeWith();
    expect(await bridge.handle('tok', { type: 'turns' })).toEqual({
      status: 200,
      body: { ok: true, turns: [TURN] },
    });
    expect(
      await bridge.handle('tok', { type: 'turnFile', turnId: 't1', path: 'src/a.ts' }),
    ).toEqual({ status: 200, body: { ok: true, file: { kind: 'text', text: 'before' } } });
  });

  it('reads the end snapshot when asked', async () => {
    const { bridge, snapshots } = bridgeWith();
    await bridge.handle('tok', { type: 'turnFile', turnId: 't1', path: 'src/a.ts', at: 'end' });
    expect(snapshots.readTurnFile).toHaveBeenLastCalledWith(
      expect.any(String),
      's1',
      't1',
      'src/a.ts',
      'end',
    );
  });

  it('says when the window is closed or the turn is gone', async () => {
    const closed = bridgeWith(fakeSnapshots(), null).bridge;
    expect(await closed.handle('tok', { type: 'turns' })).toMatchObject({
      status: 404,
      body: { error: 'no-window' },
    });
    const gone = bridgeWith(fakeSnapshots({ readTurnFile: vi.fn(async () => null) })).bridge;
    expect(
      await gone.handle('tok', { type: 'turnFile', turnId: 't1', path: 'src/a.ts' }),
    ).toMatchObject({ status: 404, body: { error: 'no-turn' } });
  });

  it('only discards files in the turn, through main', async () => {
    const { bridge, snapshots } = bridgeWith();
    expect(
      await bridge.handle('tok', { type: 'discardFile', turnId: 't1', path: 'src/other.ts' }),
    ).toMatchObject({
      status: 400,
      body: { message: 'src/other.ts did not change in that turn.' },
    });
    expect(snapshots.restoreTurnFile).not.toHaveBeenCalled();
  });
});

describe('discarding a file against a real repository', () => {
  const ENV = { ...process.env, AGENT_HUB_SESSION_ID: '' };
  let repo: string;
  const sh = (...args: string[]) =>
    execFileSync('git', args, { cwd: repo, env: ENV, encoding: 'utf8' });
  const write = (rel: string, text: string) => {
    mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
    writeFileSync(path.join(repo, rel), text);
  };

  beforeEach(() => {
    repo = mkdtempSync(path.join(os.tmpdir(), 'turn-discard-'));
    sh('init', '-q', '-b', 'main');
    write('src/move-me.ts', 'content long enough for git to call this a rename\n');
    write('src/edit.ts', 'before\n');
    sh('add', '.');
    sh('-c', 'user.email=a@b', '-c', 'user.name=a', 'commit', '-qm', 'init');
  });
  afterEach(() => rmSync(repo, { recursive: true, force: true }));

  async function runTurn(edit: () => void) {
    const changes = createTurnChanges({
      folderOf: () => repo,
      push: async () => ({ ok: true }),
    });
    await changes.turnStarted('s1', 't1', repo);
    edit();
    await changes.turnEnded('s1', 't1', repo);
    return changes;
  }

  it('puts a renamed file back under its old name', async () => {
    const changes = await runTurn(() => {
      execFileSync('mv', [path.join(repo, 'src/move-me.ts'), path.join(repo, 'src/moved.ts')]);
    });
    expect(await changes.discardFile('s1', 't1', 'src/moved.ts')).toEqual({
      ok: true,
      value: null,
    });
    expect(existsSync(path.join(repo, 'src/moved.ts'))).toBe(false);
    expect(readFileSync(path.join(repo, 'src/move-me.ts'), 'utf8')).toContain('rename');
  });

  it('refuses a discard that a symlinked folder would send into .git', async () => {
    write('src/config', 'old project config\n');
    sh('add', '.');
    sh('-c', 'user.email=a@b', '-c', 'user.name=a', 'commit', '-qm', 'config');
    const gitConfig = readFileSync(path.join(repo, '.git', 'config'), 'utf8');
    const changes = await runTurn(() => {
      rmSync(path.join(repo, 'src'), { recursive: true });
      symlinkSync(path.join(repo, '.git'), path.join(repo, 'src'));
    });
    expect(await changes.discardFile('s1', 't1', 'src/config')).toMatchObject({
      ok: false,
      message: 'src/config leads into git metadata.',
    });
    expect(readFileSync(path.join(repo, '.git', 'config'), 'utf8')).toBe(gitConfig);
  });

  it('restores a modified file and removes an added one', async () => {
    const changes = await runTurn(() => {
      write('src/edit.ts', 'after\n');
      write('src/added.ts', 'new\n');
    });
    expect((await changes.discardFile('s1', 't1', 'src/edit.ts')).ok).toBe(true);
    expect((await changes.discardFile('s1', 't1', 'src/added.ts')).ok).toBe(true);
    expect(readFileSync(path.join(repo, 'src/edit.ts'), 'utf8')).toBe('before\n');
    expect(existsSync(path.join(repo, 'src/added.ts'))).toBe(false);
  });
});
