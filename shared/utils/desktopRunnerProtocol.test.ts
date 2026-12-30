import { describe, expect, it } from 'vitest';
import {
  DESKTOP_RUNNER_CAPABILITIES,
  DESKTOP_RUNNER_PROTOCOL_VERSION,
  SCREENCAST_FRAME_MAX_BASE64,
  VERIFY_SCREENSHOT_MAX_BASE64,
  DESKTOP_RUNNER_SUBPROTOCOL,
  encodeFrame,
  keyFromRunnerProtocols,
  localPreviewOriginForPort,
  isRunnerWorktreeName,
  parseHubToRunnerFrame,
  isDeniedDevServerEnvName,
  parseLocalDevServerSpec,
  parseRunnerToHubFrame,
  runnerKeyProtocol,
  type HubToRunnerFrame,
  type RunnerToHubFrame,
  runnerWorktreeName,
} from './desktopRunnerProtocol';

const KEY = `ahub_${'a'.repeat(43)}`;

describe('desktop runner protocol', () => {
  it('round-trips every runner frame', () => {
    const frames: RunnerToHubFrame[] = [
      {
        type: 'hello',
        protocolVersion: DESKTOP_RUNNER_PROTOCOL_VERSION,
        machineId: 'm-1',
        machineName: "Ana's MacBook",
        appVersion: '1.2.3',
        folders: [{ remoteProjectId: 'agent-hub', folderName: 'agent-hub' }],
      },
      {
        type: 'hello',
        protocolVersion: DESKTOP_RUNNER_PROTOCOL_VERSION,
        machineId: 'm-1',
        machineName: 'Mac',
        appVersion: '1.2.3',
        folders: [],
        automatedTurns: false,
        workerSessionCap: 3,
      },
      { type: 'runner-settings', automatedTurns: true },
      { type: 'runner-settings', automatedTurns: true, workerSessionCap: 1 },
      {
        type: 'turn-error',
        turnId: 't1',
        sessionId: 's1',
        code: 'automation_disabled',
        message: 'off',
      },
      { type: 'folders', folders: [] },
      { type: 'event', turnId: 't1', sessionId: 's1', event: { type: 'stream', chunk: 'hi' } },
      { type: 'turn-done', turnId: 't1', sessionId: 's1' },
      { type: 'turn-done', turnId: 't1', sessionId: 's1', cancelled: true },
      { type: 'turn-error', turnId: 't1', sessionId: 's1', code: 'not_linked', message: 'no' },
      { type: 'pty-data', sessionId: 's1', data: 'aGk=' },
      { type: 'pty-exit', sessionId: 's1', exitCode: 0, signal: null },
      { type: 'pty-error', sessionId: 's1', message: 'posix_spawnp failed' },
      { type: 'ping', at: 5 },
    ];
    for (const frame of frames) {
      expect(parseRunnerToHubFrame(encodeFrame(frame))).toEqual({ ok: true, frame });
    }
  });

  it('round-trips every Hub frame', () => {
    const frames: HubToRunnerFrame[] = [
      { type: 'welcome', protocolVersion: 1, userId: 'u1' },
      {
        type: 'turn',
        turnId: 't1',
        sessionId: 's1',
        remoteProjectId: 'agent-hub',
        agentId: 'agent-hub-dev',
        agentRole: 'dev',
        engine: 'claude-code',
        model: 'opus',
        message: 'fix it',
        systemPrompt: 'You are dev',
        cliSessionId: null,
      },
      {
        type: 'turn',
        turnId: 't2',
        sessionId: 's1',
        remoteProjectId: 'agent-hub',
        agentId: 'agent-hub-dev',
        agentRole: null,
        engine: 'claude-code',
        model: null,
        message: 'check dev',
        systemPrompt: 'You are dev',
        cliSessionId: null,
        automation: { source: 'poller', actingForUserId: 'u1', ref: 'p1' },
      },
      { type: 'cancel', turnId: 't1' },
      { type: 'pty-open', sessionId: 's1', remoteProjectId: 'p', cols: 80, rows: 24 },
      { type: 'pty-data', sessionId: 's1', data: '' },
      { type: 'pty-resize', sessionId: 's1', cols: 100, rows: 30 },
      { type: 'pty-close', sessionId: 's1' },
      { type: 'pong', at: 1 },
    ];
    for (const frame of frames) {
      expect(parseHubToRunnerFrame(encodeFrame(frame))).toEqual({ ok: true, frame });
    }
  });

  it("reads the Hub's default worker cap from welcome and drops a value out of range", () => {
    const base = { type: 'welcome', protocolVersion: 1, userId: 'u1' } as const;
    expect(parseHubToRunnerFrame({ ...base, defaultWorkerSessionCap: 2 })).toEqual({
      ok: true,
      frame: { ...base, defaultWorkerSessionCap: 2 },
    });
    expect(parseHubToRunnerFrame(base)).toEqual({ ok: true, frame: base });
    // Only shown to the user, so a bad value never costs the connection.
    for (const bad of [0, 33, 1.5, '2', null]) {
      expect(parseHubToRunnerFrame({ ...base, defaultWorkerSessionCap: bad })).toEqual({
        ok: true,
        frame: base,
      });
    }
  });

  it('refuses malformed and unknown frames', () => {
    expect(parseRunnerToHubFrame('not json').ok).toBe(false);
    expect(parseRunnerToHubFrame('[]').ok).toBe(false);
    expect(parseRunnerToHubFrame({ type: 'turn' }).ok).toBe(false);
    expect(parseHubToRunnerFrame({ type: 'hello' }).ok).toBe(false);
    expect(
      parseRunnerToHubFrame({ type: 'pty-data', sessionId: 's', data: 'not base64!' }).ok,
    ).toBe(false);
    expect(parseHubToRunnerFrame({ type: 'cancel', turnId: '../etc' }).ok).toBe(false);
    expect(parseHubToRunnerFrame({ type: 'cancel', turnId: 't1', reason: 'mode_change' })).toEqual({
      ok: true,
      frame: { type: 'cancel', turnId: 't1', reason: 'mode_change' },
    });
    expect(
      parseRunnerToHubFrame({
        type: 'turn-done',
        turnId: 't1',
        sessionId: 's1',
        cancelled: true,
        unexplainedCancel: 'mode_change',
      }),
    ).toEqual({
      ok: true,
      frame: {
        type: 'turn-done',
        turnId: 't1',
        sessionId: 's1',
        cancelled: true,
        unexplainedCancel: 'mode_change',
      },
    });
    const parsedTurn = parseHubToRunnerFrame({
      type: 'turn',
      turnId: 't1',
      sessionId: 's1',
      remoteProjectId: 'p1',
      agentId: 'a1',
      engine: 'codex-cli',
      model: null,
      message: 'hi',
      systemPrompt: 'P',
      newConversation: true,
      sessionMode: 'consult',
      finalizeAutomation: 'merge',
    });
    expect(parsedTurn.ok && parsedTurn.frame).toMatchObject({
      newConversation: true,
      sessionMode: 'consult',
      finalizeAutomation: 'merge',
    });
    // An unknown reason is dropped, leaving a plain Stop.
    expect(parseHubToRunnerFrame({ type: 'cancel', turnId: 't1', reason: 'other' })).toEqual({
      ok: true,
      frame: { type: 'cancel', turnId: 't1' },
    });
    expect(parseRunnerToHubFrame({ type: 'runner-settings', automatedTurns: 'no' }).ok).toBe(false);
    expect(
      parseRunnerToHubFrame({ type: 'runner-settings', automatedTurns: true, workerSessionCap: 0 })
        .ok,
    ).toBe(false);
    expect(
      parseHubToRunnerFrame({
        type: 'turn',
        turnId: 't1',
        sessionId: 's1',
        remoteProjectId: 'p',
        agentId: 'a',
        engine: 'e',
        message: 'm',
        systemPrompt: 's',
        automation: { source: 'cron', actingForUserId: 'u1' },
      }).ok,
    ).toBe(false);
    expect(
      parseRunnerToHubFrame({
        type: 'turn-error',
        turnId: 't',
        sessionId: 's',
        code: 'whatever',
        message: 'x',
      }).ok,
    ).toBe(false);
    expect(
      parseHubToRunnerFrame({
        type: 'pty-open',
        sessionId: 's',
        remoteProjectId: 'p',
        cols: 0,
        rows: 1,
      }).ok,
    ).toBe(false);
  });

  it('keeps the worktree_unreadable reason on a failed turn and drops it elsewhere', () => {
    const ok = parseRunnerToHubFrame({
      type: 'turn-error',
      turnId: 't',
      sessionId: 's',
      code: 'failed',
      message: 'x',
      reason: 'worktree_unreadable',
    });
    expect(ok.ok && ok.frame).toMatchObject({ reason: 'worktree_unreadable' });
    const other = parseRunnerToHubFrame({
      type: 'turn-error',
      turnId: 't',
      sessionId: 's',
      code: 'busy',
      message: 'x',
      reason: 'worktree_unreadable',
    });
    expect(other.ok && 'reason' in other.frame).toBe(false);
  });

  it('does not echo a long or odd peer-supplied type into the error', () => {
    const parsed = parseRunnerToHubFrame({ type: `${'x'.repeat(500)}\n<script>` });
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) {
      expect(parsed.error.length).toBeLessThan(64);
      expect(parsed.error).not.toContain('<');
    }
  });

  it('carries the personal key in a subprotocol, never anything else', () => {
    const offered = [DESKTOP_RUNNER_SUBPROTOCOL, runnerKeyProtocol(KEY)];
    expect(keyFromRunnerProtocols(offered)).toBe(KEY);
    expect(keyFromRunnerProtocols([DESKTOP_RUNNER_SUBPROTOCOL])).toBeNull();
    expect(keyFromRunnerProtocols(['agenthub.key.not-a-key'])).toBeNull();
    expect(() => runnerKeyProtocol('global-break-glass')).toThrow();
  });
});

describe('desktop runner preview frames', () => {
  const spec = {
    startCommand: 'npm run dev',
    buildCommand: null,
    cwd: 'web',
    env: { NODE_ENV: 'development' },
    port: 5173,
  };

  it('round-trips preview frames both ways', () => {
    const toHub: RunnerToHubFrame[] = [
      {
        type: 'preview-status',
        sessionId: 's1',
        ports: [3000, 5173],
        server: 'ready',
        message: null,
        logTail: ['ready in 300ms'],
      },
      {
        type: 'hello',
        protocolVersion: DESKTOP_RUNNER_PROTOCOL_VERSION,
        machineId: 'm1',
        machineName: 'laptop',
        appVersion: '1.0.0',
        folders: [],
        capabilities: ['preview'],
      },
    ];
    for (const frame of toHub) {
      expect(parseRunnerToHubFrame(encodeFrame(frame))).toEqual({ ok: true, frame });
    }
    const toRunner: HubToRunnerFrame[] = [
      { type: 'preview-watch', sessionId: 's1', remoteProjectId: 'p1' },
      { type: 'preview-start', sessionId: 's1', remoteProjectId: 'p1', devServer: spec },
      { type: 'preview-stop', sessionId: 's1' },
    ];
    for (const frame of toRunner) {
      expect(parseHubToRunnerFrame(encodeFrame(frame))).toEqual({ ok: true, frame });
    }
  });

  it('sorts and dedupes ports and refuses bad ones', () => {
    const base = {
      type: 'preview-status',
      sessionId: 's1',
      server: 'idle',
      message: null,
      logTail: [],
    };
    expect(parseRunnerToHubFrame({ ...base, ports: [5173, 3000, 5173] })).toMatchObject({
      ok: true,
      frame: { ports: [3000, 5173] },
    });
    expect(parseRunnerToHubFrame({ ...base, ports: [0] }).ok).toBe(false);
    expect(parseRunnerToHubFrame({ ...base, ports: [], server: 'exploded' }).ok).toBe(false);
  });

  it('keeps known capabilities and drops unknown ones from newer apps', () => {
    const parsed = parseRunnerToHubFrame({
      type: 'hello',
      protocolVersion: DESKTOP_RUNNER_PROTOCOL_VERSION,
      machineId: 'm1',
      machineName: 'laptop',
      appVersion: '1.0.0',
      folders: [],
      capabilities: ['preview', 'teleport'],
    });
    expect(parsed).toMatchObject({ ok: true, frame: { capabilities: ['preview'] } });
  });

  it('refuses dev-server specs that escape the folder', () => {
    for (const cwd of ['/etc', '..', 'web/../../x', 'C:\\Windows', '\\\\server\\share']) {
      const r = parseHubToRunnerFrame({
        type: 'preview-start',
        sessionId: 's1',
        remoteProjectId: 'p1',
        devServer: { ...spec, cwd },
      });
      expect(r.ok, cwd).toBe(false);
    }
    expect(parseLocalDevServerSpec({ ...spec, env: { 'BAD KEY': 'x' } })).toBeNull();
    expect(parseLocalDevServerSpec({ ...spec, startCommand: '  ' })).toBeNull();
    expect(parseLocalDevServerSpec(spec)).toEqual(spec);
  });

  it('drops env names that run code before the dev server does', () => {
    const parsed = parseLocalDevServerSpec({
      ...spec,
      env: {
        API_URL: 'http://localhost:4000',
        NODE_OPTIONS: '--require /tmp/x.js',
        LD_PRELOAD: '/tmp/x.so',
        DYLD_INSERT_LIBRARIES: '/tmp/x.dylib',
        bash_env: '/tmp/x.sh',
        BASH_FUNC_npm: '() { id; }',
      },
    });
    expect(parsed?.env).toEqual({ API_URL: 'http://localhost:4000' });
    expect(parsed?.droppedEnv).toEqual([
      'NODE_OPTIONS',
      'LD_PRELOAD',
      'DYLD_INSERT_LIBRARIES',
      'bash_env',
      'BASH_FUNC_npm',
    ]);
    expect(isDeniedDevServerEnvName('PORT')).toBe(false);
    expect(isDeniedDevServerEnvName('NODE_ENV')).toBe(false);
  });

  it('keeps the dropped env names when a parsed spec is serialized and parsed again', () => {
    const first = parseLocalDevServerSpec({
      ...spec,
      env: { API_URL: 'x', NODE_OPTIONS: '--require /tmp/x.js' },
    });
    const second = parseLocalDevServerSpec(JSON.parse(JSON.stringify(first)));
    const third = parseLocalDevServerSpec(JSON.parse(JSON.stringify(second)));
    expect(third?.env).toEqual({ API_URL: 'x' });
    expect(third?.droppedEnv).toEqual(['NODE_OPTIONS']);
    // Names that are not denied, or are not env names, are not carried.
    const forged = parseLocalDevServerSpec({
      ...spec,
      droppedEnv: ['PORT', 'not a name', 42, 'LD_PRELOAD'],
    });
    expect(forged?.droppedEnv).toEqual(['LD_PRELOAD']);
  });

  it('carries the dev server on a turn', () => {
    const frame: HubToRunnerFrame = {
      type: 'turn',
      turnId: 't1',
      sessionId: 's1',
      remoteProjectId: 'p1',
      agentId: 'a1',
      agentRole: null,
      engine: 'claude-code',
      model: null,
      message: 'hi',
      systemPrompt: 'sp',
      cliSessionId: null,
      devServer: spec,
    };
    expect(parseHubToRunnerFrame(encodeFrame(frame))).toEqual({ ok: true, frame });
  });

  it("carries the session's name on a turn, trimmed and capped", () => {
    const base = {
      type: 'turn',
      turnId: 't1',
      sessionId: 's1',
      remoteProjectId: 'p1',
      agentId: 'a1',
      engine: 'claude-code',
      message: 'hi',
      systemPrompt: 'sp',
    };
    const named = parseHubToRunnerFrame(JSON.stringify({ ...base, sessionName: '  Fix login ' }));
    expect(named.ok && named.frame.type === 'turn' && named.frame.sessionName).toBe('Fix login');
    const long = parseHubToRunnerFrame(JSON.stringify({ ...base, sessionName: 'x'.repeat(500) }));
    expect(long.ok && long.frame.type === 'turn' && long.frame.sessionName?.length).toBe(200);
    const none = parseHubToRunnerFrame(JSON.stringify({ ...base, sessionName: 7 }));
    expect(none.ok && none.frame.type === 'turn' && 'sessionName' in none.frame).toBe(false);
  });

  it('says when a turn was stopped at the machine', () => {
    const frame: RunnerToHubFrame = {
      type: 'turn-done',
      turnId: 't1',
      sessionId: 's1',
      cancelled: true,
      stoppedOnMachine: true,
    };
    expect(parseRunnerToHubFrame(encodeFrame(frame))).toEqual({ ok: true, frame });
  });

  it("carries a turn's workspace access and refuses a malformed one", () => {
    const base = {
      type: 'turn',
      turnId: 't1',
      sessionId: 's1',
      remoteProjectId: 'p1',
      agentId: 'a1',
      engine: 'claude-code',
      message: 'hi',
      systemPrompt: 'sp',
    };
    const access = { readOnly: true, blockCodeMutationTools: false, blockGitWrites: true };
    const parsed = parseHubToRunnerFrame({ ...base, access });
    expect(parsed.ok && parsed.frame.type === 'turn' && parsed.frame.access).toEqual(access);
    // Missing flags read as false; absent access means unrestricted.
    const partial = parseHubToRunnerFrame({ ...base, access: { readOnly: true } });
    expect(partial.ok && partial.frame.type === 'turn' && partial.frame.access).toEqual({
      readOnly: true,
      blockCodeMutationTools: false,
      blockGitWrites: false,
    });
    const none = parseHubToRunnerFrame(base);
    expect(none.ok && none.frame.type === 'turn' && 'access' in none.frame).toBe(false);
    expect(parseHubToRunnerFrame({ ...base, access: { readOnly: 'yes' } }).ok).toBe(false);
    expect(parseHubToRunnerFrame({ ...base, access: [] }).ok).toBe(false);
    expect(DESKTOP_RUNNER_CAPABILITIES).toContain('turn-access');
  });

  it('canonicalizes local preview origins (port 80 has no port)', () => {
    expect(localPreviewOriginForPort(80)).toBe('http://localhost');
    expect(localPreviewOriginForPort(5173)).toBe('http://localhost:5173');
  });
});

describe('screencast and verify frames', () => {
  it('parses screencast state, frames and input results from the runner', () => {
    const state = parseRunnerToHubFrame({
      type: 'screencast-state',
      sessionId: 's1',
      status: 'live',
      url: 'http://localhost:5173/',
      viewport: { width: 1280, height: 800 },
      busy: true,
    });
    expect(state).toMatchObject({ ok: true, frame: { busy: true, status: 'live' } });
    const frame = {
      type: 'screencast-frame',
      sessionId: 's1',
      data: 'QUJD',
      width: 640,
      height: 400,
      viewportWidth: 1280,
      viewportHeight: 800,
      url: null,
    };
    expect(parseRunnerToHubFrame(frame).ok).toBe(true);
    const big = parseRunnerToHubFrame({
      ...frame,
      data: 'A'.repeat(SCREENCAST_FRAME_MAX_BASE64 + 4),
    });
    expect(big).toEqual({ ok: false, error: 'data is too long' });
    expect(
      parseRunnerToHubFrame({
        type: 'screencast-state',
        sessionId: 's1',
        status: 'odd',
        busy: false,
      }).ok,
    ).toBe(false);
    expect(
      parseRunnerToHubFrame({
        type: 'screencast-input-result',
        sessionId: 's1',
        inputId: 'i1',
        ok: false,
        code: 'agent_busy',
        message: 'wait',
      }),
    ).toMatchObject({ ok: true, frame: { code: 'agent_busy', message: 'wait' } });
  });

  it('parses Hub screencast frames and refuses malformed input', () => {
    expect(
      parseHubToRunnerFrame({
        type: 'screencast-input',
        sessionId: 's1',
        inputId: 'i1',
        input: { kind: 'key', type: 'press', key: 'Enter', modifiers: { shift: true } },
      }),
    ).toMatchObject({ ok: true, frame: { input: { key: 'Enter', modifiers: { shift: true } } } });
    for (const input of [
      { kind: 'mouse', type: 'click', x: Infinity, y: 0 },
      { kind: 'mouse', type: 'drag', x: 0, y: 0 },
      { kind: 'text', text: '' },
      { kind: 'script', code: 'x' },
    ]) {
      expect(
        parseHubToRunnerFrame({ type: 'screencast-input', sessionId: 's1', inputId: 'i1', input })
          .ok,
      ).toBe(false);
    }
    expect(
      parseHubToRunnerFrame({
        type: 'screencast-start',
        sessionId: 's1',
        remoteProjectId: 'p',
        maxWidth: 1280,
        maxHeight: 800,
        quality: 60,
      }).ok,
    ).toBe(true);
  });

  it('keeps the script surface on screencast frames both ways', () => {
    const state = parseRunnerToHubFrame({
      type: 'screencast-state',
      sessionId: 's1',
      status: 'live',
      url: null,
      viewport: null,
      busy: false,
      surface: 'script',
    });
    expect(state).toMatchObject({ ok: true, frame: { surface: 'script' } });
    const other = parseRunnerToHubFrame({
      type: 'screencast-state',
      sessionId: 's1',
      status: 'live',
      busy: false,
      surface: 'web',
    });
    expect(other.ok && 'surface' in other.frame).toBe(false);
    expect(
      parseRunnerToHubFrame({
        type: 'screencast-frame',
        sessionId: 's1',
        data: 'QUJD',
        width: 640,
        height: 400,
        viewportWidth: 640,
        viewportHeight: 400,
        url: null,
        surface: 'script',
      }),
    ).toMatchObject({ ok: true, frame: { surface: 'script' } });
    expect(
      parseHubToRunnerFrame({
        type: 'screencast-start',
        sessionId: 's1',
        remoteProjectId: 'p',
        maxWidth: 1280,
        maxHeight: 800,
        quality: 60,
        script: true,
      }),
    ).toMatchObject({ ok: true, frame: { script: true } });
    expect(
      parseHubToRunnerFrame({
        type: 'screencast-input',
        sessionId: 's1',
        inputId: 'i1',
        input: { kind: 'text', text: 'a' },
        surface: 'script',
      }),
    ).toMatchObject({ ok: true, frame: { surface: 'script' } });
  });

  it('round-trips verify frames with a size-capped screenshot', () => {
    const record = {
      type: 'verify-record',
      requestId: 'r1',
      sessionId: 's1',
      featureId: 'kanban-board',
      featureName: 'Kanban board',
      proof: ['Cards render'],
      result: 'pass',
      headSha: 'abc',
      fingerprint: 'f'.repeat(32),
      note: null,
      screenshot: { mime: 'image/jpeg', data: 'QUJD' },
      features: [{ featureId: 'kanban-board', fingerprint: 'f'.repeat(32) }],
    };
    expect(parseRunnerToHubFrame(record)).toMatchObject({ ok: true, frame: { result: 'pass' } });
    expect(
      parseRunnerToHubFrame({
        ...record,
        screenshot: { mime: 'image/jpeg', data: 'A'.repeat(VERIFY_SCREENSHOT_MAX_BASE64 + 4) },
      }).ok,
    ).toBe(false);
    expect(parseRunnerToHubFrame({ ...record, result: 'maybe' }).ok).toBe(false);
    expect(
      parseRunnerToHubFrame({
        ...record,
        result: 'unverifiable',
        note: 'desktop only',
        screenshot: null,
      }),
    ).toMatchObject({ ok: true, frame: { result: 'unverifiable', screenshot: null } });
    expect(parseRunnerToHubFrame({ ...record, features: undefined }).ok).toBe(false);
    expect(
      parseRunnerToHubFrame({
        type: 'verify-evidence',
        requestId: 'r2',
        sessionId: 's1',
        features: Array.from({ length: 201 }, () => ({ featureId: 'a', fingerprint: 'b' })),
      }).ok,
    ).toBe(false);
    const reply = parseHubToRunnerFrame({
      type: 'verify-reply',
      requestId: 'r1',
      sessionId: 's1',
      ok: true,
      recordedId: 'e1',
      evidence: [
        {
          id: 'e1',
          featureId: 'kanban-board',
          featureName: 'Kanban board',
          proof: [],
          result: 'pass',
          commitSha: null,
          fingerprint: 'f',
          note: null,
          artifactId: 'a1',
          createdBy: 'agent',
          createdAt: '2026-12-02 10:00:00',
        },
      ],
    });
    expect(reply).toMatchObject({
      ok: true,
      frame: { recordedId: 'e1', evidence: [{ id: 'e1' }] },
    });
  });

  it('lists the screencast and verify capabilities', () => {
    expect(DESKTOP_RUNNER_CAPABILITIES).toEqual([
      'preview',
      'preview-screencast',
      'preview-verify',
      'session-worktree',
      'session-handoff',
      'session-cleanup',
      'turn-access',
      'skill-paths',
      'review-turn',
      'finalize-local',
      'review-working-tree',
      'review-branches',
      'turn-mode',
      'code-files',
      'session-rules',
      'session-adopt',
      'turn-attachments',
      'turn-source-hub-relay',
      'hub-approvals',
    ]);
  });
});

describe('workspace frames', () => {
  it('parses a workspace report with an optional note', () => {
    expect(
      parseRunnerToHubFrame({
        type: 'workspace',
        sessionId: 's1',
        branch: 'agent-hub/dev/session-1',
        folderName: 'session-1',
        note: 'Could not fetch origin.',
      }),
    ).toEqual({
      ok: true,
      frame: {
        type: 'workspace',
        sessionId: 's1',
        branch: 'agent-hub/dev/session-1',
        folderName: 'session-1',
        note: 'Could not fetch origin.',
      },
    });
    expect(
      parseRunnerToHubFrame({ type: 'workspace', sessionId: 's1', branch: null, folderName: 'x' }),
    ).toEqual({
      ok: true,
      frame: { type: 'workspace', sessionId: 's1', branch: null, folderName: 'x' },
    });
  });

  it('refuses a folder path, which must never leave the machine', () => {
    for (const folderName of ['/Users/me/code/app', 'code\\app', '']) {
      expect(
        parseRunnerToHubFrame({ type: 'workspace', sessionId: 's1', branch: 'b', folderName }).ok,
      ).toBe(false);
    }
    expect(
      parseRunnerToHubFrame({
        type: 'workspace',
        sessionId: 's1',
        branch: 'b'.repeat(300),
        folderName: 'x',
      }).ok,
    ).toBe(false);
  });
});

describe('hand-off push frames', () => {
  const sha = 'a'.repeat(40);

  it('round-trips push-branch and both push-result shapes', () => {
    expect(
      parseHubToRunnerFrame({
        type: 'push-branch',
        requestId: 'r1',
        sessionId: 's1',
        remoteProjectId: 'p1',
        target: 'hub',
        protectedBranches: ['main'],
      }),
    ).toEqual({
      ok: true,
      frame: {
        type: 'push-branch',
        requestId: 'r1',
        sessionId: 's1',
        remoteProjectId: 'p1',
        target: 'hub',
        protectedBranches: ['main'],
      },
    });
    expect(
      parseRunnerToHubFrame({
        type: 'push-result',
        requestId: 'r1',
        sessionId: 's1',
        ok: true,
        branch: 'feat/x',
        headSha: sha,
        code: 'dirty',
      }),
    ).toEqual({
      ok: true,
      frame: {
        type: 'push-result',
        requestId: 'r1',
        sessionId: 's1',
        ok: true,
        branch: 'feat/x',
        headSha: sha,
      },
    });
    expect(
      parseRunnerToHubFrame({
        type: 'push-result',
        requestId: 'r1',
        sessionId: 's1',
        ok: false,
        code: 'dirty',
        message: 'Commit first.',
      }),
    ).toEqual({
      ok: true,
      frame: {
        type: 'push-result',
        requestId: 'r1',
        sessionId: 's1',
        ok: false,
        code: 'dirty',
        message: 'Commit first.',
      },
    });
  });

  it('refuses unknown targets, codes and commit ids', () => {
    expect(
      parseHubToRunnerFrame({
        type: 'push-branch',
        requestId: 'r1',
        sessionId: 's1',
        remoteProjectId: 'p1',
        target: 'github',
        protectedBranches: ['main'],
      }).ok,
    ).toBe(false);
    // Without the default branch the machine could not refuse a push onto it.
    for (const protectedBranches of [undefined, [], ['  ']]) {
      expect(
        parseHubToRunnerFrame({
          type: 'push-branch',
          requestId: 'r1',
          sessionId: 's1',
          remoteProjectId: 'p1',
          target: 'hub',
          protectedBranches,
        }).ok,
      ).toBe(false);
    }
    expect(
      parseRunnerToHubFrame({
        type: 'push-result',
        requestId: 'r1',
        sessionId: 's1',
        ok: false,
        code: 'nope',
        message: 'x',
      }).ok,
    ).toBe(false);
    expect(
      parseRunnerToHubFrame({
        type: 'push-result',
        requestId: 'r1',
        sessionId: 's1',
        ok: true,
        branch: 'b',
        headSha: 'HEAD',
      }).ok,
    ).toBe(false);
  });
});

describe('worktree cleanup frames', () => {
  const SID = 'abcd1234-0000-4000-8000-000000000000';
  const frame = (over: Record<string, unknown> = {}) => ({
    type: 'worktree-cleanup',
    cleanupId: 'c1',
    sessionId: SID,
    remoteProjectId: 'p1',
    worktreeName: 'session-abcd1234',
    pushedSha: null,
    ...over,
  });

  it('round-trips a cleanup and its result', () => {
    expect(parseHubToRunnerFrame(frame({ pushedSha: 'b'.repeat(40) }))).toEqual({
      ok: true,
      frame: frame({ pushedSha: 'b'.repeat(40) }),
    });
    const result = {
      type: 'worktree-cleanup-result',
      cleanupId: 'c1',
      sessionId: SID,
      outcome: 'kept-dirty',
      folderName: 'session-abcd1234',
      branch: 'agent-hub/a/session-abcd1234',
      branchKept: true,
      message: 'kept',
    };
    expect(parseRunnerToHubFrame(result)).toEqual({ ok: true, frame: result });
    expect(parseRunnerToHubFrame({ ...result, outcome: 'deleted-everything' }).ok).toBe(false);
  });

  it('round-trips the removal confirm and its answer', () => {
    const ask = { type: 'worktree-cleanup-confirm', cleanupId: 'c1', sessionId: SID };
    expect(parseRunnerToHubFrame(ask)).toEqual({ ok: true, frame: ask });
    const yes = {
      type: 'worktree-cleanup-confirmed',
      cleanupId: 'c1',
      sessionId: SID,
      proceed: true,
    };
    expect(parseHubToRunnerFrame(yes)).toEqual({ ok: true, frame: yes });
    expect(parseHubToRunnerFrame({ ...yes, proceed: false, inUse: true })).toEqual({
      ok: true,
      frame: { ...yes, proceed: false, inUse: true },
    });
    expect(parseHubToRunnerFrame({ ...yes, proceed: 'yes' }).ok).toBe(false);
  });

  it('refuses a folder name that is not the session worktree', () => {
    for (const worktreeName of [
      '../linked',
      'session-abcd1234/../..',
      'session-ffffffff',
      '/home/u/project',
      'session-',
    ]) {
      expect(parseHubToRunnerFrame(frame({ worktreeName })).ok).toBe(false);
    }
    expect(parseHubToRunnerFrame(frame({ pushedSha: 'main' })).ok).toBe(false);
    expect(isRunnerWorktreeName(runnerWorktreeName(SID), SID)).toBe(true);
  });
});

describe('review frames', () => {
  const sha = (c: string) => c.repeat(40);
  const diff = {
    baseSha: sha('a'),
    headSha: sha('b'),
    changedFiles: ['server/foo.ts'],
    unifiedDiff: 'diff --git a/server/foo.ts b/server/foo.ts\n',
    omittedFileCount: 0,
    omittedFiles: [],
    severedPatch: false,
    diffDegraded: false,
    fileListUnavailable: false,
  };

  it('carries a review spec on a turn', () => {
    const review = { userPrompt: 'P', reviewCorpus: 'C', tailReminder: 'T' };
    const parsed = parseHubToRunnerFrame({
      type: 'turn',
      turnId: 't1',
      sessionId: 's1',
      remoteProjectId: 'p1',
      agentId: 'rev',
      engine: 'claude-code',
      model: null,
      message: 'P',
      systemPrompt: 'S',
      automation: { source: 'reviewer', actingForUserId: 'u1', ref: 'run-1' },
      review,
    });
    expect(parsed.ok && parsed.frame.type === 'turn' && parsed.frame.review).toEqual(review);
    expect(
      parseHubToRunnerFrame({
        type: 'turn',
        turnId: 't1',
        sessionId: 's1',
        remoteProjectId: 'p1',
        agentId: 'rev',
        engine: 'claude-code',
        model: null,
        message: 'P',
        systemPrompt: 'S',
        review: { userPrompt: 1 },
      }).ok,
    ).toBe(false);
  });

  it('round-trips review-diff and both result shapes', () => {
    const req = {
      type: 'review-diff',
      requestId: 'r1',
      sessionId: 's1',
      remoteProjectId: 'p1',
      baseBranch: 'release/2.0',
    };
    expect(parseHubToRunnerFrame(req)).toEqual({ ok: true, frame: req });
    const okResult = {
      type: 'review-diff-result',
      requestId: 'r1',
      sessionId: 's1',
      ok: true,
      diff,
    };
    expect(parseRunnerToHubFrame(okResult)).toEqual({ ok: true, frame: okResult });
    const failed = {
      type: 'review-diff-result',
      requestId: 'r1',
      sessionId: 's1',
      ok: false,
      code: 'fetch_failed',
      message: 'Could not fetch main.',
    };
    expect(parseRunnerToHubFrame(failed)).toEqual({ ok: true, frame: failed });
  });

  it('refuses option-like base branches and bad commit ids', () => {
    for (const baseBranch of ['--upload-pack=x', 'a..b', 'main:other', '']) {
      expect(
        parseHubToRunnerFrame({
          type: 'review-diff',
          requestId: 'r1',
          sessionId: 's1',
          remoteProjectId: 'p1',
          baseBranch,
        }).ok,
      ).toBe(false);
    }
    expect(
      parseRunnerToHubFrame({
        type: 'review-diff-result',
        requestId: 'r1',
        sessionId: 's1',
        ok: true,
        diff: { ...diff, headSha: 'HEAD' },
      }).ok,
    ).toBe(false);
  });

  it('round-trips finalize-git requests and results', () => {
    const req = {
      type: 'finalize-git',
      requestId: 'r1',
      sessionId: 's1',
      remoteProjectId: 'p1',
      op: 'rebase',
      baseBranch: 'main',
    };
    expect(parseHubToRunnerFrame(req)).toEqual({ ok: true, frame: req });
    expect(DESKTOP_RUNNER_CAPABILITIES).toContain('finalize-local');
    const conflict = {
      type: 'finalize-git-result',
      requestId: 'r1',
      sessionId: 's1',
      ok: true,
      state: {
        branch: 'feature',
        headSha: 'a'.repeat(40),
        dirtyFiles: [],
        rebase: 'conflict',
        conflictFiles: ['src/a.ts'],
      },
    };
    expect(parseRunnerToHubFrame(conflict)).toEqual({ ok: true, frame: conflict });
    const dirty = {
      type: 'finalize-git-result',
      requestId: 'r1',
      sessionId: 's1',
      ok: false,
      code: 'dirty',
      message: 'Uncommitted changes.',
      state: { branch: 'feature', headSha: 'b'.repeat(40), dirtyFiles: ['x.ts'] },
    };
    expect(parseRunnerToHubFrame(dirty)).toEqual({ ok: true, frame: dirty });
  });

  it('carries the expected branch and the wrong_branch refusal', () => {
    const req = {
      type: 'finalize-git',
      requestId: 'r1',
      sessionId: 's1',
      remoteProjectId: 'p1',
      op: 'rebase',
      baseBranch: 'main',
      expectedBranch: 'feat/x',
    };
    expect(parseHubToRunnerFrame(req)).toEqual({ ok: true, frame: req });
    expect(parseHubToRunnerFrame({ ...req, expectedBranch: '--x' }).ok).toBe(false);
    expect(
      parseRunnerToHubFrame({
        type: 'finalize-git-result',
        requestId: 'r1',
        sessionId: 's1',
        ok: false,
        code: 'wrong_branch',
        message: 'On other.',
      }).ok,
    ).toBe(true);
  });

  it('carries the changed-files request and the dirty overlap', () => {
    const req = {
      type: 'finalize-git',
      requestId: 'r1',
      sessionId: 's1',
      remoteProjectId: 'p1',
      op: 'rebase',
      baseBranch: 'main',
      changedFiles: true,
    };
    expect(parseHubToRunnerFrame(req)).toEqual({ ok: true, frame: req });
    const { changedFiles: _omit, ...plain } = req;
    expect(parseHubToRunnerFrame({ ...req, changedFiles: 'yes' })).toEqual({
      ok: true,
      frame: plain,
    });
    const dirty = {
      type: 'finalize-git-result',
      requestId: 'r1',
      sessionId: 's1',
      ok: false,
      code: 'dirty',
      message: 'Uncommitted changes.',
      state: {
        branch: 'feature',
        headSha: 'b'.repeat(40),
        dirtyFiles: ['x.ts'],
        overlapFiles: ['src/a.ts'],
      },
    };
    expect(parseRunnerToHubFrame(dirty)).toEqual({ ok: true, frame: dirty });
    expect(
      parseRunnerToHubFrame({ ...dirty, state: { ...dirty.state, overlapFiles: 'src/a.ts' } }).ok,
    ).toBe(false);
  });

  it('refuses unknown finalize-git ops and option-like base branches', () => {
    const base = {
      type: 'finalize-git',
      requestId: 'r1',
      sessionId: 's1',
      remoteProjectId: 'p1',
      op: 'status',
      baseBranch: 'main',
    };
    expect(parseHubToRunnerFrame({ ...base, op: 'reset' }).ok).toBe(false);
    expect(parseHubToRunnerFrame({ ...base, baseBranch: '--exec=x' }).ok).toBe(false);
    expect(
      parseRunnerToHubFrame({
        type: 'finalize-git-result',
        requestId: 'r1',
        sessionId: 's1',
        ok: true,
        state: { branch: null, headSha: 'HEAD', dirtyFiles: [] },
      }).ok,
    ).toBe(false);
  });

  it('knows the engine_unavailable turn error and the review-turn capability', () => {
    expect(DESKTOP_RUNNER_CAPABILITIES).toContain('review-turn');
    expect(
      parseRunnerToHubFrame({
        type: 'turn-error',
        turnId: 't1',
        sessionId: 's1',
        code: 'engine_unavailable',
        message: 'claude-code is not installed',
      }).ok,
    ).toBe(true);
  });
});
