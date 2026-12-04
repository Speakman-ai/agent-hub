import { describe, expect, it } from 'vitest';
import { parseHubToRunnerFrame, parseRunnerToHubFrame } from './desktopRunnerProtocol';

describe('engine start failures on the wire', () => {
  const turnError = {
    type: 'turn-error',
    turnId: 't1',
    sessionId: 's1',
    code: 'engine_unavailable',
    message: 'Codex could not start on this computer.',
  };

  it('keeps the engine, class, ref and usable engines of an engine_unavailable turn-error', () => {
    const r = parseRunnerToHubFrame({
      ...turnError,
      engineFailure: {
        engine: 'codex-cli',
        kind: 'broken_install',
        ref: 'ab12cd34',
        usableEngines: ['claude-code', 'gemini-cli', 'not-an-engine'],
      },
    });
    expect(r.ok && r.frame).toMatchObject({
      engineFailure: {
        engine: 'codex-cli',
        kind: 'broken_install',
        ref: 'ab12cd34',
        usableEngines: ['claude-code'],
      },
    });
  });

  it('drops a malformed failure, and any failure on other codes', () => {
    const bad = parseRunnerToHubFrame({ ...turnError, engineFailure: { engine: 'codex-cli' } });
    expect(bad.ok && 'engineFailure' in bad.frame).toBe(false);
    const other = parseRunnerToHubFrame({
      ...turnError,
      code: 'failed',
      engineFailure: { engine: 'codex-cli', kind: 'broken_install' },
    });
    expect(other.ok && 'engineFailure' in other.frame).toBe(false);
  });

  it("carries the machine's saved reviewer engine in hello and runner-settings", () => {
    const hello = parseRunnerToHubFrame({
      type: 'hello',
      protocolVersion: 1,
      machineId: 'm1',
      machineName: 'Mac',
      appVersion: '1.0.0',
      folders: [],
      reviewerEngine: 'claude-code',
    });
    expect(hello.ok && hello.frame).toMatchObject({ reviewerEngine: 'claude-code' });
    const settings = parseRunnerToHubFrame({
      type: 'runner-settings',
      automatedTurns: true,
      reviewerEngine: 'nope',
    });
    expect(settings.ok && 'reviewerEngine' in settings.frame).toBe(false);
  });

  it('passes rememberEngine on a review turn', () => {
    const r = parseHubToRunnerFrame({
      type: 'turn',
      turnId: 't1',
      sessionId: 's1',
      remoteProjectId: 'p1',
      agentId: 'rev',
      engine: 'claude-code',
      model: null,
      message: 'm',
      systemPrompt: 's',
      review: { userPrompt: 'u', reviewCorpus: null, tailReminder: 't', rememberEngine: true },
    });
    expect(r.ok && r.frame).toMatchObject({ review: { rememberEngine: true } });
  });
});
