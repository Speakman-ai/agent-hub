import { afterEach, describe, expect, it, vi } from 'vitest';

process.env.NODE_ENV = 'development';
vi.mock('@react-native-async-storage/async-storage', () => ({
  default: {
    getItem: vi.fn(async () => null),
    setItem: vi.fn(async () => undefined),
    removeItem: vi.fn(async () => undefined),
  },
}));
const React = (await import('react')).default;
const TestRenderer = (await import('react-test-renderer')).default;
const act = TestRenderer.act as (cb: () => unknown) => Promise<void>;
const create = TestRenderer.create as (el: any) => { unmount: () => void };

const { getAuthStatus } = await import('../utils/auth');
const { useHostedTerminal } = await import('./useHostedTerminal');

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

describe('useHostedTerminal', () => {
  it('hides the terminal when a probe lands after the chat has rendered', async () => {
    let finish!: () => void;
    globalThis.fetch = vi.fn(
      () =>
        new Promise((r) => {
          finish = () => r({ ok: true, json: async () => ({ hostedTerminal: false }) });
        }),
    ) as any;
    const seen: boolean[] = [];
    function Probe() {
      seen.push(useHostedTerminal('https://late.example/api'));
      return null;
    }
    const probe = getAuthStatus('https://late.example/api', { timeoutMs: 0 });
    let renderer!: { unmount: () => void };
    await act(async () => {
      renderer = create(React.createElement(Probe));
    });
    expect(seen.at(-1)).toBe(true);

    await act(async () => {
      finish();
      await probe;
    });
    expect(seen.at(-1)).toBe(false);
    renderer.unmount();
  });
});
