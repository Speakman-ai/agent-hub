import { describe, expect, it } from 'vitest';
import { parseHubToRunnerFrame, parseRunnerToHubFrame } from './desktopRunnerProtocol';

const ids = { requestId: 'r1', sessionId: 's1' };

describe('approval request frames', () => {
  it('round-trips the runner requests', () => {
    const ask = { type: 'approval-request', ...ids, action: 'send', target: 'Ana', details: '' };
    for (const frame of [
      ask,
      { ...ask, domain: 'mail.example.com' },
      { type: 'approval-request-cancel', ...ids },
    ]) {
      expect(parseRunnerToHubFrame(JSON.stringify(frame))).toEqual({ ok: true, frame });
    }
  });

  it('takes only a known outcome in a reply', () => {
    const reply = {
      type: 'approval-request-reply',
      ...ids,
      outcome: 'not_granted',
      markdown: 'Denied.',
      hostDetail: 'deny',
      hostExit: 2,
    };
    expect(parseHubToRunnerFrame(JSON.stringify(reply))).toEqual({ ok: true, frame: reply });
    expect(parseHubToRunnerFrame(JSON.stringify({ ...reply, outcome: 'maybe' })).ok).toBe(false);
  });

  it('keeps who decides approvals on a turn, and drops a value it does not know', () => {
    const turn = {
      type: 'turn',
      turnId: 't1',
      sessionId: 's1',
      remoteProjectId: 'p',
      agentId: 'a',
      engine: 'claude-code',
      message: 'hi',
      systemPrompt: 'p',
    };
    const approvals = (value?: string) => {
      const r = parseHubToRunnerFrame(JSON.stringify({ ...turn, approvals: value }));
      return r.ok && r.frame.type === 'turn' ? r.frame.approvals : 'unparsed';
    };
    expect(approvals('hub')).toBe('hub');
    expect(approvals('local')).toBe('local');
    expect(approvals()).toBeUndefined();
    expect(approvals('someone')).toBeUndefined();
  });
});
