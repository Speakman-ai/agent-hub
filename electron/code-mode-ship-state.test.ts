import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import http from 'http';
import { tmpdir } from 'os';
import path from 'path';
import {
  createHubShipStateFetcher,
  createShipStateFollowers,
  mapHubShipState,
  mapShipPath,
  scrubPaths,
  SHIP_STATE_POLL,
} from './code-mode-ship-state.js';
import { createEditorBridge } from './code-mode-editor-bridge.js';
import {
  EDITOR_BRIDGE_EVENTS_PATH,
  parseEditorBridgeEvent,
  parseEditorBridgeRequest,
  parseShipState,
  SHIP_STATE_VERSION,
  type EditorBridgeEvent,
  type EditorBridgeEventBody,
  type ShipState,
} from './code-mode-editor-protocol.js';
import { parseEventStream } from './vscode-extension/src/events-client.js';

const TARGET = { sessionId: 's1', hubUrl: 'https://hub.example.com', projectId: 'p' };

/** The Hub's `GET /api/sessions/:id/finalize-ship-state` answer, as the server builds it. */
function hubAnswer(overrides: Record<string, unknown> = {}) {
  return {
    run: {
      id: 'run-1',
      status: 'running',
      phase: 'tasks',
      mode: 'full',
      level: 'push',
      headSha: 'abc1234',
      startedAt: Date.UTC(2026, 11, 4, 10, 0, 0),
      endedAt: null,
      active: true,
      failureReason: null,
      reviewerVerdict: 'changes_requested',
      prUrl: null,
    },
    jobs: [
      {
        jobId: 'unit-tests',
        matrixKey: '1/2',
        state: 'failed',
        exitCode: 1,
        startedAt: 1_000,
        endedAt: 4_500,
        logStepIndex: 1,
      },
      {
        jobId: 'lint',
        matrixKey: '',
        state: 'running',
        exitCode: null,
        startedAt: 1_000,
        endedAt: null,
        logStepIndex: 3,
      },
    ],
    failures: [
      {
        jobId: 'unit-tests',
        matrixKey: '1/2',
        kind: 'test',
        message: 'unit-tests (1/2): vitest failed with exit code 1',
        stepIndex: 1,
        path: null,
        line: null,
        column: null,
      },
    ],
    findings: [
      {
        id: 'thread-1',
        severity: 7,
        body: '**[7/10]** Missing null check\nmore',
        status: 'open',
        path: 'src/a.ts',
        line: 3,
        endLine: 5,
        round: 2,
        commit: 'abc1234',
        replies: [
          {
            id: 'reply-1',
            kind: 'dispute',
            body: 'The caller checks it',
            author: 'ryan',
            createdAt: Date.UTC(2026, 11, 4, 10, 5, 0),
            outcome: 'upheld',
          },
          // An outcome this build does not know is dropped, the reply kept.
          {
            id: 'reply-2',
            kind: 'reply',
            body: 'Noted',
            author: 'ryan',
            createdAt: Date.UTC(2026, 11, 4, 10, 6, 0),
            outcome: 'escalated',
          },
          { id: 'reply-bad', kind: 'shout', body: 'x', author: 'y', createdAt: 1 },
        ],
      },
      {
        id: 'thread-2',
        severity: null,
        body: 'Foreign path',
        status: 'disputed',
        path: '/runner/work/repo/src/a.ts',
        line: 9,
        endLine: 9,
        round: 2,
      },
    ],
    ...overrides,
  };
}

let dirs: string[] = [];
function worktree(): string {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'ship-state-')));
  dirs.push(root);
  mkdirSync(path.join(root, 'src'));
  writeFileSync(path.join(root, 'src', 'a.ts'), 'x\n');
  return root;
}
afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs = [];
});

describe('ship state protocol', () => {
  const valid: ShipState = {
    version: SHIP_STATE_VERSION,
    sessionId: 's1',
    hubReachable: true,
    run: null,
    jobs: [],
    failures: [],
    findings: [],
  };

  it('parses a state and refuses another version', () => {
    expect(parseShipState(valid)).toEqual(valid);
    expect(parseShipState({ ...valid, version: 2 })).toBeNull();
    expect(parseShipState({ ...valid, version: undefined })).toBeNull();
    expect(parseShipState({ ...valid, jobs: 'x' })).toBeNull();
  });

  it('drops locations that are not worktree-relative, and malformed items', () => {
    const parsed = parseShipState({
      ...valid,
      failures: [
        {
          job: 'j',
          shard: '',
          kind: 'test',
          message: 'm',
          location: { path: '/etc/passwd', line: 1 },
        },
        { job: 'j', shard: '', kind: 'test', message: 'm', location: { path: '../x.ts', line: 1 } },
        { job: 'j', shard: '', kind: 'nope', message: 'm' },
      ],
      findings: [
        {
          id: 'f',
          severity: 3,
          body: 'b',
          status: 'open',
          round: 1,
          location: { path: 'src/a.ts', line: 4, endLine: 2 },
        },
      ],
    });
    expect(parsed?.failures).toEqual([
      { job: 'j', shard: '', kind: 'test', message: 'm' },
      { job: 'j', shard: '', kind: 'test', message: 'm' },
    ]);
    expect(parsed?.findings[0].location).toEqual({ path: 'src/a.ts', line: 4 });
  });

  it('keeps only a plain web PR link, and the pushed level and verdict', async () => {
    const answer = (prUrl: string) =>
      hubAnswer({
        run: {
          ...hubAnswer().run,
          status: 'pushed',
          active: false,
          endedAt: Date.UTC(2026, 11, 4, 10, 5, 0),
          prUrl,
          pushedLevel: 'merge',
        },
      });
    const ok = await mapHubShipState(answer('https://github.com/o/r/pull/12'), {
      sessionId: 's1',
      folder: null,
    });
    expect(ok.run).toMatchObject({
      prUrl: 'https://github.com/o/r/pull/12',
      pushedLevel: 'merge',
      reviewerVerdict: 'changes_requested',
      outcome: 'passed',
    });
    for (const bad of ['https://user:tok@hub.example.com/pulls/3', 'javascript:alert(1)', 'x']) {
      const state = await mapHubShipState(answer(bad), { sessionId: 's1', folder: null });
      expect(state.run?.prUrl).toBeNull();
    }
    const run = ok.run!;
    expect(parseShipState({ ...valid, run })?.run).toEqual(run);
    // A link with credentials is refused on the extension side too.
    expect(
      parseShipState({ ...valid, run: { ...run, prUrl: 'https://a:b@h.example.com/p/1' } }),
    ).toBeNull();
    // An older main without the new fields still parses.
    const { reviewerVerdict: _v, pushedLevel: _p, prMerge: _m, ...older } = run;
    expect(parseShipState({ ...valid, run: older })?.run).toMatchObject({
      reviewerVerdict: null,
      pushedLevel: null,
      ranOn: null,
      prMerge: null,
    });
  });

  it('parses the Finalize start and cancel requests', () => {
    expect(parseEditorBridgeRequest({ type: 'startFinalize', level: 'merge' })).toEqual({
      ok: true,
      value: { type: 'startFinalize', level: 'merge' },
    });
    expect(parseEditorBridgeRequest({ type: 'startFinalize', level: 'yolo' })).toEqual({
      ok: false,
      message: 'level must be one of manual, review, push, merge.',
    });
    expect(parseEditorBridgeRequest({ type: 'startFinalize' }).ok).toBe(false);
    expect(parseEditorBridgeRequest({ type: 'cancelFinalize', runId: 'ignored' })).toEqual({
      ok: true,
      value: { type: 'cancelFinalize' },
    });
  });

  it('parses the shipState request and event', () => {
    expect(parseEditorBridgeRequest({ type: 'shipState' })).toEqual({
      ok: true,
      value: { type: 'shipState' },
    });
    expect(parseEditorBridgeEvent({ type: 'shipState', id: 'e1', state: valid })).toEqual({
      type: 'shipState',
      id: 'e1',
      state: valid,
    });
    expect(
      parseEditorBridgeEvent({ type: 'shipState', id: 'e1', state: { ...valid, version: 9 } }),
    ).toBeNull();
  });
});

describe('the run waiting for its machine', () => {
  it('carries the phase detail to the editor, and an older Hub without it still parses', async () => {
    const waiting = await mapHubShipState(
      hubAnswer({
        run: {
          ...hubAnswer().run,
          phase: 'review',
          status: 'reviewing',
          ranOn: 'Ana Mac',
          phaseDetail: 'Waiting for Ana Mac to reconnect',
        },
      }),
      { sessionId: 's1', folder: null },
    );
    expect(waiting.run?.phaseDetail).toBe('Waiting for Ana Mac to reconnect');
    expect(parseShipState(waiting)?.run?.phaseDetail).toBe('Waiting for Ana Mac to reconnect');

    const cleared = await mapHubShipState(
      hubAnswer({ run: { ...hubAnswer().run, phaseDetail: null } }),
      { sessionId: 's1', folder: null },
    );
    expect(cleared.run).not.toHaveProperty('phaseDetail');
    const { phaseDetail: _d, ...older } = waiting.run!;
    expect(parseShipState({ ...waiting, run: older })?.run).not.toHaveProperty('phaseDetail');
    expect(parseShipState({ ...waiting, run: { ...older, phaseDetail: 7 } })).toBeNull();
  });
});

describe('a run whose machine review could not start its engine', () => {
  it('carries the engine offer to the editor, and drops a malformed one', async () => {
    const reviewEngine = {
      machine: 'Ana Mac',
      engine: 'codex-cli',
      failure: 'broken_install',
      engineChoices: ['claude-code', '../etc', 7],
      message: 'Codex could not start on Ana Mac.',
    };
    const mapped = await mapHubShipState(
      hubAnswer({
        run: { ...hubAnswer().run, status: 'failed', phase: 'review', reviewEngine },
      }),
      { sessionId: 's1', folder: null },
    );
    expect(mapped.run?.reviewEngine).toEqual({
      machine: 'Ana Mac',
      engine: 'codex-cli',
      engineChoices: ['claude-code'],
      message: 'Codex could not start on Ana Mac.',
    });
    expect(parseShipState(mapped)?.run?.reviewEngine?.engineChoices).toEqual(['claude-code']);
    const none = await mapHubShipState(
      hubAnswer({ run: { ...hubAnswer().run, reviewEngine: null } }),
      { sessionId: 's1', folder: null },
    );
    expect(none.run).not.toHaveProperty('reviewEngine');
  });
});

describe('mapHubShipState', () => {
  const pushedAt = Date.UTC(2026, 11, 4, 10, 5, 0);
  const pushed = (run: Record<string, unknown>) =>
    hubAnswer({
      run: {
        ...hubAnswer().run,
        status: 'pushed',
        active: false,
        endedAt: pushedAt,
        pushedLevel: 'merge',
        ...run,
      },
    });

  it("carries the PR's merge state, with the number of a Hub-hosted PR whose link is dropped", async () => {
    const state = await mapHubShipState(
      pushed({
        prUrl: '/projects/p/pulls/4',
        prMerge: { state: 'merged', number: 4, at: pushedAt + 1_000, refusal: 'stale' },
      }),
      { sessionId: 's1', folder: null },
    );
    expect(state.run?.prUrl).toBeNull();
    expect(state.run?.prMerge).toEqual({
      state: 'merged',
      number: 4,
      at: new Date(pushedAt + 1_000).toISOString(),
      refusal: null,
    });
    expect(parseShipState(state)?.run?.prMerge).toEqual(state.run?.prMerge);
  });

  it('keeps a refusal while the PR is open, and reads a missing or bad merge state as unknown', async () => {
    const map = async (run: Record<string, unknown>) =>
      (await mapHubShipState(pushed(run), { sessionId: 's1', folder: null })).run?.prMerge;
    expect(
      await map({
        prUrl: 'https://github.com/o/r/pull/9',
        prMerge: { state: 'open', number: 9, at: 5, refusal: 'merge conflicts' },
      }),
    ).toEqual({ state: 'open', number: 9, at: null, refusal: 'merge conflicts' });
    // An older Hub sends no merge state.
    expect(await map({ prUrl: 'https://github.com/o/r/pull/9' })).toEqual({
      state: 'unknown',
      number: null,
      at: null,
      refusal: null,
    });
    expect(
      (await map({ prUrl: '/projects/p/pulls/2', prMerge: { state: 'weird', number: -1 } }))?.state,
    ).toBe('unknown');
    expect(
      await map({
        prUrl: 'https://github.com/o/r/pull/9',
        prMerge: { state: 'pending', number: 9, at: null, refusal: null },
      }),
    ).toEqual({ state: 'pending', number: 9, at: null, refusal: null });
    expect(await map({ prUrl: null, prMerge: { state: 'open' } })).toBeNull();
  });

  it('maps the run, jobs, failures and findings onto the model', async () => {
    const folder = worktree();
    const state = await mapHubShipState(hubAnswer(), { sessionId: 's1', folder });
    expect(state).toEqual({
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
        reviewerVerdict: 'changes_requested',
        pushedLevel: null,
        ranOn: null,
        prMerge: null,
      },
      jobs: [
        { name: 'unit-tests', shard: '1/2', status: 'failed', durationMs: 3_500, logStepIndex: 1 },
        { name: 'lint', shard: '', status: 'running', durationMs: null, logStepIndex: 3 },
      ],
      failures: [
        {
          job: 'unit-tests',
          shard: '1/2',
          kind: 'test',
          message: 'unit-tests (1/2): vitest failed with exit code 1',
        },
      ],
      findings: [
        {
          id: 'thread-1',
          severity: 7,
          body: '**[7/10]** Missing null check\nmore',
          status: 'open',
          round: 2,
          location: { path: 'src/a.ts', line: 3, endLine: 5 },
          commit: 'abc1234',
          replies: [
            {
              id: 'reply-1',
              kind: 'dispute',
              body: 'The caller checks it',
              author: 'ryan',
              createdAt: '2026-12-04T10:05:00.000Z',
              outcome: 'upheld',
            },
            {
              id: 'reply-2',
              kind: 'reply',
              body: 'Noted',
              author: 'ryan',
              createdAt: '2026-12-04T10:06:00.000Z',
            },
          ],
        },
        // The runner's absolute path is not on this machine: the item stays, the location goes.
        {
          id: 'thread-2',
          severity: null,
          body: 'Foreign path',
          status: 'disputed',
          round: 2,
          replies: [],
        },
      ],
    });
    // What reaches the extension parses as-is.
    expect(parseShipState(state)).toEqual(state);
    expect(JSON.stringify(state)).not.toContain(folder);
    expect(JSON.stringify(state)).not.toContain('hub.example.com');
  });

  it('derives the outcome of a finished run', async () => {
    const outcome = async (status: string) =>
      (
        await mapHubShipState(
          hubAnswer({
            run: { ...hubAnswer().run, status, active: false, endedAt: 9_000 },
          }),
          { sessionId: 's1', folder: null },
        )
      ).run?.outcome;
    expect(await outcome('pushed')).toBe('passed');
    expect(await outcome('ready_to_push')).toBe('passed');
    expect(await outcome('failed')).toBe('failed');
    expect(await outcome('infra_error')).toBe('failed');
    expect(await outcome('cancelled')).toBe('cancelled');
    expect(await outcome('disputed')).toBe('disputed');
  });

  it('carries the failed test name and its location', async () => {
    const folder = worktree();
    const state = await mapHubShipState(
      hubAnswer({
        failures: [
          {
            jobId: 'unit-tests',
            matrixKey: '1/2',
            kind: 'test',
            message: 'expected 1 to be 2',
            stepIndex: 1,
            testName: 'adds',
            path: 'src/a.ts',
            line: 1,
            column: 2,
          },
        ],
      }),
      { sessionId: 's1', folder },
    );
    expect(state.failures).toEqual([
      {
        job: 'unit-tests',
        shard: '1/2',
        kind: 'test',
        message: 'expected 1 to be 2',
        test: 'adds',
        location: { path: 'src/a.ts', line: 1, column: 2 },
      },
    ]);
    expect(parseShipState(state)).toEqual(state);
  });

  it('carries a parsed lint failure with its rule and column, beside a job the Hub marks capped', async () => {
    const folder = worktree();
    const state = await mapHubShipState(
      hubAnswer({
        jobs: [
          {
            jobId: 'lint',
            matrixKey: '',
            state: 'failed',
            exitCode: 1,
            startedAt: 1_000,
            endedAt: 2_000,
            logStepIndex: 2,
            failuresCapped: true,
          },
        ],
        failures: [
          {
            jobId: 'lint',
            matrixKey: '',
            kind: 'lint',
            message: "'x' is defined but never used (no-unused-vars)",
            stepIndex: 2,
            testName: null,
            path: 'src/a.ts',
            line: 3,
            column: 7,
          },
        ],
      }),
      { sessionId: 's1', folder },
    );
    expect(state.failures).toEqual([
      {
        job: 'lint',
        shard: '',
        kind: 'lint',
        message: "'x' is defined but never used (no-unused-vars)",
        location: { path: 'src/a.ts', line: 3, column: 7 },
      },
    ]);
    expect(state.jobs[0].failuresCapped).toBe(true);
    expect(parseShipState(state)).toEqual(state);
  });

  it('keeps a failure location the Hub reports, and drops all locations without a folder', async () => {
    const folder = worktree();
    const answer = hubAnswer({
      failures: [
        {
          jobId: 'tsc',
          matrixKey: '',
          kind: 'typecheck',
          message: 'TS2322',
          path: 'src/a.ts',
          line: 1,
          column: 4,
        },
      ],
    });
    const mapped = await mapHubShipState(answer, { sessionId: 's1', folder });
    expect(mapped.failures[0].location).toEqual({ path: 'src/a.ts', line: 1, column: 4 });
    const none = await mapHubShipState(answer, { sessionId: 's1', folder: null });
    expect(none.failures[0].location).toBeUndefined();
    expect(none.findings.every((f) => f.location === undefined)).toBe(true);
  });

  it('returns an empty state for a session with no runs', async () => {
    const state = await mapHubShipState(
      { run: null, jobs: [], failures: [], findings: [] },
      { sessionId: 's1', folder: null },
    );
    expect(state).toMatchObject({ run: null, jobs: [], failures: [], findings: [] });
  });
});

describe('scrubbing paths out of text', () => {
  it('shortens foreign absolute paths and makes local ones worktree-relative', () => {
    const folder = '/Users/me/ws/session-1';
    expect(scrubPaths("ENOENT: open '/runner/work/repo/src/file.ts'", folder)).toBe(
      "ENOENT: open '…/src/file.ts'",
    );
    expect(scrubPaths('at /home/node/hub/wt/s1/src/a.ts:12:7', folder)).toBe('at …/src/a.ts:12:7');
    expect(scrubPaths('see /Users/me/ws/session-1/src/a.ts:3', folder)).toBe('see src/a.ts:3');
    expect(scrubPaths('at C:\\agent\\_work\\repo\\src\\b.ts:4', folder)).toBe('at …/src/b.ts:4');
    expect(scrubPaths('file:///tmp/x/report.xml broke', folder)).toBe('…/x/report.xml broke');
    expect(scrubPaths('/opt/build', null)).toBe('…/opt/build');
  });

  it('leaves URLs, API routes, scores and ordinary text alone', () => {
    for (const text of [
      'see https://hub.example.com/api/sessions/s1',
      'call `/api/sessions/:id/finalize-ship-state`',
      '**[7/10]** and/or 3/4 of the shards',
      'relative src/a.ts:3 stays',
    ]) {
      expect(scrubPaths(text, '/Users/me/ws/s1')).toBe(text);
    }
  });

  it('treats every absolute path as one, whatever precedes it or wherever it is rooted', async () => {
    const folder = worktree();
    const message = [
      'Error:/home/runner/repo/src/a.ts:12',
      'at \\\\runner\\work\\repo\\src\\c.ts:4',
      'see /checkout/private-repo/secret',
      '(D:/agent/_work/repo/src/d.ts)',
      'link https://hub.example.com/api/sessions/s1?file=/home/runner/x.ts',
      'route `/api/sessions/:id` hash #/settings',
    ].join('\n');
    const state = await mapHubShipState(
      hubAnswer({
        failures: [{ jobId: 'unit', matrixKey: '', kind: 'test', message }],
        findings: [],
      }),
      { sessionId: 's1', folder },
    );
    expect(state.failures[0].message.split('\n')).toEqual([
      'Error:…/src/a.ts:12',
      'at …/src/c.ts:4',
      'see …/private-repo/secret',
      '(…/src/d.ts)',
      'link https://hub.example.com/api/sessions/s1?file=…/runner/x.ts',
      'route `/api/sessions/:id` hash #/settings',
    ]);
    const json = JSON.stringify(state);
    for (const leak of ['/home/runner', 'runner\\\\work', '/checkout', 'D:/']) {
      expect(json).not.toContain(leak);
    }
  });

  it('scrubs every text field of a mapped state, not just locations', async () => {
    const folder = worktree();
    const state = await mapHubShipState(
      hubAnswer({
        run: {
          ...hubAnswer().run,
          active: false,
          status: 'failed',
          failureReason:
            'rebase failed in /home/node/.agent-hub/workspaces/p/session-x/.git/index.lock',
        },
        failures: [
          {
            jobId: 'unit-tests',
            matrixKey: '',
            kind: 'test',
            message: "ENOENT: open '/runner/work/repo/fixtures/data.json'",
            testName: 'loads /runner/work/repo/fixtures/data.json',
            path: '/runner/work/repo/src/a.ts',
            line: 3,
          },
        ],
        findings: [
          {
            id: 'f1',
            severity: 5,
            body: `Look at /srv/hub/wt/src/a.ts:9 and ${folder}/src/a.ts:9`,
            status: 'open',
            path: 'src/a.ts',
            line: 9,
            round: 1,
          },
        ],
      }),
      { sessionId: 's1', folder },
    );
    const json = JSON.stringify(state);
    for (const leak of ['/runner/', '/home/node', '/srv/hub', folder]) {
      expect(json).not.toContain(leak);
    }
    expect(state.failures[0]).toMatchObject({
      message: "ENOENT: open '…/fixtures/data.json'",
      test: 'loads …/fixtures/data.json',
    });
    expect(state.failures[0].location).toBeUndefined();
    expect(state.findings[0].body).toBe('Look at …/src/a.ts:9 and src/a.ts:9');
    expect(state.findings[0].location).toEqual({ path: 'src/a.ts', line: 9 });
    expect(state.run?.failureReason).toBe('rebase failed in …/.git/index.lock');
  });
});

describe('mapShipPath', () => {
  it('maps repo-relative paths that exist in the folder', async () => {
    const folder = worktree();
    expect(await mapShipPath(folder, 'src/a.ts')).toBe('src/a.ts');
    expect(await mapShipPath(folder, './src/a.ts')).toBe('src/a.ts');
    expect(await mapShipPath(folder, 'src\\a.ts')).toBe('src/a.ts');
    expect(await mapShipPath(folder, 'src/missing.ts')).toBeNull();
  });

  it('drops paths outside the folder', async () => {
    const folder = worktree();
    expect(await mapShipPath(folder, '../outside.ts')).toBeNull();
    expect(await mapShipPath(folder, 'src/../../outside.ts')).toBeNull();
    expect(await mapShipPath(folder, '/etc/passwd')).toBeNull();
    expect(await mapShipPath(folder, '/home/runner/work/repo/src/a.ts')).toBeNull();
    expect(await mapShipPath(folder, 'C:\\Users\\dev\\repo\\src\\a.ts')).toBeNull();
    expect(await mapShipPath(folder, '')).toBeNull();
  });

  it('accepts an absolute path only when it is inside this folder', async () => {
    const folder = worktree();
    expect(await mapShipPath(folder, path.join(folder, 'src', 'a.ts'))).toBe('src/a.ts');
  });

  it('drops a symlink that leads out of the folder', async () => {
    const folder = worktree();
    const outside = worktree();
    writeFileSync(path.join(outside, 'secret.ts'), 's');
    symlinkSync(path.join(outside, 'secret.ts'), path.join(folder, 'src', 'link.ts'));
    symlinkSync(outside, path.join(folder, 'escape'));
    expect(await mapShipPath(folder, 'src/link.ts')).toBeNull();
    expect(await mapShipPath(folder, 'escape/secret.ts')).toBeNull();
  });
});

describe('createHubShipStateFetcher', () => {
  it('calls the session route with the Hub key and throws on HTTP errors', async () => {
    const fetchMock = vi.fn(
      async (_url: string | URL | Request, _init?: RequestInit) =>
        new Response(JSON.stringify(hubAnswer()), { status: 200 }),
    );
    const get = createHubShipStateFetcher({
      getKey: () => 'ahub_key',
      fetch: fetchMock as unknown as typeof fetch,
    });
    await get({ ...TARGET, hubUrl: 'https://hub.example.com/' });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://hub.example.com/api/sessions/s1/finalize-ship-state');
    expect((init?.headers as Record<string, string>)['X-API-Key']).toBe('ahub_key');
    fetchMock.mockResolvedValueOnce(new Response('{}', { status: 404 }));
    await expect(get(TARGET)).rejects.toThrow('HTTP 404 from hub.example.com');
  });
});

describe('ship state followers', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  function harness(answers: Array<unknown | Error>) {
    const pushes: EditorBridgeEventBody[] = [];
    const logs: string[] = [];
    let call = 0;
    const fetchShipState = vi.fn(async () => {
      const answer = answers[Math.min(call++, answers.length - 1)];
      if (answer instanceof Error) throw answer;
      return answer;
    });
    const followers = createShipStateFollowers({
      fetchShipState,
      folderOf: () => null,
      push: vi.fn(async (_id: string, body: EditorBridgeEventBody) => {
        pushes.push(body);
        return { ok: true as const };
      }),
      log: (m) => logs.push(m),
    });
    const states = () =>
      pushes.map((p) => (p.type === 'shipState' ? p.state : null)).filter(Boolean) as ShipState[];
    return { followers, fetchShipState, pushes, states, logs };
  }

  const idle = () =>
    hubAnswer({ run: { ...hubAnswer().run, status: 'pushed', active: false, endedAt: 9_000 } });

  it('starts on window open, pushes the first state, and polls fast while a run is active', async () => {
    const h = harness([hubAnswer()]);
    h.followers.start(TARGET);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.fetchShipState).toHaveBeenCalledTimes(1);
    expect(h.states()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(SHIP_STATE_POLL.activeMs);
    expect(h.fetchShipState).toHaveBeenCalledTimes(2);
    // Same answer: nothing new pushed.
    expect(h.states()).toHaveLength(1);
    h.followers.stop('s1');
    await vi.advanceTimersByTimeAsync(SHIP_STATE_POLL.idleMaxMs * 4);
    expect(h.fetchShipState).toHaveBeenCalledTimes(2);
  });

  it('refresh polls now, after a poll already running, and returns the fresh state', async () => {
    const h = harness([idle(), idle(), hubAnswer()]);
    expect(await h.followers.refresh('s1')).toBeNull();
    h.followers.start(TARGET);
    // The start poll is in flight; refresh waits for it, then polls again.
    const fresh = await h.followers.refresh('s1');
    expect(h.fetchShipState).toHaveBeenCalledTimes(2);
    expect(fresh?.run?.active).toBe(false);
    const started = await h.followers.refresh('s1');
    expect(h.fetchShipState).toHaveBeenCalledTimes(3);
    expect(started?.run?.active).toBe(true);
    h.followers.stop('s1');
  });

  it('refresh returns null instead of the last state when the Hub does not answer', async () => {
    const h = harness([hubAnswer(), new Error('connect ECONNREFUSED'), hubAnswer()]);
    h.followers.start(TARGET);
    await vi.advanceTimersByTimeAsync(0);
    expect(await h.followers.current('s1')).not.toBeNull();
    expect(await h.followers.refresh('s1')).toBeNull();
    // The follower still holds the last state, marked unreachable, for the extension.
    expect((await h.followers.current('s1'))?.hubReachable).toBe(false);
    expect((await h.followers.refresh('s1'))?.hubReachable).toBe(true);
    h.followers.stop('s1');
  });

  it('backs off while idle and pushes again only on change', async () => {
    const h = harness([idle(), idle(), idle(), hubAnswer()]);
    h.followers.start(TARGET);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.fetchShipState).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(SHIP_STATE_POLL.idleMinMs);
    expect(h.fetchShipState).toHaveBeenCalledTimes(2);
    // Unchanged: the next wait doubles.
    await vi.advanceTimersByTimeAsync(SHIP_STATE_POLL.idleMinMs);
    expect(h.fetchShipState).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(SHIP_STATE_POLL.idleMinMs);
    expect(h.fetchShipState).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(SHIP_STATE_POLL.idleMinMs * 4);
    expect(h.fetchShipState).toHaveBeenCalledTimes(4);
    expect(h.states().map((s) => s.run?.active)).toEqual([false, true]);
  });

  it('logs the Hub going offline once, marks the state, and recovers', async () => {
    const offline = new Error('connect ECONNREFUSED');
    const h = harness([hubAnswer(), offline, offline, offline, hubAnswer()]);
    h.followers.start(TARGET);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(SHIP_STATE_POLL.activeMs);
    expect(h.states().at(-1)?.hubReachable).toBe(false);
    expect(h.states().at(-1)?.run?.id).toBe('run-1');
    // Retries after 5s, 10s, then 20s.
    await vi.advanceTimersByTimeAsync(SHIP_STATE_POLL.offlineMinMs * 3);
    expect(h.fetchShipState).toHaveBeenCalledTimes(4);
    await vi.advanceTimersByTimeAsync(SHIP_STATE_POLL.offlineMinMs * 3);
    expect(h.fetchShipState).toHaveBeenCalledTimes(4);
    await vi.advanceTimersByTimeAsync(SHIP_STATE_POLL.offlineMinMs);
    expect(h.fetchShipState).toHaveBeenCalledTimes(5);
    expect(h.logs.filter((l) => l.includes('unreachable'))).toHaveLength(1);
    expect(h.logs.filter((l) => l.includes('reachable again'))).toHaveLength(1);
    expect(h.states().at(-1)?.hubReachable).toBe(true);
    // Pushed: first state, offline mark, back online.
    expect(h.states()).toHaveLength(3);
  });

  it('publishes an offline state when the Hub is down from the start, then the real one', async () => {
    const h = harness([new Error('getaddrinfo ENOTFOUND'), hubAnswer()]);
    h.followers.start(TARGET);
    const first = await h.followers.current('s1');
    expect(first).toMatchObject({ hubReachable: false, run: null, jobs: [], findings: [] });
    await vi.advanceTimersByTimeAsync(0);
    expect(h.states()).toEqual([first]);
    h.followers.replay('s1');
    await vi.advanceTimersByTimeAsync(0);
    expect(h.states()).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(SHIP_STATE_POLL.offlineMinMs);
    expect(h.states().at(-1)).toMatchObject({ hubReachable: true, run: { id: 'run-1' } });
    expect(h.logs.filter((l) => l.includes('unreachable'))).toHaveLength(1);
  });

  it('replays the current state on reconnect and answers a request', async () => {
    const h = harness([hubAnswer()]);
    h.followers.start(TARGET);
    expect((await h.followers.current('s1'))?.run?.id).toBe('run-1');
    await vi.advanceTimersByTimeAsync(0);
    expect(h.states()).toHaveLength(1);
    h.followers.replay('s1');
    await vi.advanceTimersByTimeAsync(0);
    expect(h.states()).toHaveLength(2);
    expect(h.states()[1]).toEqual(h.states()[0]);
    expect(await h.followers.current('other')).toBeNull();
  });

  it('keeps checking a PR waiting to merge and notices the merge after the run ended', async () => {
    const endedAt = Date.UTC(2026, 11, 4, 10, 5, 0);
    vi.setSystemTime(endedAt + 1_000);
    const waiting = (prMerge: Record<string, unknown>) =>
      hubAnswer({
        run: {
          ...hubAnswer().run,
          status: 'pushed',
          active: false,
          endedAt,
          pushedLevel: 'merge',
          prUrl: '/projects/p/pulls/4',
          prMerge: { number: 4, at: null, refusal: null, ...prMerge },
        },
      });
    const open = waiting({ state: 'open' });
    const merged = waiting({ state: 'merged', at: endedAt + 60_000 });
    const h = harness([open, open, open, open, merged, merged, merged]);
    h.followers.start(TARGET);
    await vi.advanceTimersByTimeAsync(0);
    // No back-off while it waits to merge: one check per idleMinMs.
    for (let i = 2; i <= 5; i++) {
      await vi.advanceTimersByTimeAsync(SHIP_STATE_POLL.idleMinMs);
      expect(h.fetchShipState).toHaveBeenCalledTimes(i);
    }
    expect(h.states().map((s) => s.run?.prMerge?.state)).toEqual(['open', 'merged']);
    // Merged: back to the idle back-off.
    await vi.advanceTimersByTimeAsync(SHIP_STATE_POLL.idleMinMs);
    expect(h.fetchShipState).toHaveBeenCalledTimes(6);
    await vi.advanceTimersByTimeAsync(SHIP_STATE_POLL.idleMinMs);
    expect(h.fetchShipState).toHaveBeenCalledTimes(6);
    h.followers.stop('s1');
  });

  it('stops checking fast once the merge watch window has passed', async () => {
    const endedAt = Date.UTC(2026, 11, 4, 10, 5, 0);
    vi.setSystemTime(endedAt + SHIP_STATE_POLL.mergeWatchMs + 1);
    const open = hubAnswer({
      run: {
        ...hubAnswer().run,
        status: 'pushed',
        active: false,
        endedAt,
        pushedLevel: 'merge',
        prUrl: '/projects/p/pulls/4',
        prMerge: { state: 'open', number: 4, at: null, refusal: null },
      },
    });
    const h = harness([open]);
    h.followers.start(TARGET);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(SHIP_STATE_POLL.idleMinMs);
    expect(h.fetchShipState).toHaveBeenCalledTimes(2);
    // Unchanged answer past the window: the wait doubles as for any idle state.
    await vi.advanceTimersByTimeAsync(SHIP_STATE_POLL.idleMinMs);
    expect(h.fetchShipState).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(SHIP_STATE_POLL.idleMinMs);
    expect(h.fetchShipState).toHaveBeenCalledTimes(3);
    h.followers.stop('s1');
  });

  it('keeps one push in flight and sends the latest state after it', async () => {
    const pushes: ShipState[] = [];
    const acks: Array<() => void> = [];
    let n = 0;
    const answers = [
      hubAnswer(),
      hubAnswer({ jobs: [] }),
      hubAnswer({ failures: [] }),
      hubAnswer({ failures: [] }),
    ];
    const followers = createShipStateFollowers({
      fetchShipState: async () => answers[Math.min(n++, answers.length - 1)],
      folderOf: () => null,
      push: (_id, body) =>
        new Promise((resolve) => {
          if (body.type === 'shipState') pushes.push(body.state);
          acks.push(() => resolve({ ok: true }));
        }),
    });
    followers.start(TARGET);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(SHIP_STATE_POLL.activeMs * 2);
    expect(pushes).toHaveLength(1);
    acks.shift()!();
    await vi.advanceTimersByTimeAsync(0);
    expect(pushes).toHaveLength(2);
    expect(pushes[1].failures).toEqual([]);
    followers.stopAll();
  });
});

describe('bridge replay on reconnect', () => {
  it('pushes the current state to every newly opened event stream', async () => {
    const state: ShipState = {
      version: SHIP_STATE_VERSION,
      sessionId: 's1',
      hubReachable: true,
      run: null,
      jobs: [],
      failures: [],
      findings: [],
    };
    let bridge: ReturnType<typeof createEditorBridge> | null = null;
    bridge = createEditorBridge({
      focusPanelTab: () => true,
      loadContext: async (t) => ({ sessionId: t.sessionId, card: null, epicId: null }),
      newToken: () => 'token-1',
      shipState: {
        current: async () => state,
        replay: (sessionId) => void bridge!.push(sessionId, { type: 'shipState', state }),
      },
    });
    try {
      const settings = await bridge.register(TARGET).settings;
      const port = Number(Object.values(settings)[0]);
      const open = () =>
        new Promise<{ events: EditorBridgeEvent[]; close(): void }>((resolve) => {
          const events: EditorBridgeEvent[] = [];
          let buffer = '';
          const req = http.request(
            {
              host: '127.0.0.1',
              port,
              path: EDITOR_BRIDGE_EVENTS_PATH,
              headers: { Authorization: 'Bearer token-1' },
            },
            (res) => {
              res.setEncoding('utf8');
              res.on('data', (chunk: string) => {
                const parsed = parseEventStream(buffer + chunk);
                buffer = parsed.rest;
                for (const d of parsed.events) {
                  const event = parseEditorBridgeEvent(JSON.parse(d));
                  if (event) events.push(event);
                }
              });
              res.on('error', () => {});
              resolve({ events, close: () => req.destroy() });
            },
          );
          req.on('error', () => {});
          req.end();
        });
      const first = await open();
      await vi.waitFor(() => expect(first.events.map((e) => e.type)).toEqual(['shipState']));
      await bridge.handle('token-1', { type: 'ack', id: first.events[0].id });
      first.close();
      const second = await open();
      await vi.waitFor(() => expect(second.events.map((e) => e.type)).toEqual(['shipState']));
      second.close();
      expect(await bridge.handle('token-1', { type: 'shipState' })).toEqual({
        status: 200,
        body: { ok: true, shipState: state },
      });
    } finally {
      await bridge.close();
    }
  });

  it('answers 503 while there is no state yet', async () => {
    const bridge = createEditorBridge({
      focusPanelTab: () => true,
      loadContext: async (t) => ({ sessionId: t.sessionId, card: null, epicId: null }),
      newToken: () => 'token-1',
      shipState: { current: async () => null, replay: () => {} },
    });
    bridge.register(TARGET);
    expect(await bridge.handle('token-1', { type: 'shipState' })).toMatchObject({
      status: 503,
      body: { ok: false, error: 'unavailable' },
    });
    await bridge.close();
  });
});

describe('a diff-only review', () => {
  it('carries reviewerDiffOnly to the editor and drops unknown reasons', async () => {
    const mapped = await mapHubShipState(
      hubAnswer({
        run: { ...hubAnswer().run, reviewerVerdict: 'approved', reviewerDiffOnly: 'reads_failed' },
      }),
      { sessionId: 's1', folder: null },
    );
    expect(mapped.run?.reviewerDiffOnly).toBe('reads_failed');
    expect(parseShipState(mapped)?.run?.reviewerDiffOnly).toBe('reads_failed');

    for (const reviewerDiffOnly of [null, undefined, 'everything']) {
      const none = await mapHubShipState(
        hubAnswer({ run: { ...hubAnswer().run, reviewerDiffOnly } }),
        { sessionId: 's1', folder: null },
      );
      expect(none.run).not.toHaveProperty('reviewerDiffOnly');
    }
    const strayFromMain = parseShipState({
      ...mapped,
      run: { ...mapped.run, reviewerDiffOnly: 'everything' },
    });
    expect(strayFromMain?.run).not.toHaveProperty('reviewerDiffOnly');
  });
});
