import type * as vscode from 'vscode';
import {
  CodeActionKind,
  Diagnostic,
  DiagnosticSeverity,
  fireDocumentEdit,
  mockState,
  Position,
  Range,
  resetVscodeMock,
  Uri,
} from '../test/vscode-mock.js';
import type {
  EditorBridgeRequest,
  EditorBridgeResponse,
  ShipFailure,
  ShipJob,
  ShipRun,
  ShipState,
} from '../../code-mode-editor-protocol.js';
import { SHIP_STATE_VERSION } from '../../code-mode-editor-protocol.js';
import type { BridgeSend } from './bridge-client.js';
import { CI_COMMANDS, CI_DIAGNOSTICS_NAME, registerCiFailures } from './ci-diagnostics.js';
import { CHAT_TEXT_MAX, LINE_END } from './ci-failures.js';
import { CHECKS_VIEW_ID, type ChecksNode } from './checks-tree.js';
import { registerReviewFindings } from './review-threads.js';
import { createShipStateStore } from './ship-state.js';

const FOLDER = '/work/s1';
const uri = (rel: string) => Uri.file(`${FOLDER}/${rel}`).toString();

function run(over: Partial<ShipRun> = {}): ShipRun {
  return {
    id: 'run-1',
    status: 'failed',
    phase: 'tasks',
    level: 'manual',
    startedAt: '2026-12-04T10:00:00.000Z',
    finishedAt: '2026-12-04T10:05:00.000Z',
    active: false,
    outcome: 'failed',
    failureReason: null,
    prUrl: null,
    reviewerVerdict: 'approved',
    pushedLevel: null,
    ranOn: null,
    prMerge: null,
    ...over,
  };
}

function job(name: string, over: Partial<ShipJob> = {}): ShipJob {
  return { name, shard: '', status: 'failed', durationMs: 1000, logStepIndex: 3, ...over };
}

const testFailure: ShipFailure = {
  job: 'server-tests',
  shard: null,
  kind: 'test',
  message: 'expected 2 to be 3',
  test: 'adds numbers',
  location: { path: 'server/math.test.ts', line: 12 },
};
const lintFailure: ShipFailure = {
  job: 'lint',
  shard: null,
  kind: 'lint',
  message: "'x' is defined but never used. (no-unused-vars)",
  location: { path: 'client/src/a.ts', line: 4, column: 7 },
};
const tscFailure: ShipFailure = {
  job: 'typecheck',
  shard: null,
  kind: 'typecheck',
  message: "TS2322: Type 'string' is not assignable to type 'number'.",
  location: { path: 'server/index.ts', line: 30, column: 5 },
};

function state(failures: ShipFailure[], over: Partial<ShipState> = {}): ShipState {
  const names = [...new Set(failures.map((f) => f.job).filter((n): n is string => !!n))];
  return {
    version: SHIP_STATE_VERSION,
    sessionId: 's1',
    hubReachable: true,
    run: run(),
    jobs: names.map((n) => job(n)),
    failures,
    findings: [],
    ...over,
  };
}

function harness(opts: { withReview?: boolean } = {}) {
  const requests: EditorBridgeRequest[] = [];
  const send = vi.fn<BridgeSend>(async (msg): Promise<EditorBridgeResponse> => {
    requests.push(msg);
    return { ok: true };
  });
  const store = createShipStateStore();
  const extContext = { subscriptions: [] as Array<{ dispose(): unknown }> };
  const ctx = extContext as unknown as vscode.ExtensionContext;
  const failures = registerCiFailures(ctx, { send, folder: FOLDER, store });
  if (opts.withReview) registerReviewFindings(ctx, { send, folder: FOLDER, store, failures });
  const collection = mockState.diagnosticCollections[0];
  const command = (id: string) => mockState.commands.get(id)!;
  return { requests, store, failures, collection, command, extContext };
}

beforeEach(() => resetVscodeMock());

describe('Agent Hub checks diagnostics', () => {
  it('puts test, lint and typecheck failures on their lines with the job as source', () => {
    const h = harness();
    h.store.set(state([testFailure, lintFailure, tscFailure]));
    expect(h.collection.name).toBe(CI_DIAGNOSTICS_NAME);

    const [t] = h.collection.get(Uri.file(`${FOLDER}/server/math.test.ts`))!;
    expect(t.range).toEqual(new Range(new Position(11, 0), new Position(11, LINE_END)));
    expect(t.severity).toBe(DiagnosticSeverity.Error);
    expect(t.source).toBe('server-tests');
    expect(t.code).toBe('adds numbers');
    expect(t.message).toBe('adds numbers: expected 2 to be 3');

    const [l] = h.collection.get(Uri.file(`${FOLDER}/client/src/a.ts`))!;
    expect(l.range).toEqual(new Range(new Position(3, 6), new Position(3, 6)));
    expect(l.source).toBe('lint');
    expect(l.code).toBe('no-unused-vars');

    const [ts] = h.collection.get(Uri.file(`${FOLDER}/server/index.ts`))!;
    expect(ts.range.start).toEqual(new Position(29, 4));
    expect(ts.source).toBe('typecheck');
    expect(ts.code).toBe('TS2322');
  });

  it('puts a path-only failure on line 1 and a line-only failure on the whole line', () => {
    const h = harness();
    h.store.set(
      state([
        { job: 'lint', shard: 'node-22', kind: 'lint', message: 'bad', location: { path: 'a.ts' } },
        {
          job: 'lint',
          shard: 'node-22',
          kind: 'other',
          message: 'worse',
          location: { path: 'b.ts', line: 9 },
        },
      ]),
    );
    const [a] = h.collection.get(Uri.file(`${FOLDER}/a.ts`))!;
    expect(a.range).toEqual(new Range(new Position(0, 0), new Position(0, LINE_END)));
    expect(a.source).toBe('lint (node-22)');
    expect(a.code).toBeUndefined();
    const [b] = h.collection.get(Uri.file(`${FOLDER}/b.ts`))!;
    expect(b.range).toEqual(new Range(new Position(8, 0), new Position(8, LINE_END)));
  });

  it('clips long messages', () => {
    const h = harness();
    h.store.set(state([{ ...lintFailure, message: 'x'.repeat(5000) }]));
    const [d] = h.collection.get(Uri.file(`${FOLDER}/client/src/a.ts`))!;
    expect(d.message.length).toBeLessThanOrEqual(600);
    expect(d.message.endsWith('…')).toBe(true);
  });

  it('clears at once when a new run starts, then fills in as its jobs finish', () => {
    const h = harness();
    h.store.set(state([testFailure, lintFailure]));
    expect(h.collection.entries.size).toBe(2);

    h.store.set(
      state([], { run: run({ id: 'run-2', active: true, outcome: null, status: 'running' }) }),
    );
    expect(h.collection.entries.size).toBe(0);
    expect(h.collection.log).toContain('clear');

    h.store.set(
      state([tscFailure], {
        run: run({ id: 'run-2', active: true, outcome: null, status: 'running' }),
      }),
    );
    expect([...h.collection.entries.keys()]).toEqual([uri('server/index.ts')]);
  });

  it('is empty once a run passes', () => {
    const h = harness();
    h.store.set(state([testFailure]));
    h.store.set(state([], { run: run({ id: 'run-2', outcome: 'passed', status: 'pushed' }) }));
    expect(h.collection.entries.size).toBe(0);
    expect(h.failures.jobs()).toEqual([]);
  });

  it('touches only the files whose diagnostics changed', () => {
    const h = harness();
    h.store.set(state([testFailure, lintFailure]));
    h.collection.log.length = 0;
    // A new failure in another file arrives as another job finishes.
    h.store.set(state([testFailure, lintFailure, tscFailure]));
    expect(h.collection.log).toEqual([uri('server/index.ts')]);

    h.collection.log.length = 0;
    h.store.set(state([testFailure, tscFailure]));
    expect(h.collection.log).toEqual([`delete:${uri('client/src/a.ts')}`]);
  });

  it('moves diagnostics with edits and marks the results stale', () => {
    const h = harness({ withReview: true });
    h.store.set(state([tscFailure]));
    const tree = mockState.treeViews.find((v) => v.id === CHECKS_VIEW_ID)!;
    expect(tree.description).toBeUndefined();

    // Two lines inserted above line 30.
    fireDocumentEdit(`${FOLDER}/server/index.ts`, [
      { range: new Range(new Position(2, 0), new Position(2, 0)), text: 'a\nb\n' },
    ]);
    const [d] = h.collection.get(Uri.file(`${FOLDER}/server/index.ts`))!;
    expect(d.range.start).toEqual(new Position(31, 4));
    expect(h.failures.stale()).toBe(true);
    expect(h.failures.place(0)).toEqual({ path: 'server/index.ts', line: 32 });
    expect(tree.description).toMatch(/before your edits/);

    // The same run pushing the same failures keeps the moved diagnostic.
    h.store.set(state([tscFailure], { hubReachable: false }));
    expect(h.collection.get(Uri.file(`${FOLDER}/server/index.ts`))![0].range.start.line).toBe(31);

    // A new run is fresh again.
    h.store.set(state([tscFailure], { run: run({ id: 'run-2' }) }));
    expect(h.collection.get(Uri.file(`${FOLDER}/server/index.ts`))![0].range.start.line).toBe(29);
    expect(h.failures.stale()).toBe(false);
  });

  it('widens to the whole line when an edit lands before the error on its line', () => {
    const h = harness();
    h.store.set(state([tscFailure]));
    const file = `${FOLDER}/server/index.ts`;
    // Text inserted before column 5 on line 30.
    fireDocumentEdit(file, [
      { range: new Range(new Position(29, 0), new Position(29, 0)), text: 'const ' },
    ]);
    const [d] = h.collection.get(Uri.file(file))!;
    expect(d.range).toEqual(new Range(new Position(29, 0), new Position(29, LINE_END)));
  });

  it('widens to the whole line when the flagged text is replaced on the same line', () => {
    const h = harness();
    h.store.set(state([lintFailure]));
    const file = `${FOLDER}/client/src/a.ts`;
    fireDocumentEdit(file, [
      { range: new Range(new Position(3, 6), new Position(3, 7)), text: 'renamed' },
    ]);
    const [d] = h.collection.get(Uri.file(file))!;
    expect(d.range).toEqual(new Range(new Position(3, 0), new Position(3, LINE_END)));
  });

  it('keeps the columns for edits after the error on its line and for whole lines added above', () => {
    const h = harness();
    h.store.set(state([lintFailure]));
    const file = `${FOLDER}/client/src/a.ts`;
    fireDocumentEdit(file, [
      { range: new Range(new Position(3, 20), new Position(3, 20)), text: ' // note' },
    ]);
    fireDocumentEdit(file, [
      { range: new Range(new Position(3, 0), new Position(3, 0)), text: 'import x;\n' },
    ]);
    const [d] = h.collection.get(Uri.file(file))!;
    expect(d.range).toEqual(new Range(new Position(4, 6), new Position(4, 6)));
  });

  it('keeps moved diagnostics and places a later failure through the same edits', () => {
    const h = harness();
    const inProgress = run({ active: true, outcome: null, status: 'running' });
    h.store.set(state([tscFailure], { run: inProgress }));
    const file = `${FOLDER}/server/index.ts`;
    // Three lines added above line 30, then the text before the error edited.
    fireDocumentEdit(file, [
      { range: new Range(new Position(0, 0), new Position(0, 0)), text: 'a\nb\nc\n' },
    ]);
    // Another job finishes with a failure on line 40 of the same file.
    const later: ShipFailure = {
      ...tscFailure,
      job: 'typecheck-client',
      message: 'TS7006: Parameter implicitly has an any type.',
      location: { path: 'server/index.ts', line: 40, column: 3 },
    };
    h.store.set(state([tscFailure, later], { run: inProgress }));
    const [first, second] = h.collection.get(Uri.file(file))!;
    expect(first.range.start).toEqual(new Position(32, 4));
    expect(second.range.start).toEqual(new Position(42, 2));
    expect(h.failures.place(0)).toEqual({ path: 'server/index.ts', line: 33 });
    expect(h.failures.place(1)).toEqual({ path: 'server/index.ts', line: 43 });
    expect(h.failures.stale()).toBe(true);
  });

  it('places the first failure in a file edited earlier in the run through those edits', () => {
    const h = harness();
    const inProgress = run({ active: true, outcome: null, status: 'running' });
    h.store.set(state([], { run: inProgress }));
    const file = `${FOLDER}/client/src/a.ts`;
    fireDocumentEdit(file, [
      { range: new Range(new Position(1, 0), new Position(2, 0)), text: '' },
    ]);
    fireDocumentEdit(file, [
      { range: new Range(new Position(2, 0), new Position(2, 0)), text: 'let ' },
    ]);
    h.store.set(state([lintFailure], { run: inProgress }));
    const [d] = h.collection.get(Uri.file(file))!;
    // Line 4 moved up to line 3, whose start was then edited: the whole line.
    expect(d.range).toEqual(new Range(new Position(2, 0), new Position(2, LINE_END)));
    expect(h.failures.stale()).toBe(true);
  });

  it('forgets the edit log when a new run starts', () => {
    const h = harness();
    h.store.set(state([]));
    fireDocumentEdit(`${FOLDER}/server/index.ts`, [
      { range: new Range(new Position(0, 0), new Position(0, 0)), text: 'a\n' },
    ]);
    h.store.set(state([tscFailure], { run: run({ id: 'run-2' }) }));
    const [d] = h.collection.get(Uri.file(`${FOLDER}/server/index.ts`))!;
    expect(d.range.start).toEqual(new Position(29, 4));
    expect(h.failures.stale()).toBe(false);
  });

  it('disposes the collection with the window', () => {
    const h = harness();
    h.store.set(state([testFailure]));
    for (const d of h.extContext.subscriptions) d.dispose();
    expect(h.collection.disposed).toBe(true);
    expect(h.collection.entries.size).toBe(0);
  });
});

describe('Failed checks in the checks view', () => {
  const noLocation: ShipFailure = {
    job: 'e2e',
    shard: '2',
    kind: 'other',
    message: 'e2e (2) failed with exit code 1',
  };

  function treeOf() {
    const tree = mockState.treeViews.find((v) => v.id === CHECKS_VIEW_ID)!;
    const children = (n?: ChecksNode) => tree.provider.getChildren(n) as ChecksNode[];
    return { tree, children, item: (n: ChecksNode) => tree.provider.getTreeItem(n) };
  }

  it('lists failed jobs with located and location-less failures, and a badge', () => {
    const h = harness({ withReview: true });
    h.store.set(
      state([lintFailure, noLocation], {
        jobs: [job('lint'), job('e2e', { shard: '2', logStepIndex: 5 })],
      }),
    );
    const { tree, children, item } = treeOf();
    const [group] = children();
    expect(item(group).label).toBe('Failed checks');
    const jobs = children(group);
    expect(jobs.map((j) => item(j).label)).toEqual(['lint', 'e2e (2)']);
    expect(item(jobs[1]).contextValue).toBe('agentHubFailedJob log');

    const [located] = children(jobs[0]);
    expect(item(located).description).toBe('client/src/a.ts:4');
    expect(item(located).command?.command).toBe(CI_COMMANDS.openFailure);

    const [loose] = children(jobs[1]);
    expect(item(loose).label).toBe('e2e (2) failed with exit code 1');
    expect(item(loose).description).toBe('other, no location');
    expect(item(loose).command).toBeUndefined();
    expect(item(loose).contextValue).toBe('agentHubFailure');

    expect(tree.badge).toEqual({ value: 2, tooltip: '2 failed checks' });
  });

  it('says how many failures are shown when the Hub capped them', () => {
    harness({ withReview: true }).store.set(
      state([lintFailure], { jobs: [job('lint', { failuresCapped: true })] }),
    );
    const { children, item } = treeOf();
    const [jobNode] = children(children()[0]);
    const rows = children(jobNode);
    expect(rows.at(-1)).toEqual({ kind: 'capped', key: expect.any(String) });
    expect(item(rows.at(-1)!).label).toMatch(/^Showing 1 failure; the Hub stored only some/);
  });

  it('opens a located failure at its line', async () => {
    const h = harness();
    h.store.set(state([lintFailure]));
    await h.command(CI_COMMANDS.openFailure)({ index: 0 });
    expect(mockState.shown[0]).toMatchObject({ path: `${FOLDER}/client/src/a.ts` });
    expect(mockState.shown[0].selection.start).toEqual(new Position(3, 6));
  });

  it('opens the job log in the panel', async () => {
    const h = harness({ withReview: true });
    h.store.set(state([noLocation], { jobs: [job('e2e', { shard: '2', logStepIndex: 5 })] }));
    const { children } = treeOf();
    const [jobNode] = children(children()[0]);
    await h.command(CI_COMMANDS.openJobLog)(jobNode);
    expect(h.requests).toEqual([
      {
        type: 'focusPanel',
        tab: 'chat',
        target: { log: { runId: 'run-1', stepIndex: 5, name: 'e2e (2)' } },
      },
    ]);
  });
});

describe('Send failure to chat', () => {
  it('is a quick fix on each Agent Hub checks diagnostic', async () => {
    const h = harness();
    h.store.set(state([lintFailure]));
    const [d] = h.collection.get(Uri.file(`${FOLDER}/client/src/a.ts`))!;
    const other = new Diagnostic(d.range, 'from eslint');
    const { provider, selector } = mockState.codeActionProviders[0];
    expect(selector).toEqual({ scheme: 'file' });
    const actions = provider.provideCodeActions(null, d.range, {
      diagnostics: [other, d],
    }) as Array<{ title: string; kind: CodeActionKind; command: { arguments: unknown[] } }>;
    expect(actions).toHaveLength(1);
    expect(actions[0].title).toBe('Send failure to chat');
    expect(actions[0].kind).toBe(CodeActionKind.QuickFix);

    await h.command(CI_COMMANDS.sendFailure)(...actions[0].command.arguments);
    expect(h.requests).toHaveLength(1);
    const req = h.requests[0] as Extract<EditorBridgeRequest, { type: 'askAgent' }>;
    expect(req.type).toBe('askAgent');
    expect(req.prompt).toContain('The Finalize check lint failed');
    expect(req.prompt).toContain('client/src/a.ts:4:7');
    expect(req.prompt).toContain("'x' is defined but never used. (no-unused-vars)");
  });

  it('sends all of a job’s failures in one capped message', async () => {
    const h = harness({ withReview: true });
    const many = Array.from({ length: 300 }, (_, i) => ({
      ...lintFailure,
      message: `problem ${i} ${'y'.repeat(100)}`,
      location: { path: 'client/src/a.ts', line: i + 1 },
    }));
    h.store.set(state(many));
    const tree = mockState.treeViews.find((v) => v.id === CHECKS_VIEW_ID)!;
    const [group] = tree.provider.getChildren() as ChecksNode[];
    const [jobNode] = tree.provider.getChildren(group) as ChecksNode[];
    await h.command(CI_COMMANDS.sendJobFailures)(jobNode);
    const req = h.requests[0] as Extract<EditorBridgeRequest, { type: 'askAgent' }>;
    expect(req.prompt.length).toBeLessThanOrEqual(CHAT_TEXT_MAX);
    expect(req.prompt).toMatch(/^The Finalize check lint failed with 300 failures:/);
    expect(req.prompt).toContain('problem 0');
    expect(req.prompt).toMatch(/\(\d+ more not included here\.\)/);
  });

  it('sends a location-less failure from the tree', async () => {
    const h = harness();
    h.store.set(
      state([
        { job: 'build', shard: null, kind: 'other', message: 'build failed with exit code 2' },
      ]),
    );
    await h.command(CI_COMMANDS.sendFailure)({ kind: 'failure', key: 'k', index: 0 });
    const req = h.requests[0] as Extract<EditorBridgeRequest, { type: 'askAgent' }>;
    expect(req.prompt).toContain('The Finalize check build failed');
    expect(req.prompt).toContain('build failed with exit code 2');
    expect(h.collection.entries.size).toBe(0);
  });
});
