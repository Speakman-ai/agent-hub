import { describe, expect, it } from 'vitest';
import { parseHubToRunnerFrame, parseRunnerToHubFrame } from './desktopRunnerProtocol';

const SHA = 'a'.repeat(40);

describe('session adopt frames', () => {
  it('parses adopt-branch and refuses a bad commit or branch', () => {
    const frame = {
      type: 'adopt-branch',
      requestId: 'r1',
      sessionId: 's1',
      remoteProjectId: 'p1',
      target: 'hub',
      branch: 'agent-hub/dev/session-1',
      headSha: SHA,
    };
    const ok = parseHubToRunnerFrame(JSON.stringify(frame));
    expect(ok).toEqual({ ok: true, frame });
    expect(parseHubToRunnerFrame(JSON.stringify({ ...frame, headSha: 'nope' })).ok).toBe(false);
    expect(parseHubToRunnerFrame(JSON.stringify({ ...frame, branch: '--upload-pack=x' })).ok).toBe(
      false,
    );
    expect(parseHubToRunnerFrame(JSON.stringify({ ...frame, target: 'elsewhere' })).ok).toBe(false);
  });

  it('parses an adopt-branch with no branch, and refuses half a branch', () => {
    const bare = { type: 'adopt-branch', requestId: 'r1', sessionId: 's1', remoteProjectId: 'p1' };
    expect(parseHubToRunnerFrame(JSON.stringify(bare))).toEqual({ ok: true, frame: bare });
    expect(parseHubToRunnerFrame(JSON.stringify({ ...bare, branch: 'b' })).ok).toBe(false);
  });

  it('parses adopt-result both ways', () => {
    const good = { type: 'adopt-result', requestId: 'r1', sessionId: 's1', ok: true };
    expect(parseRunnerToHubFrame(JSON.stringify(good))).toEqual({ ok: true, frame: good });
    const bad = { ...good, ok: false, code: 'folder_exists', message: 'old folder' };
    expect(parseRunnerToHubFrame(JSON.stringify(bad))).toEqual({ ok: true, frame: bad });
    expect(parseRunnerToHubFrame(JSON.stringify({ ...bad, code: 'whatever' })).ok).toBe(false);
  });

  it("carries a turn's checkoutBranch", () => {
    const turn = {
      type: 'turn',
      turnId: 't1',
      sessionId: 's1',
      remoteProjectId: 'p1',
      agentId: 'a1',
      engine: 'claude-code',
      model: null,
      message: 'hi',
      systemPrompt: 'prompt',
      cliSessionId: null,
      checkoutBranch: 'agent-hub/dev/session-1',
    };
    const parsed = parseHubToRunnerFrame(JSON.stringify(turn));
    expect(parsed.ok && parsed.frame.type === 'turn' && parsed.frame.checkoutBranch).toBe(
      'agent-hub/dev/session-1',
    );
  });
});
