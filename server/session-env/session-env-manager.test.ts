import { describe, expect, it, beforeEach, vi } from 'vitest';
import { SessionEnvManager } from './session-env-manager.js';
import type { SessionEnv, SessionEnvKind } from './session-env.js';
import type { SessionWorktreeIo, WorktreeExecResult } from './worktree-io.js';
import {
  __resetSessionStartupStatusForTests,
  getSessionStartupStatus,
} from './session-startup-hooks.js';

/** Minimal SessionEnv double — only the manager-facing surface is exercised. */
class FakeEnv {
  readonly createdAtMs = 0;
  lastActivityAtMs = 0;
  disposed = false;
  mountCalls = 0;
  disposeCalls = 0;
  live = 0;
  spawnCalls: string[] = [];
  private readonly hooks = new Set<() => void>();
  worktreeIo: SessionWorktreeIo;

  constructor(
    readonly kind: SessionEnvKind,
    readonly sessionId: string,
    readonly worktreePath: string,
    execImpl?: (cmd: string) => Promise<WorktreeExecResult>,
  ) {
    this.worktreeIo = {
      sharing: 'host-shared',
      hostPath: worktreePath,
      git: async () => ({ stdout: '', stderr: '', exitCode: 0 }),
      exec: async (command) => {
        if (execImpl) return execImpl(command);
        return { stdout: '', stderr: '', exitCode: 0 };
      },
      readFile: async () => Buffer.from(''),
      writeFile: async () => {},
      downloadFile: async () => {},
      uploadFile: async () => {},
      listDir: async () => [],
      stat: async () => null,
      exists: async () => false,
    };
  }

  async mountWorktree() {
    this.mountCalls++;
    return { hostPath: this.worktreePath, envPath: '/workspace' };
  }
  liveProcessCount() {
    return this.live;
  }
  onDispose(cb: () => void) {
    this.hooks.add(cb);
    return () => this.hooks.delete(cb);
  }
  spawn(command: string) {
    this.spawnCalls.push(command);
    const run = async () => {
      try {
        return await this.worktreeIo.exec(command);
      } catch {
        return { stdout: '', stderr: 'spawn failed', exitCode: 1 };
      }
    };
    let settled: { code: number | null; signal: null } | null = null;
    const exitWaiters: Array<(e: { code: number | null; signal: null }) => void> = [];
    void run().then((r) => {
      settled = { code: r.exitCode, signal: null };
      for (const cb of exitWaiters) cb(settled);
    });
    return {
      pid: 1,
      name: command,
      exited: false,
      exitResult: null,
      onStdout: () => () => {},
      onStderr: () => () => {},
      onExit: (cb: (e: { code: number | null; signal: null }) => void) => {
        if (settled) queueMicrotask(() => cb(settled!));
        else exitWaiters.push(cb);
        return () => {};
      },
      kill: () => {},
    };
  }
  async dispose() {
    this.disposeCalls++;
    this.disposed = true;
    for (const h of this.hooks) h();
  }
}

interface Harness {
  manager: SessionEnvManager;
  created: FakeEnv[];
  setWorktree: (sessionId: string, path: string | null) => void;
}

function makeManager(
  opts: {
    idleTtlMs?: number;
    failOnMount?: boolean;
    resolveStartupCommands?: (sessionId: string) => string[];
    slowStartupMs?: number;
  } = {},
): Harness {
  const created: FakeEnv[] = [];
  const worktrees = new Map<string, string | null>([['s1', '/wt/s1']]);
  const manager = new SessionEnvManager({
    resolveWorktree: (id) => worktrees.get(id) ?? null,
    ...(opts.resolveStartupCommands ? { resolveStartupCommands: opts.resolveStartupCommands } : {}),
    createEnv: (o) => {
      const env = new FakeEnv('host', o.sessionId, o.worktreePath, async (cmd) => {
        if (opts.slowStartupMs && cmd.includes('sleep-hook')) {
          await new Promise((r) => setTimeout(r, opts.slowStartupMs));
        }
        return { stdout: '', stderr: '', exitCode: 0 };
      });
      if (opts.failOnMount) {
        env.mountWorktree = async () => {
          throw new Error('container failed to start');
        };
      }
      created.push(env);
      return env as unknown as SessionEnv;
    },
    ...(opts.idleTtlMs !== undefined ? { idleTtlMs: opts.idleTtlMs } : {}),
    logger: { log: () => {}, warn: () => {} },
  });
  return { manager, created, setWorktree: (id, p) => worktrees.set(id, p) };
}

describe('SessionEnvManager.ensure', () => {
  it('creates one env per session and mounts the worktree', async () => {
    const { manager, created } = makeManager();
    const env = await manager.ensure('s1');

    expect(created).toHaveLength(1);
    expect(created[0].worktreePath).toBe('/wt/s1');
    expect(created[0].mountCalls).toBe(1);
    expect(manager.get('s1')).toBe(env);
  });

  it('returns the same env to repeat callers', async () => {
    // The preview and the terminal must land in one boundary; two envs would
    // mean the shell cannot reach the dev server it is looking at.
    const { manager, created } = makeManager();
    const a = await manager.ensure('s1');
    const b = await manager.ensure('s1');

    expect(a).toBe(b);
    expect(created).toHaveLength(1);
  });

  it('collapses concurrent callers into a single environment', async () => {
    // Starting a container takes seconds. A preview and a terminal opened in
    // that window must not each start one.
    const { manager, created } = makeManager();
    const [a, b, c] = await Promise.all([
      manager.ensure('s1'),
      manager.ensure('s1'),
      manager.ensure('s1'),
    ]);

    expect(created).toHaveLength(1);
    expect(a).toBe(b);
    expect(b).toBe(c);
  });

  it('refuses a session whose workspace is not provisioned', async () => {
    const { manager } = makeManager();
    await expect(manager.ensure('never-provisioned')).rejects.toThrow(/no workspace yet/i);
  });

  it('allows a retry after a failed start', async () => {
    // A wedged entry would make every later attempt fail with the original
    // error, long after the transient cause is gone.
    const { manager } = makeManager({ failOnMount: true });
    await expect(manager.ensure('s1')).rejects.toThrow(/failed to start/);
    expect(manager.get('s1')).toBeNull();
    await expect(manager.ensure('s1')).rejects.toThrow(/failed to start/);
  });

  it('replaces an env that was disposed out from under it', async () => {
    const { manager, created } = makeManager();
    const first = await manager.ensure('s1');
    await first.dispose();

    const second = await manager.ensure('s1');
    expect(second).not.toBe(first);
    expect(created).toHaveLength(2);
  });
});

describe('SessionEnvManager teardown', () => {
  it('disposes the env and forgets the session', async () => {
    const { manager, created } = makeManager();
    await manager.ensure('s1');
    await manager.dispose('s1');

    expect(created[0].disposeCalls).toBe(1);
    expect(manager.get('s1')).toBeNull();
    expect(manager.listSessions()).toEqual([]);
  });

  it('is a no-op for an unknown session', async () => {
    const { manager } = makeManager();
    await expect(manager.dispose('nope')).resolves.toBeUndefined();
  });

  it('drops the entry when the env disposes itself', async () => {
    const { manager } = makeManager();
    const env = await manager.ensure('s1');
    await env.dispose();

    expect(manager.get('s1')).toBeNull();
    expect(manager.listSessions()).toEqual([]);
  });

  /**
   * Replaces `dispose` with one that hangs until released, standing in for a
   * `docker rm -f` still in flight.
   */
  function holdDispose(env: FakeEnv): { release: () => void } {
    let release = () => {};
    const removal = new Promise<void>((resolve) => {
      release = resolve;
    });
    env.dispose = async () => {
      env.disposeCalls++;
      await removal;
      env.disposed = true;
    };
    return { release };
  }

  /** Lets every pending microtask and I/O callback run. */
  const settle = () => new Promise((resolve) => setImmediate(resolve));

  it('waits for a teardown to finish before building a replacement', async () => {
    // A session's container name comes from its id, so the old container and
    // its replacement compete for one name. Building while the removal is
    // still running either fails on the name being in use or — if the removal
    // lands second — deletes the container the session just started using.
    const { manager, created } = makeManager();
    await manager.ensure('s1');
    const { release } = holdDispose(created[0]);

    const disposing = manager.dispose('s1');
    const rebuilding = manager.ensure('s1');
    await settle();
    expect(created).toHaveLength(1);

    release();
    await disposing;
    const replacement = await rebuilding;
    expect(created).toHaveLength(2);
    expect(replacement).toBe(created[1] as unknown as SessionEnv);
    expect(manager.get('s1')).toBe(created[1] as unknown as SessionEnv);
  });

  it('reports a concurrent dispose as done only once the env is gone', async () => {
    // The second caller finds no entry. Returning immediately would tell it the
    // container is gone while it is still being removed.
    const { manager, created } = makeManager();
    await manager.ensure('s1');
    const { release } = holdDispose(created[0]);

    const first = manager.dispose('s1');
    let secondSettled = false;
    const second = manager.dispose('s1').then(() => {
      secondSettled = true;
    });
    await settle();
    expect(secondSettled).toBe(false);

    release();
    await Promise.all([first, second]);
    expect(secondSettled).toBe(true);
    expect(created[0].disposeCalls).toBe(1);
  });

  it('retains ownership when dispose fails so ensure cannot replace a live env', async () => {
    const { manager, created } = makeManager();
    await manager.ensure('s1');
    created[0].dispose = async () => {
      throw new Error('stop failed');
    };

    await expect(manager.dispose('s1')).rejects.toThrow(/stop failed/);
    expect(manager.listSessions()).toEqual(['s1']);
    const next = await manager.ensure('s1');
    expect(created).toHaveLength(1);
    expect(next).toBe(created[0] as unknown as SessionEnv);
  });

  it('disposes every env on shutdown', async () => {
    const { manager, created, setWorktree } = makeManager();
    setWorktree('s2', '/wt/s2');
    await manager.ensure('s1');
    await manager.ensure('s2');

    await manager.disposeAll();
    expect(created.map((e) => e.disposeCalls)).toEqual([1, 1]);
    expect(manager.listSessions()).toEqual([]);
  });
});

describe('SessionEnvManager.reap', () => {
  const settle = () => new Promise((resolve) => setImmediate(resolve));

  it('disposes an idle env with nothing running', async () => {
    const { manager, created } = makeManager({ idleTtlMs: 1000 });
    await manager.ensure('s1');
    created[0].lastActivityAtMs = 0;

    await expect(manager.reap(5000)).resolves.toEqual({ scanned: 1, reaped: 1 });
    expect(created[0].disposeCalls).toBe(1);
  });

  it('spares an env that is still running something', async () => {
    // Idle by the clock is not idle in fact: a long build or a database the
    // preview depends on must not be reaped out from under the session.
    const { manager, created } = makeManager({ idleTtlMs: 1000 });
    await manager.ensure('s1');
    created[0].lastActivityAtMs = 0;
    created[0].live = 1;

    await expect(manager.reap(5000)).resolves.toEqual({ scanned: 1, reaped: 0 });
    expect(created[0].disposeCalls).toBe(0);
  });

  it('reaps a started env that is idle with no live workload', async () => {
    const { manager, created } = makeManager({ idleTtlMs: 1000 });
    await manager.ensure('s1');
    created[0].lastActivityAtMs = 0;
    created[0].live = 0;

    await expect(manager.reap(5000)).resolves.toEqual({ scanned: 1, reaped: 1 });
    expect(created[0].disposeCalls).toBe(1);
  });

  it('spares a recently active env', async () => {
    const { manager, created } = makeManager({ idleTtlMs: 1000 });
    await manager.ensure('s1');
    created[0].lastActivityAtMs = 4800;

    await expect(manager.reap(5000)).resolves.toEqual({ scanned: 1, reaped: 0 });
    expect(created[0].disposeCalls).toBe(0);
  });
});

describe('SessionEnvManager session startup hooks', () => {
  beforeEach(() => {
    __resetSessionStartupStatusForTests();
  });

  it('resolves ensure before a slow startup hook finishes', async () => {
    const { manager } = makeManager({
      resolveStartupCommands: () => ['sleep-hook-long'],
      slowStartupMs: 200,
    });
    const t0 = Date.now();
    await manager.ensure('s1');
    expect(Date.now() - t0).toBeLessThan(150);
    await vi.waitFor(
      () => {
        expect(getSessionStartupStatus('s1')?.status).toBe('ready');
      },
      { timeout: 2000 },
    );
  });

  it('waitForStartup holds until a slow startup hook finishes', async () => {
    const { manager } = makeManager({
      resolveStartupCommands: () => ['sleep-hook-long'],
      slowStartupMs: 200,
    });
    const t0 = Date.now();
    await manager.ensure('s1', { waitForStartup: true });
    expect(Date.now() - t0).toBeGreaterThanOrEqual(150);
    expect(getSessionStartupStatus('s1')?.status).toBe('ready');
  });

  it('a later waitForStartup caller waits on hooks started by a non-waiting ensure', async () => {
    const { manager } = makeManager({
      resolveStartupCommands: () => ['sleep-hook-long'],
      slowStartupMs: 200,
    });
    await manager.ensure('s1');
    expect(getSessionStartupStatus('s1')?.status).not.toBe('ready');
    await manager.ensure('s1', { waitForStartup: true });
    expect(getSessionStartupStatus('s1')?.status).toBe('ready');
  });

  it('runs all-session startup commands on the host adapter', async () => {
    const { manager, created } = makeManager({
      resolveStartupCommands: () => ['echo all'],
    });
    await manager.ensure('s1', { waitForStartup: true });
    expect(getSessionStartupStatus('s1')?.status).toBe('ready');
    expect(created[0]?.spawnCalls.some((c) => c.includes('echo all'))).toBe(true);
  });
});

describe('SessionEnvManager default env', () => {
  it('builds a host env even when the session row carries stale isolated settings', async () => {
    // A row persisted as session_mode 'isolated' / session_env_adapter
    // 'firecracker' must resume on the host: the manager only consults the
    // worktree, never adapter state.
    const row = {
      worktree_path: process.cwd(),
      session_mode: 'isolated',
      session_env_adapter: 'firecracker',
    };
    const manager = new SessionEnvManager({
      resolveWorktree: () => row.worktree_path,
      logger: { log: () => {}, warn: () => {} },
    });
    const env = await manager.ensure('stale-isolated');
    expect(env.kind).toBe('host');
    await manager.dispose('stale-isolated');
  });
});
