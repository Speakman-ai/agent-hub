import { describe, expect, it } from 'vitest';
import {
  FLOW_SECRET_MAX_VALUE_CHARS,
  encodeFrame,
  parseHubToRunnerFrame,
  parseRunnerToHubFrame,
} from './desktopRunnerProtocol.js';

const SECRET = 'protocol-fixture-secret';

describe('flow secret frames', () => {
  it('parse a credential request and a skill request from the runner', () => {
    expect(
      parseRunnerToHubFrame(
        JSON.stringify({
          type: 'flow-secret',
          requestId: 'r1',
          sessionId: 's1',
          source: { kind: 'credential-request', credentialRequestId: 'bank-login' },
        }),
      ),
    ).toMatchObject({ ok: true, frame: { source: { credentialRequestId: 'bank-login' } } });
    const skill = parseRunnerToHubFrame(
      JSON.stringify({
        type: 'flow-secret',
        requestId: 'r1',
        sessionId: 's1',
        source: { kind: 'skill', refs: [{ skill: 'bank', key: 'BANK_PASSWORD', extra: 1 }] },
      }),
    );
    expect(skill).toMatchObject({
      ok: true,
      frame: { source: { kind: 'skill', refs: [{ skill: 'bank', key: 'BANK_PASSWORD' }] } },
    });
    expect(
      parseRunnerToHubFrame(
        JSON.stringify({
          type: 'flow-secret',
          requestId: 'r1',
          sessionId: 's1',
          source: { kind: 'skill', refs: [{ skill: 'bank', key: 'no spaces' }] },
        }),
      ).ok,
    ).toBe(false);
  });

  it('carry values only on success, and a malformed reply never names a value', () => {
    const ok = parseHubToRunnerFrame(
      encodeFrame({
        type: 'flow-secret-reply',
        requestId: 'r1',
        sessionId: 's1',
        ok: true,
        values: { password: SECRET, 'bank/BANK_PASSWORD': SECRET },
      }),
    );
    expect(ok).toMatchObject({ ok: true, frame: { values: { password: SECRET } } });
    const failed = parseHubToRunnerFrame(
      JSON.stringify({
        type: 'flow-secret-reply',
        requestId: 'r1',
        sessionId: 's1',
        ok: false,
        code: 'expired',
        error: 'expired',
        values: { password: SECRET },
      }),
    );
    expect(failed.ok && 'values' in failed.frame).toBe(false);
    const tooLong = parseHubToRunnerFrame(
      JSON.stringify({
        type: 'flow-secret-reply',
        requestId: 'r1',
        sessionId: 's1',
        ok: true,
        values: { password: `${SECRET}${'x'.repeat(FLOW_SECRET_MAX_VALUE_CHARS)}` },
      }),
    );
    expect(tooLong.ok).toBe(false);
    expect(JSON.stringify(tooLong)).not.toContain(SECRET);
    const badCode = parseHubToRunnerFrame(
      JSON.stringify({
        type: 'flow-secret-reply',
        requestId: 'r1',
        sessionId: 's1',
        ok: false,
        code: 'nope',
      }),
    );
    expect(badCode.ok).toBe(false);
  });

  it('keep the turn flag that says the Hub answers them', () => {
    const r = parseHubToRunnerFrame(
      JSON.stringify({
        type: 'turn',
        turnId: 't1',
        sessionId: 's1',
        remoteProjectId: 'p',
        agentId: 'a',
        engine: 'claude-code',
        model: null,
        message: 'm',
        systemPrompt: 'p',
        flowSecrets: true,
      }),
    );
    expect(r).toMatchObject({ ok: true, frame: { flowSecrets: true } });
  });

  it('keep values whose keys are named like Object.prototype members', () => {
    const r = parseHubToRunnerFrame(
      '{"type":"flow-secret-reply","requestId":"r1","sessionId":"s1","ok":true,"values":{"__proto__":"a","constructor":"b"}}',
    );
    if (!r.ok || r.frame.type !== 'flow-secret-reply') throw new Error('parse');
    expect(Object.prototype.hasOwnProperty.call(r.frame.values, '__proto__')).toBe(true);
    expect(r.frame.values!['__proto__']).toBe('a');
    expect(r.frame.values!.constructor).toBe('b');
  });
});
