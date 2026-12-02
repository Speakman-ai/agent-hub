import { describe, expect, it } from 'vitest';
import {
  DESKTOP_RUNNER_PROTOCOL_VERSION,
  DESKTOP_RUNNER_SUBPROTOCOL,
  encodeFrame,
  keyFromRunnerProtocols,
  localPreviewOriginForPort,
  parseHubToRunnerFrame,
  parseLocalDevServerSpec,
  parseRunnerToHubFrame,
  runnerKeyProtocol,
  type HubToRunnerFrame,
  type RunnerToHubFrame,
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

  it('refuses malformed and unknown frames', () => {
    expect(parseRunnerToHubFrame('not json').ok).toBe(false);
    expect(parseRunnerToHubFrame('[]').ok).toBe(false);
    expect(parseRunnerToHubFrame({ type: 'turn' }).ok).toBe(false);
    expect(parseHubToRunnerFrame({ type: 'hello' }).ok).toBe(false);
    expect(
      parseRunnerToHubFrame({ type: 'pty-data', sessionId: 's', data: 'not base64!' }).ok,
    ).toBe(false);
    expect(parseHubToRunnerFrame({ type: 'cancel', turnId: '../etc' }).ok).toBe(false);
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

  it('canonicalizes local preview origins (port 80 has no port)', () => {
    expect(localPreviewOriginForPort(80)).toBe('http://localhost');
    expect(localPreviewOriginForPort(5173)).toBe('http://localhost:5173');
  });
});
