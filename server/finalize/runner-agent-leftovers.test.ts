import { spawn, spawnSync } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DockerRunFn } from '../preview/docker-run.js';
import { runAgentClaimLoop, type AgentTransport } from './runner-agent.js';
import {
  createAgentLeftovers,
  createWorkspaceLock,
  type AgentLeftoverDeps,
  type AgentLeftovers,
  type WorkspaceLock,
  type WorkspaceLockResult,
} from './runner-agent-leftovers.js';

let ws: string;
beforeEach(() => {
  ws = mkdtempSync(path.join(tmpdir(), 'ah-agent-ws-'));
});
afterEach(() => rmSync(ws, { recursive: true, force: true }));

const freeLock = (state: WorkspaceLockResult = 'held'): WorkspaceLock => ({
  held: () => state === 'held',
  acquire: async () => state,
  release: () => {},
});

function harness(over: Partial<AgentLeftoverDeps> = {}) {
  const containers = new Map<string, { workspace: string; job: string }>();
  const volumes = new Map(containers);
  const state = { clock: 0, dockerDown: false, stuck: false, reports: [] as string[][] };
  const run: DockerRunFn = async (argv) => {
    if (state.dockerDown) return { ok: false, stdout: '', stderr: 'daemon is down' };
    const rows = [...(argv[1] === 'volume' ? volumes : containers)].map(([name, r]) =>
      JSON.stringify({ name, key: name, agentWorkspace: r.workspace, jobId: r.job }),
    );
    return { ok: true, stdout: rows.join('\n'), stderr: '' };
  };
  const leftovers = createAgentLeftovers({
    workspaceDir: ws,
    lock: freeLock(),
    run,
    docker: {
      async stopContainer(name) {
        if (state.stuck) return;
        containers.delete(name);
        volumes.delete(`${name}-graph`);
      },
      isRunning: async (name) => (containers.has(name) ? true : null),
      volumeExists: async (name) => volumes.has(name),
    },
    clearWorkspace: async (dir) => rmSync(dir, { recursive: true, force: true }),
    reportCleaned: async (ids) => void state.reports.push(ids),
    now: () => state.clock,
    ...over,
  });
  /** What an agent killed while it held a stack leaves behind. */
  const crashed = async (job = 'job-1') => {
    containers.set('prenv-x', { workspace: ws, job });
    volumes.set('prenv-x-graph', { workspace: ws, job });
    await leftovers.claimCheckout(job);
    mkdirSync(path.join(ws, 'repo'));
    writeFileSync(path.join(ws, 'repo', 'f'), '');
  };
  return { leftovers, containers, volumes, state, crashed };
}

const quiet = () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
};
afterEach(() => vi.restoreAllMocks());

const READY = { ready: true };

describe('prepare', () => {
  it('removes the stack, volume and checkout of a dead agent and tells the Hub', async () => {
    const h = harness();
    await h.crashed();
    await h.leftovers.prepare();
    expect([h.containers.size, h.volumes.size]).toEqual([0, 0]);
    expect(existsSync(path.join(ws, 'repo'))).toBe(false);
    expect(h.state.reports).toEqual([['job-1']]);
    await h.leftovers.prepare();
    expect(h.state.reports).toHaveLength(1);
  });

  it('touches nothing of another workspace, or without labels', async () => {
    const h = harness();
    h.containers.set('prenv-other', { workspace: '/finalize-ws-2', job: 'j' });
    h.containers.set('prenv-unlabelled', { workspace: '', job: '' });
    h.containers.set('finalize-ci', { workspace: ws, job: 'j' });
    // A checkout no environment job claimed is a CI job's business.
    mkdirSync(path.join(ws, 'repo'));
    await h.leftovers.prepare();
    expect(h.containers.size).toBe(3);
    expect(existsSync(path.join(ws, 'repo'))).toBe(true);
  });

  it('does nothing, and labels nothing, while another agent may use the workspace', async () => {
    quiet();
    const h = harness({ lock: freeLock('busy') });
    await h.crashed();
    expect(await h.leftovers.prepare()).toEqual({
      ready: false,
      reason: expect.stringContaining('another agent'),
    });
    expect(h.containers.size).toBe(1);
    expect(h.leftovers.labels('job-2')).toEqual({});
  });

  it('keeps the checkout of a stack it could not remove, and retries', async () => {
    quiet();
    const h = harness();
    await h.crashed();
    h.state.stuck = true;
    expect(await h.leftovers.prepare()).toEqual({
      ready: false,
      reason: expect.stringContaining('prenv-x: the container still exists'),
    });
    expect(existsSync(path.join(ws, 'repo'))).toBe(true);
    h.state.dockerDown = true;
    expect(await h.leftovers.prepare()).toMatchObject({ ready: false });
    h.state.dockerDown = h.state.stuck = false;
    expect(await h.leftovers.prepare()).toEqual(READY);
    expect(h.containers.size).toBe(0);
    expect(existsSync(path.join(ws, 'repo'))).toBe(false);
  });

  it('repeats a report the Hub did not take', async () => {
    quiet();
    const reportCleaned = vi.fn().mockRejectedValueOnce(new Error('503')).mockResolvedValue(null);
    const h = harness({ reportCleaned });
    await h.leftovers.owesReport('job-9');
    // The Hub being away says nothing about this workspace.
    expect(await h.leftovers.prepare()).toEqual(READY);
    await h.leftovers.prepare();
    await h.leftovers.prepare();
    expect(reportCleaned.mock.calls).toEqual([[['job-9']], [['job-9']]]);
  });
});

describe('an agent that died with only a checkout', () => {
  /** Killed after it claimed the checkout, before `docker run`. */
  const deadAgent = async () => {
    const h = harness();
    await h.leftovers.claimCheckout('job-1');
    mkdirSync(path.join(ws, 'repo'));
  };

  it('has its job reported once the checkout is wiped', async () => {
    await deadAgent();
    const wipe = vi.fn().mockRejectedValueOnce(new Error('EBUSY')).mockResolvedValue(undefined);
    const next = harness({ clearWorkspace: wipe });
    expect(await next.leftovers.prepare()).toMatchObject({ ready: false });
    expect(next.state.reports).toEqual([]);
    expect(await next.leftovers.prepare()).toEqual(READY);
    expect(next.state.reports).toEqual([['job-1']]);
    expect(readdirSync(ws)).toEqual(['repo']);
  });

  it('is still reported by a later agent when the Hub did not take it, even after new work', async () => {
    quiet();
    await deadAgent();
    const second = harness({ reportCleaned: vi.fn().mockRejectedValue(new Error('503')) });
    expect(await second.leftovers.prepare()).toEqual(READY);
    expect(existsSync(path.join(ws, 'repo'))).toBe(false);
    // The second agent takes a job of its own and dies too.
    await second.leftovers.claimCheckout('job-2');

    const third = harness();
    await third.leftovers.prepare();
    expect(third.state.reports).toEqual([['job-1', 'job-2']]);
    expect(readdirSync(ws)).toEqual([]);
    const fourth = harness();
    await fourth.leftovers.prepare();
    expect(fourth.state.reports).toEqual([]);
  });

  it('is not held up by an unreadable list of owed reports', async () => {
    quiet();
    await deadAgent();
    writeFileSync(path.join(ws, '.environment-unreported.json'), '{');
    const next = harness();
    expect(await next.leftovers.prepare()).toEqual(READY);
    expect(next.state.reports).toEqual([['job-1']]);
  });
});

describe.skipIf(spawnSync('flock', ['--version']).error)('workspace lock', () => {
  it('has one holder, and is free again once that one is gone', async () => {
    const first = createWorkspaceLock(ws);
    const second = createWorkspaceLock(ws);
    expect(await first.acquire()).toBe('held');
    expect(await second.acquire()).toBe('busy');
    expect(await first.acquire()).toBe('held');
    first.release();
    await vi.waitFor(() => expect(first.held()).toBe(false));
    expect(await second.acquire()).toBe('held');
    second.release();
  });
});

it('without flock there is no lock, and work goes on without cleanup', async () => {
  quiet();
  const missing = createWorkspaceLock(ws, ((_cmd: string, args: string[], opts: object) =>
    spawn('/nonexistent/flock', args, opts)) as never);
  expect(await missing.acquire()).toBe('unsupported');
  const h = harness({ lock: missing });
  h.containers.set('prenv-x', { workspace: ws, job: 'j' });
  expect(await h.leftovers.prepare()).toEqual(READY);
  expect(h.containers.size).toBe(1);
});

describe('through the claim loop', () => {
  /** Runs the loop until it claimed, or for `rounds` refusals. */
  async function loop(leftovers: AgentLeftovers, rounds = 3) {
    const stop = new AbortController();
    let refusals = 0;
    const claim = vi.fn(async () => {
      stop.abort();
      return null;
    });
    await runAgentClaimLoop({
      transport: { claim } as unknown as AgentTransport,
      runJob: async () => {},
      isDraining: async () => false,
      shutdown: stop.signal,
      beforeClaim: () => leftovers.prepare(),
      pauseUntilReady: async () => {
        if (++refusals === rounds) stop.abort();
      },
    });
    return claim.mock.calls.length;
  }

  it.skipIf(spawnSync('flock', ['--version']).error)(
    'an agent beside another one claims nothing and leaves its checkout alone',
    async () => {
      quiet();
      const other = createWorkspaceLock(ws);
      const lock = createWorkspaceLock(ws);
      expect(await other.acquire()).toBe('held');
      const h = harness({ lock });
      await h.crashed();
      expect(await loop(h.leftovers)).toBe(0);
      expect(existsSync(path.join(ws, 'repo', 'f'))).toBe(true);
      expect(h.containers.size).toBe(1);
      // Said once, not on every round.
      expect(console.error).toHaveBeenCalledTimes(1);

      other.release();
      await vi.waitFor(() => expect(other.held()).toBe(false));
      expect(await loop(h.leftovers)).toBe(1);
      lock.release();
    },
  );

  it('claims nothing while an old stack cannot be removed', async () => {
    quiet();
    const h = harness();
    await h.crashed();
    h.state.stuck = true;
    expect(await loop(h.leftovers)).toBe(0);
    expect(existsSync(path.join(ws, 'repo', 'f'))).toBe(true);
    h.state.stuck = false;
    expect(await loop(h.leftovers)).toBe(1);
    expect(existsSync(path.join(ws, 'repo'))).toBe(false);
  });
});
