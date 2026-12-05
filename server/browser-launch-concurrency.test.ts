import { describe, it, expect, beforeEach, vi } from 'vitest';

const concurrencyMock = vi.hoisted(() => {
  let launchCount = 0;
  return {
    getLaunchCount: () => launchCount,
    reset: () => {
      launchCount = 0;
    },
    launch: async () => {
      launchCount++;
      await new Promise((r) => setTimeout(r, 20));
      return {
        newContext: async () => ({
          newPage: async () => ({
            setDefaultTimeout: () => {},
            setDefaultNavigationTimeout: () => {},
            url: () => 'about:blank',
            close: async () => {},
          }),
          close: async () => {},
        }),
        close: async () => {},
      };
    },
  };
});

vi.mock('playwright', () => ({
  chromium: {
    executablePath: () => '/tmp/fake-chromium-for-tests',
    launch: concurrencyMock.launch,
  },
}));

import { getOrCreateBrowserSessionForChat } from './browser-tools.js';
import {
  __resetBrowserRegistryForTests,
  __resetStagehandLoaderForTests,
  addBrowserLaunchHook,
  BROWSER_LAUNCH_HOOK_TIMEOUT_MS,
  getBrowserSession,
  incrementBrowserToolOpEntered,
  launchBrowserSession,
} from './browser.js';
import {
  resetBrowserSecurityTestOverrides,
  __setBrowserConcurrencyForTests,
} from './browser-host-policy.js';

describe('launchBrowserSession — pinned id singleflight', () => {
  beforeEach(() => {
    __resetBrowserRegistryForTests();
    __resetStagehandLoaderForTests();
    concurrencyMock.reset();
    resetBrowserSecurityTestOverrides();
    vi.clearAllMocks();
  });

  it('dedupes concurrent launches with the same id', async () => {
    const id = 'chat-session-concurrent';
    const [a, b] = await Promise.all([launchBrowserSession({ id }), launchBrowserSession({ id })]);
    expect(a).toBe(b);
    expect(concurrencyMock.getLaunchCount()).toBe(1);
    expect(a.page).toBeDefined();
    expect(a.stagehand).toBeUndefined();
  });

  it('reuses registered session when launchBrowserSession is called again with same id', async () => {
    const id = 'chat-session-reuse';
    const first = await launchBrowserSession({ id });
    const afterFirst = concurrencyMock.getLaunchCount();
    const second = await launchBrowserSession({ id });
    expect(second).toBe(first);
    expect(concurrencyMock.getLaunchCount()).toBe(afterFirst);
  });

  it('getOrCreateBrowserSessionForChat does not double-launch the same chat id concurrently', async () => {
    const id = 'get-or-create-race';
    const [a, b] = await Promise.all([
      getOrCreateBrowserSessionForChat(id),
      getOrCreateBrowserSessionForChat(id),
    ]);
    expect(a).toBe(b);
    expect(concurrencyMock.getLaunchCount()).toBe(1);
  });

  it('rejects launches over the cap when every browser has a step in flight', async () => {
    __setBrowserConcurrencyForTests(2);
    await launchBrowserSession({ id: 'cap-a' });
    await launchBrowserSession({ id: 'cap-b' });
    incrementBrowserToolOpEntered('cap-a');
    incrementBrowserToolOpEntered('cap-b');
    await expect(launchBrowserSession({ id: 'cap-c' })).rejects.toThrow(/capacity reached/i);
  });

  it('at the cap, closes the longest-idle browser instead of refusing', async () => {
    __setBrowserConcurrencyForTests(2);
    await launchBrowserSession({ id: 'cap-a' });
    await launchBrowserSession({ id: 'cap-b' });
    incrementBrowserToolOpEntered('cap-b');
    const c = await launchBrowserSession({ id: 'cap-c' });
    expect(c.id).toBe('cap-c');
    expect(getBrowserSession('cap-a')).toBeUndefined();
    expect(getBrowserSession('cap-b')).toBeDefined();
  });
});

describe('launchBrowserSession: launch hooks', () => {
  beforeEach(() => {
    __resetBrowserRegistryForTests();
    concurrencyMock.reset();
    resetBrowserSecurityTestOverrides();
  });

  it('waits for a hook before returning the browser', async () => {
    const order: string[] = [];
    const remove = addBrowserLaunchHook(async (s) => {
      await new Promise((r) => setTimeout(r, 10));
      order.push(`hook:${s.id}`);
    });
    try {
      await launchBrowserSession({ id: 'hooked' });
      order.push('returned');
    } finally {
      remove();
    }
    expect(order).toEqual(['hook:hooked', 'returned']);
  });

  it('a browser running its hooks counts once against capacity and is not reclaimed by an overlapping launch', async () => {
    __setBrowserConcurrencyForTests(2);
    let releaseA: () => void = () => {};
    let hookStarted: () => void = () => {};
    const started = new Promise<void>((r) => (hookStarted = r));
    const remove = addBrowserLaunchHook((s) =>
      s.id === 'cap-a'
        ? new Promise<void>((r) => {
            releaseA = r;
            hookStarted();
          })
        : Promise.resolve(),
    );
    try {
      const a = launchBrowserSession({ id: 'cap-a' });
      await started;
      const b = await launchBrowserSession({ id: 'cap-b' });
      expect(b.id).toBe('cap-b');
      expect(getBrowserSession('cap-a')).toBeDefined();
      releaseA();
      const launchedA = await a;
      expect(getBrowserSession('cap-a')).toBe(launchedA);
    } finally {
      remove();
      __setBrowserConcurrencyForTests(null);
    }
  });

  it('a caller of an id whose hooks are still running waits for them', async () => {
    let release: () => void = () => {};
    let hookStarted: () => void = () => {};
    const started = new Promise<void>((r) => (hookStarted = r));
    const remove = addBrowserLaunchHook(
      () =>
        new Promise<void>((r) => {
          release = r;
          hookStarted();
        }),
    );
    try {
      const first = launchBrowserSession({ id: 'hook-wait' });
      await started;
      let secondDone = false;
      const second = launchBrowserSession({ id: 'hook-wait' }).then((s) => {
        secondDone = true;
        return s;
      });
      await new Promise((r) => setTimeout(r, 5));
      expect(secondDone).toBe(false);
      release();
      expect(await second).toBe(await first);
    } finally {
      remove();
    }
  });

  it('a failing or hung hook never fails or blocks the launch past its bound', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const removeFail = addBrowserLaunchHook(async () => {
      throw new Error('nope');
    });
    const removeHang = addBrowserLaunchHook(() => new Promise(() => {}));
    try {
      const launched = launchBrowserSession({ id: 'hook-hang' });
      await vi.advanceTimersByTimeAsync(BROWSER_LAUNCH_HOOK_TIMEOUT_MS + 50);
      await expect(launched).resolves.toMatchObject({ id: 'hook-hang' });
    } finally {
      removeFail();
      removeHang();
      vi.useRealTimers();
    }
  });
});
