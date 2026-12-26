import { build } from 'esbuild';
import path from 'path';
import { fileURLToPath } from 'url';
import type * as vscode from 'vscode';
import { memento, mockState, resetVscodeMock } from '../test/vscode-mock.js';
import { activate } from './extension.js';
import { createShipStateStore, describeShipStateChange } from './ship-state.js';
import type { BridgeSend } from './bridge-client.js';
import {
  SHIP_STATE_VERSION,
  type EditorBridgeEvent,
  type ShipState,
} from '../../code-mode-editor-protocol.js';

const BASE: ShipState = {
  version: SHIP_STATE_VERSION,
  sessionId: 's1',
  hubReachable: true,
  run: {
    id: 'run-1',
    status: 'running',
    phase: 'tasks',
    level: 'push',
    startedAt: '2026-12-04T10:00:00.000Z',
    finishedAt: null,
    active: true,
    outcome: null,
    failureReason: null,
    prUrl: null,
    reviewerVerdict: null,
    pushedLevel: null,
    ranOn: null,
    prMerge: null,
  },
  jobs: [{ name: 'unit', shard: '1/2', status: 'running', durationMs: null, logStepIndex: 0 }],
  failures: [],
  findings: [],
};

const FINISHED: ShipState = {
  ...BASE,
  run: { ...BASE.run!, status: 'failed', active: false, outcome: 'failed', failureReason: 'ci' },
  jobs: [{ name: 'unit', shard: '1/2', status: 'failed', durationMs: 42_000, logStepIndex: 1 }],
  failures: [
    {
      job: 'unit',
      shard: '1/2',
      kind: 'test',
      message: 'unit (1/2): vitest failed with exit code 1',
    },
  ],
  findings: [
    {
      id: 'f1',
      severity: 6,
      body: 'Missing null check\nDetails',
      status: 'open',
      round: 1,
      location: { path: 'src/a.ts', line: 3 },
      replies: [],
    },
  ],
};

describe('ship state store', () => {
  it('fires a change event only when the state differs', () => {
    const store = createShipStateStore();
    const seen: Array<[ShipState, ShipState | null]> = [];
    const sub = store.onDidChange((next, prev) => seen.push([next, prev]));
    expect(store.set(BASE)).toBe(true);
    expect(store.set(JSON.parse(JSON.stringify(BASE)) as ShipState)).toBe(false);
    expect(store.set(FINISHED)).toBe(true);
    expect(seen).toEqual([
      [BASE, null],
      [FINISHED, BASE],
    ]);
    expect(store.current()).toBe(FINISHED);
    sub.dispose();
    store.set(BASE);
    expect(seen).toHaveLength(2);
  });

  it('describes phase changes, job results, failures and findings', () => {
    expect(describeShipStateChange(null, BASE)).toEqual([
      'Finalize run run-1: running (tasks), level push.',
      'Job unit (1/2): running.',
    ]);
    expect(describeShipStateChange(BASE, FINISHED)).toEqual([
      'Finalize: failed (tasks).',
      'Finalize failed: ci.',
      'Job unit (1/2): failed in 42s.',
      'Failure [test] unit (1/2): vitest failed with exit code 1.',
      'Review finding (open, severity 6) at src/a.ts:3: Missing null check',
    ]);
    expect(describeShipStateChange(FINISHED, { ...FINISHED, hubReachable: false })).toEqual([
      'Hub unreachable; showing the last state.',
    ]);
    expect(describeShipStateChange(null, { ...BASE, run: null, jobs: [] })).toEqual([
      'Finalize: no run for this session yet.',
    ]);
    const offline: ShipState = { ...BASE, hubReachable: false, run: null, jobs: [] };
    expect(describeShipStateChange(null, offline)).toEqual([
      'Hub unreachable; Finalize state will show once it answers.',
    ]);
    expect(describeShipStateChange(offline, BASE)).toEqual([
      'Hub reachable again.',
      'Finalize run run-1: running (tasks), level push.',
      'Job unit (1/2): running.',
    ]);
    expect(
      describeShipStateChange(BASE, {
        ...BASE,
        failures: [
          {
            job: 'unit',
            shard: '1/2',
            kind: 'test',
            message: 'expected 1 to be 2',
            test: 'adds',
            location: { path: 'src/a.test.ts', line: 12 },
          },
        ],
      }),
    ).toEqual(['Failure [test] adds: expected 1 to be 2 at src/a.test.ts:12.']);
  });
});

describe('extension ship state', () => {
  beforeEach(() => resetVscodeMock());

  it('loads the state at activation, takes pushed states, and logs changes', async () => {
    let pushEvent: ((event: EditorBridgeEvent) => void) | null = null;
    const send = vi.fn<BridgeSend>(async (msg) =>
      msg.type === 'shipState' ? { ok: true, shipState: BASE } : { ok: true },
    );
    mockState.workspaceFolders = [{ uri: { fsPath: '/work/s1' } }];
    const api = activate(
      { subscriptions: [], workspaceState: memento() } as unknown as vscode.ExtensionContext,
      {
        send,
        watchBranch: () => ({ current: () => 'main', dispose: () => {} }),
        connectEvents: (onEvent) => {
          pushEvent = onEvent;
          return { dispose: () => {} };
        },
      },
    );
    await vi.waitFor(() => expect(api.shipState.current()).toEqual(BASE));
    expect(send).toHaveBeenCalledWith({ type: 'shipState' });
    pushEvent!({ type: 'shipState', id: 'e7', state: FINISHED });
    expect(api.shipState.current()).toEqual(FINISHED);
    expect(send).toHaveBeenCalledWith({ type: 'ack', id: 'e7' });
    // A replay of the same state after a reconnect logs nothing new.
    pushEvent!({ type: 'shipState', id: 'e8', state: FINISHED });
    const lines = mockState.output.get('Agent Hub') ?? [];
    expect(lines[0]).toBe('Finalize run run-1: running (tasks), level push.');
    expect(lines).toContain('Review finding (open, severity 6) at src/a.ts:3: Missing null check');
    expect(lines.filter((l) => l.startsWith('Failure'))).toHaveLength(1);
  });
});

describe('bundled protocol', () => {
  it('bundles only itself and the shared labels, with no runtime dependencies', async () => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const result = await build({
      entryPoints: [path.join(here, '..', '..', 'code-mode-editor-protocol.ts')],
      bundle: true,
      platform: 'node',
      format: 'cjs',
      target: 'node20',
      write: false,
      metafile: true,
    });
    // Other shared modules may only be imported as types, which add no code to the bundle.
    expect(
      Object.keys(result.metafile.inputs)
        .map((file) => path.basename(file))
        .sort(),
    ).toEqual(['code-mode-editor-protocol.ts', 'sessionLabels.ts']);
    for (const output of Object.values(result.metafile.outputs)) {
      expect(output.imports).toEqual([]);
    }
  });
});
