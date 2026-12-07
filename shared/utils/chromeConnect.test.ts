import { describe, expect, it } from 'vitest';
import {
  chromeConnectCardPolls,
  chromeConnectHubUrl,
  INITIAL_CHROME_CONNECT_CARD,
  isTerminalChromeConnectError,
  reduceChromeConnectCard as reduce,
  type ChromeConnectStateWire,
} from './chromeConnect';

const req = (sessionId: string, requestId: string) => ({
  requestId,
  sessionId,
  reason: '',
  requestedAt: 1,
  expiresAt: 2,
});
const wire = (r: ReturnType<typeof req> | null): ChromeConnectStateWire => ({
  request: r,
  connected: false,
  hubUrl: null,
});

describe('chrome connect helpers', () => {
  it('treats auth and missing-session answers as terminal, everything else as passing', () => {
    for (const status of [401, 403, 404]) {
      expect(isTerminalChromeConnectError(Object.assign(new Error('x'), { status }))).toBe(true);
    }
    expect(isTerminalChromeConnectError(Object.assign(new Error('x'), { status: 500 }))).toBe(
      false,
    );
    expect(isTerminalChromeConnectError(new TypeError('Failed to fetch'))).toBe(false);
    expect(isTerminalChromeConnectError(null)).toBe(false);
  });

  it('prefers the server public URL and strips /api', () => {
    expect(chromeConnectHubUrl({ hubUrl: 'https://hub.test/' }, 'x')).toBe('https://hub.test');
    expect(chromeConnectHubUrl({ hubUrl: null }, 'https://r.test/api')).toBe('https://r.test');
  });
});

describe('reduceChromeConnectCard', () => {
  const onA = reduce(INITIAL_CHROME_CONNECT_CARD, { type: 'session', sessionId: 'A' });

  it("ignores another session's read, failure and cancel completion", () => {
    let s = reduce(onA, { type: 'loaded', sessionId: 'A', data: wire(req('A', 'a1')) });
    s = reduce(s, { type: 'session', sessionId: 'B' });
    s = reduce(s, { type: 'loaded', sessionId: 'B', data: wire(req('B', 'b1')) });
    // A's Cancel answers after B's card loaded.
    s = reduce(s, { type: 'ended', sessionId: 'A', requestId: 'a1' });
    s = reduce(s, { type: 'failed', sessionId: 'A', terminal: true });
    s = reduce(s, { type: 'loaded', sessionId: 'A', data: wire(null) });
    expect(s.data?.request?.requestId).toBe('b1');
    expect(chromeConnectCardPolls(s)).toBe(true);
  });

  it('keeps the card and polls after a passing failure, clears on a terminal one', () => {
    const shown = reduce(onA, { type: 'loaded', sessionId: 'A', data: wire(req('A', 'a1')) });
    const failed = reduce(shown, { type: 'failed', sessionId: 'A', terminal: false });
    expect(failed.data?.request?.requestId).toBe('a1');
    expect(chromeConnectCardPolls(failed)).toBe(true);
    const gone = reduce(failed, { type: 'failed', sessionId: 'A', terminal: true });
    expect(gone.data).toBeNull();
    expect(chromeConnectCardPolls(gone)).toBe(false);
  });

  it('never revives an ended request from a late read', () => {
    let s = reduce(onA, { type: 'loaded', sessionId: 'A', data: wire(req('A', 'a1')) });
    s = reduce(s, { type: 'ended', sessionId: 'A', requestId: 'a1' });
    s = reduce(s, { type: 'loaded', sessionId: 'A', data: wire(req('A', 'a1')) });
    expect(s.data?.request).toBeNull();
    s = reduce(s, { type: 'loaded', sessionId: 'A', data: wire(req('A', 'a2')) });
    expect(s.data?.request?.requestId).toBe('a2');
  });
});
