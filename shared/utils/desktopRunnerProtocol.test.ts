import { describe, expect, it } from 'vitest';
import {
  DESKTOP_RUNNER_PROTOCOL_VERSION,
  DESKTOP_RUNNER_SUBPROTOCOL,
  encodeFrame,
  keyFromRunnerProtocols,
  parseHubToRunnerFrame,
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
