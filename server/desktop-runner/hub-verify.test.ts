import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DESKTOP_RUNNER_IPC_IN,
  DESKTOP_RUNNER_IPC_OUT,
  VERIFY_FEATURES_MAX,
  parseRunnerToHubFrame,
  type RunnerVerifyRecordFrame,
} from '../../shared/utils/desktopRunnerProtocol.js';
import {
  listVerificationEvidence,
  storeVerificationEvidence,
  type RecordVerificationDeps,
  type VerificationEvidenceRow,
} from '../verification-evidence.js';
import { answerVerifyFrame, createDesktopVerifyHub, evidenceForGate } from './hub-verify.js';
import type { VerificationEvidence } from '../verification-evidence.js';
import { createLocalRunnerHost, type LocalRunnerHostDeps } from './local-host.js';
import type { LocalPreviewDriveFn, LocalPreviewManager } from './local-preview.js';
import { runLocalPreviewReActStep } from './local-preview-react.js';
import { DesktopRunnerRegistry } from './registry.js';

const HUB = 'https://hub.example.com';
const OWNER = 'u1';
const MACHINE = 'm1';

const FEATURES_YAML = `version: 1
features:
  - id: kanban-board
    name: Kanban board
    route: /board
    steps: [Click New card and type a title]
    proof: [The card appears in To Do]
    paths: ['client/board/**']
  - id: wiki
    name: Wiki
    steps: [Open the wiki]
    proof: [Pages list renders]
    paths: ['client/wiki/**']
`;

function evidenceStore() {
  const rows: VerificationEvidenceRow[] = [];
  const saved: Array<{ filename: string; contentType: string; body: Buffer }> = [];
  let seq = 0;
  const deps = {
    stmts: {
      getVerificationEvidenceBySession: {
        all: (sessionId: string) => rows.filter((r) => r.session_id === sessionId).reverse(),
      },
      insertVerificationEvidence: {
        run: (...a: unknown[]) => {
          rows.push({
            id: a[0],
            session_id: a[1],
            artifact_id: a[2],
            feature_id: a[3],
            feature_name: a[4],
            proof: a[5],
            result: a[6],
            commit_sha: a[7],
            fingerprint: a[8],
            note: a[9],
            created_by: a[10],
            created_at: `2026-12-02 10:00:0${seq++}`,
          } as VerificationEvidenceRow);
        },
      },
    },
    saveArtifact: vi.fn(
      async (_d: unknown, a: { filename: string; contentType: string; body: Buffer }) => {
        saved.push(a);
        return { id: `art-${saved.length}` };
      },
    ),
  } as unknown as RecordVerificationDeps;
  return { deps, rows, saved };
}

function runnerSession(id: string, machine = MACHINE) {
  return {
    id,
    agent_id: 'cloud-dev',
    runner_kind: 'desktop',
    runner_machine_id: machine,
    runner_machine_name: 'Ana Mac',
    deleted_at: null,
  };
}

describe('answerVerifyFrame', () => {
  const store = vi.fn(async () => 'e1');
  const base = {
    getSession: (id: string) =>
      id === 'cloud' ? { ...runnerSession(id), runner_kind: null } : runnerSession(id),
    ownerOf: () => OWNER,
    store,
    list: () => [],
  };
  const record: RunnerVerifyRecordFrame = {
    type: 'verify-record',
    requestId: 'r1',
    sessionId: 's1',
    featureId: 'kanban-board',
    featureName: 'Kanban board',
    proof: [],
    result: 'pass',
    headSha: null,
    fingerprint: 'f',
    note: null,
    screenshot: null,
    features: [{ featureId: 'kanban-board', fingerprint: 'f' }],
  };

  it('refuses sessions that do not run on the sending machine for its user', async () => {
    for (const [user, machine, sessionId] of [
      ['u2', MACHINE, 's1'],
      [OWNER, 'm2', 's1'],
      [OWNER, MACHINE, 'cloud'],
    ] as const) {
      const r = await answerVerifyFrame(base as never, user, machine, { ...record, sessionId });
      expect(r).toMatchObject({ ok: false, error: 'Session not found on the Hub.', evidence: [] });
    }
    expect(store).not.toHaveBeenCalled();
  });

  it('stores the evidence for the session agent and answers with the id', async () => {
    const r = await answerVerifyFrame(base as never, OWNER, MACHINE, record);
    expect(r).toMatchObject({ ok: true, recordedId: 'e1', requestId: 'r1' });
    expect(store).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: 's1', createdBy: 'cloud-dev', fingerprint: 'f' }),
    );
  });
});

describe('answerVerifyFrame: unverifiable needs a note', () => {
  it.each([null, '   '])(
    'persists nothing for an unverifiable frame with note %j',
    async (note) => {
      const evidence = evidenceStore();
      const store = vi.fn((input: Parameters<typeof storeVerificationEvidence>[1]) =>
        storeVerificationEvidence(evidence.deps, input),
      );
      const r = await answerVerifyFrame(
        {
          getSession: (id: string) => runnerSession(id),
          ownerOf: () => OWNER,
          store,
          list: () => [],
        } as never,
        OWNER,
        MACHINE,
        {
          type: 'verify-record',
          requestId: 'r1',
          sessionId: 's1',
          featureId: 'kanban-board',
          featureName: 'Kanban board',
          proof: [],
          result: 'unverifiable',
          headSha: null,
          fingerprint: 'f',
          note,
          screenshot: null,
          features: [{ featureId: 'kanban-board', fingerprint: 'f' }],
        },
      );
      expect(r).toMatchObject({ ok: false });
      expect(evidence.rows).toHaveLength(0);
    },
  );

  it('the storage boundary itself refuses an unverifiable row without a note', async () => {
    const evidence = evidenceStore();
    await expect(
      storeVerificationEvidence(evidence.deps, {
        sessionId: 's1',
        feature: { id: 'f', name: 'F', proof: [] },
        result: 'unverifiable',
        headSha: null,
        fingerprint: 'fp',
        note: ' ',
      }),
    ).rejects.toThrow(/note/);
    expect(evidence.rows).toHaveLength(0);
  });
});

describe('evidenceForGate', () => {
  const row = (id: string, featureId: string, fingerprint: string): VerificationEvidence =>
    ({ id, featureId, fingerprint }) as VerificationEvidence;

  it("returns each requested feature's newest and newest-fresh rows, past any row count", () => {
    // Newest first: 300 board rows, then an older fresh wiki row and an older stale one.
    const all = [
      ...Array.from({ length: 300 }, (_, i) => row(`b${i}`, 'board', `fp-${i}`)),
      row('w-new', 'wiki', 'wiki-old'),
      row('w-fresh', 'wiki', 'wiki-now'),
      row('w-oldest', 'wiki', 'wiki-now'),
    ];
    const picked = evidenceForGate(all, [
      { featureId: 'board', fingerprint: 'fp-150' },
      { featureId: 'wiki', fingerprint: 'wiki-now' },
    ]);
    expect(picked.map((e) => e.id)).toEqual(['b0', 'b150', 'w-new', 'w-fresh']);
  });
});

describe('desktop-run verify round trip (fake runner transport)', () => {
  let dir: string;
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.email=t@e.st', '-c', 'user.name=t', ...args], {
      cwd: dir,
      stdio: 'pipe',
    });

  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'verify-rt-'));
    git('init', '-q', '-b', 'main');
    mkdirSync(path.join(dir, '.agent-hub'));
    mkdirSync(path.join(dir, 'client/board'), { recursive: true });
    mkdirSync(path.join(dir, 'client/wiki'), { recursive: true });
    writeFileSync(path.join(dir, 'client/wiki/Wiki.tsx'), 'v1');
    writeFileSync(path.join(dir, '.agent-hub/features.yaml'), FEATURES_YAML);
    writeFileSync(path.join(dir, 'client/board/Board.tsx'), 'v1');
    git('add', '-A');
    git('commit', '-q', '-m', 'base');
    git('update-ref', 'refs/remotes/origin/main', 'HEAD');
    // The session's change: the board feature is touched.
    writeFileSync(path.join(dir, 'client/board/Board.tsx'), 'v2');
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function wire() {
    const store = evidenceStore();
    const registry = new DesktopRunnerRegistry();
    createDesktopVerifyHub({
      registry,
      getSession: (id) => runnerSession(id) as never,
      ownerOf: () => OWNER,
      store: (input) => storeVerificationEvidence(store.deps, input),
      list: (sessionId) => listVerificationEvidence(store.deps.stmts, sessionId),
      logger: { warn: () => {} },
    });
    const upFrames: unknown[] = [];
    const ref: { host?: ReturnType<typeof createLocalRunnerHost> } = {};
    const registration = registry.register(
      {
        userId: OWNER,
        machineId: MACHINE,
        machineName: 'Ana Mac',
        appVersion: '1.0.0',
        folders: [{ remoteProjectId: 'cloud-proj', folderName: 'app' }],
        capabilities: ['preview', 'preview-verify'],
      },
      {
        // Hub to machine: what Electron main forwards to the local server.
        send: (frame) => {
          queueMicrotask(() =>
            ref.host!.handleMessage({
              type: DESKTOP_RUNNER_IPC_IN,
              hubUrl: HUB,
              hubId: 'h',
              frame,
            }),
          );
          return true;
        },
        close: () => {},
      },
    );
    const manager = {
      hubUrlOf: () => HUB,
      folderOf: () => dir,
      refresh: vi.fn(async () => ({
        sessionId: 's1',
        ports: [5173],
        server: 'idle',
        message: null,
        logTail: [],
        configuredPort: null,
        hasDevServer: false,
      })),
      snapshot: vi.fn(),
      start: vi.fn(),
    };
    const deps = {
      getProjects: () => [],
      getSession: () => undefined,
      createSession: vi.fn(),
      setSessionEngine: vi.fn(),
      setEngineSessionId: vi.fn(),
      isKnownEngine: () => true,
      handleChat: vi.fn(async () => {}),
      handleCancel: vi.fn(),
      isSessionBusy: () => false,
      addBroadcastTap: () => () => {},
      setSystemPrompt: vi.fn(),
      clearSystemPrompt: vi.fn(),
      ptyHost: { attach: vi.fn(), get: vi.fn() },
      // Machine to Hub: parsed the way the Hub socket parses runner frames.
      send: (msg: { type: string; frame?: unknown }) => {
        if (msg.type !== DESKTOP_RUNNER_IPC_OUT) return;
        const parsed = parseRunnerToHubFrame(JSON.stringify(msg.frame));
        if (!parsed.ok) throw new Error(parsed.error);
        upFrames.push(parsed.frame);
        registration.handleFrame(parsed.frame);
      },
      createPreview: () => manager as unknown as LocalPreviewManager,
      verifyTimeoutMs: 2_000,
      logger: { warn: () => {} },
    } as unknown as LocalRunnerHostDeps;
    const host = createLocalRunnerHost(deps);
    ref.host = host;
    const drive = vi.fn<LocalPreviewDriveFn>(async (req) => ({
      ok: true,
      op: req.op,
      data: { mime: 'image/jpeg', width: 1280, height: 800 },
      imageBase64: Buffer.from('jpeg-bytes').toString('base64'),
      url: 'http://localhost:5173/board',
    }));
    const step = (input: Record<string, unknown>) =>
      runLocalPreviewReActStep('s1', input as never, {
        manager: manager as never,
        drive,
        verification: host.verification,
      });
    return { store, step, drive, upFrames, host };
  }

  it('records the screenshot and result on the Hub and answers in the cloud format', async () => {
    const t = wire();
    const before = await t.step({ op: 'verify_status' });
    expect(before.hostExit).toBe(0);
    expect(before.hostDetail).toBe('verify_status:needs_verification');
    expect(before.markdown).toContain('### Kanban board (`kanban-board`): missing');

    const r = await t.step({
      op: 'verify',
      feature: 'kanban-board',
      result: 'pass',
      note: 'Card shows in To Do',
    });
    expect(r.hostExit).toBe(0);
    expect(r.hostDetail).toBe('verify:kanban-board:pass');
    expect(r.markdown).toContain('Recorded **pass** for Kanban board');
    expect(r.markdown).toContain('**passed**');
    expect(r.markdown).toContain('Surface: preview');
    expect(t.drive).toHaveBeenCalledWith(
      expect.objectContaining({ op: 'screenshot', origin: 'http://localhost:5173' }),
    );

    expect(t.store.rows).toHaveLength(1);
    expect(t.store.rows[0]).toMatchObject({
      session_id: 's1',
      feature_id: 'kanban-board',
      result: 'pass',
      note: 'Card shows in To Do',
      created_by: 'cloud-dev',
      artifact_id: 'art-1',
    });
    expect(t.store.saved[0]).toMatchObject({
      filename: 'verify-kanban-board-pass.jpg',
      contentType: 'image/jpeg',
    });
    expect(t.store.saved[0]!.body.toString()).toBe('jpeg-bytes');

    const after = await t.step({ op: 'verify_status' });
    expect(after.hostDetail).toBe('verify_status:passed');

    // Editing the feature's file again makes the evidence stale.
    writeFileSync(path.join(dir, 'client/board/Board.tsx'), 'v3');
    const stale = await t.step({ op: 'verify_status' });
    expect(stale.markdown).toContain('`kanban-board`): stale');
  });

  it('keeps every touched feature current however many checks another feature records', async () => {
    const t = wire();
    writeFileSync(path.join(dir, 'client/wiki/Wiki.tsx'), 'v2');
    const wiki = await t.step({ op: 'verify', feature: 'wiki', result: 'pass' });
    expect(wiki.hostExit).toBe(0);
    // 250 later checks of the board, all newer than the wiki's evidence.
    for (let i = 0; i < 250; i++) {
      t.store.deps.stmts.insertVerificationEvidence.run(
        `board-${i}`,
        's1',
        null,
        'kanban-board',
        'Kanban board',
        '[]',
        'fail',
        null,
        `old-${i}`,
        null,
        'cloud-dev',
      );
    }
    const status = await t.step({ op: 'verify_status' });
    expect(status.markdown).toContain('### Wiki (`wiki`): passed');
    expect(status.markdown).toContain('### Kanban board (`kanban-board`): stale');
    const asked = t.upFrames.at(-1) as { type: string; features: unknown[] };
    expect(asked.type).toBe('verify-evidence');
    expect(asked.features).toHaveLength(2);
  });

  it('evaluates every touched feature when the scope is larger than one request', async () => {
    const n = VERIFY_FEATURES_MAX + 5;
    const yaml = ['version: 1', 'features:'];
    for (let i = 0; i < n; i++) {
      yaml.push(
        `  - id: f${i}`,
        `    name: Feature ${i}`,
        '    steps: [Open it]',
        '    proof: [It renders]',
        `    paths: ['client/f${i}/**']`,
      );
      mkdirSync(path.join(dir, `client/f${i}`), { recursive: true });
      writeFileSync(path.join(dir, `client/f${i}/F.tsx`), 'new');
    }
    writeFileSync(path.join(dir, '.agent-hub/features.yaml'), `${yaml.join('\n')}\n`);
    const t = wire();
    const last = `f${n - 1}`;
    const r = await t.step({ op: 'verify', feature: last, result: 'pass' });
    expect(r.hostExit).toBe(0);
    expect(r.markdown).toContain(`(\`${last}\`): passed`);
    const status = await t.step({ op: 'verify_status' });
    expect(status.markdown).toContain(`### Feature ${n - 1} (\`${last}\`): passed`);
    expect(status.markdown).toContain('### Feature 0 (`f0`): missing');
    const batches = t.upFrames.filter(
      (f) => (f as { type: string }).type === 'verify-evidence',
    ) as Array<{ features: Array<{ featureId: string }> }>;
    // Two batches after the record, two for verify_status; none over the cap.
    expect(batches).toHaveLength(4);
    for (const b of batches) expect(b.features.length).toBeLessThanOrEqual(VERIFY_FEATURES_MAX);
    const statusIds = [...batches[2]!.features, ...batches[3]!.features].map((f) => f.featureId);
    expect(new Set(statusIds).size).toBe(n);
  }, 30_000);

  it('records nothing for an unknown feature and never reaches the Hub', async () => {
    const t = wire();
    const r = await t.step({ op: 'verify', feature: 'nope', result: 'pass' });
    expect(r.hostExit).toBe(1);
    expect(r.markdown).toContain('No feature matches "nope"');
    expect(t.upFrames).toHaveLength(0);
    expect(t.drive).not.toHaveBeenCalled();
  });

  it('says verify is unavailable when no Hub connection can record it', async () => {
    const t = wire();
    const r = await runLocalPreviewReActStep(
      's1',
      { op: 'verify_status' },
      {
        manager: { refresh: vi.fn(), snapshot: vi.fn(), start: vi.fn() } as never,
        drive: vi.fn(),
      },
    );
    expect(r.hostDetail).toBe('verify_unavailable_desktop');
    expect(t.upFrames).toHaveLength(0);
  });
});
