import { describe, expect, it } from 'vitest';
import { parseHubToRunnerFrame, parseRunnerToHubFrame } from './desktopRunnerProtocol';

const approval = {
  type: 'site-approval',
  requestId: 'r1',
  sessionId: 's1',
  kind: 'read_sensitive',
  action: 'devtools_storage',
  url: 'https://shop.example.com/',
  description: 'Read storage',
};

describe('site policy frames', () => {
  it('round-trips the runner requests', () => {
    for (const frame of [
      { type: 'site-policy', requestId: 'r1', sessionId: 's1' },
      approval,
      { type: 'site-approval-cancel', requestId: 'r1', sessionId: 's1' },
    ]) {
      const parsed = parseRunnerToHubFrame(JSON.stringify(frame));
      expect(parsed).toEqual({ ok: true, frame });
    }
  });

  it('refuses an approval for an unknown kind or a non-devtools action', () => {
    expect(parseRunnerToHubFrame(JSON.stringify({ ...approval, kind: 'everything' })).ok).toBe(
      false,
    );
    expect(parseRunnerToHubFrame(JSON.stringify({ ...approval, action: 'send_email' })).ok).toBe(
      false,
    );
  });

  it('parses the Hub replies and refuses a bad policy value', () => {
    const policy = {
      type: 'site-policy-reply',
      requestId: 'r1',
      sessionId: 's1',
      ok: true,
      entries: [{ domain: 'example.com', policy: 'block' }],
    };
    expect(parseHubToRunnerFrame(JSON.stringify(policy))).toEqual({ ok: true, frame: policy });
    expect(
      parseHubToRunnerFrame(
        JSON.stringify({ ...policy, entries: [{ domain: 'example.com', policy: 'maybe' }] }),
      ).ok,
    ).toBe(false);
    const reply = {
      type: 'site-approval-reply',
      requestId: 'r1',
      sessionId: 's1',
      ok: true,
      proceed: false,
      markdown: '## refused',
      hostDetail: 'approval_deny',
      halt: 'denied',
    };
    expect(parseHubToRunnerFrame(JSON.stringify(reply))).toEqual({ ok: true, frame: reply });
  });

  it('keeps the turn flag that says the Hub answers site policy requests', () => {
    const turn = {
      type: 'turn',
      turnId: 't1',
      sessionId: 's1',
      remoteProjectId: 'p',
      agentId: 'a',
      engine: 'claude-code',
      model: null,
      message: 'hi',
      systemPrompt: 'P',
    };
    const withFlag = parseHubToRunnerFrame(JSON.stringify({ ...turn, sitePolicy: true }));
    expect(withFlag.ok && withFlag.frame.type === 'turn' && withFlag.frame.sitePolicy).toBe(true);
    const without = parseHubToRunnerFrame(JSON.stringify(turn));
    expect(without.ok && without.frame.type === 'turn' && without.frame.sitePolicy).toBeFalsy();
  });
});
