/** Building a production app on a CI runner. The container is a fake that answers commands. */
import { describe, expect, it, vi } from 'vitest';
import type { ProductionJobResult } from './production-job-wire.js';
import type { EnvironmentDocker } from './runner-agent-environment.js';
import { buildSaveCommand, runAgentProductionBuild } from './runner-agent-production-build.js';
import type { RunnerJobWireSpec } from './runner-backend-remote.js';

const compose = {
  services: {
    web: { build: { context: '.' }, environment: { TOKEN: 'top-secret-value' } },
    db: { image: 'postgres:16' },
  },
};
const INSTANCE = 'abc-1';

function build(over: { config?: unknown; fail?: RegExp; dies?: boolean; gone?: boolean } = {}) {
  const commands: Array<{ run: string; env: Record<string, string> }> = [];
  const logged: string[] = [];
  const results: ProductionJobResult[] = [];
  let running: boolean | null = true;
  const docker = {
    startContainer: vi.fn().mockResolvedValue(undefined),
    stopContainer: vi.fn().mockResolvedValue(undefined),
    isRunning: vi.fn(async () => running),
    execStep: vi.fn(async (_name, run: string, env, onLog, signal?: AbortSignal) => {
      commands.push({ run, env });
      if (over.gone) {
        await new Promise<void>((r) => signal!.addEventListener('abort', () => r()));
        return 137;
      }
      if (over.fail?.test(run)) {
        if (over.dies) running = null;
        onLog('stderr', 'boom\n');
        return 1;
      }
      if (run.includes('config --format json')) {
        onLog('stdout', JSON.stringify(over.config ?? compose));
      }
      if (run.includes('image inspect')) {
        onLog('stdout', JSON.stringify(run.includes(':1') ? { Volumes: { '/data': {} } } : {}));
      }
      return 0;
    }),
  } as unknown as EnvironmentDocker;
  const run = runAgentProductionBuild({
    jobId: 'j',
    spec: {
      runId: 'production-abc-1',
      env: { TOKEN: 'top-secret-value' },
    } as unknown as RunnerJobWireSpec,
    build: {
      instanceId: INSTANCE,
      composeFile: 'compose.yml',
      uploadUrl: 'https://bucket.example/up',
      target: { size: 'small', service: 'web', port: 80, health: '/', healthTimeoutMs: 1000 },
    },
    workspaceDir: '/ws',
    docker,
    transport: {
      postLogs: async (_id, frames) => void logged.push(...frames.map((f) => f.data)),
      heartbeat: async () => ({ gone: over.gone === true }),
      postProductionResult: async (_id, r) => void results.push(r),
    },
    materialize: async () => {},
    clearJobWorktreeDest: async () => {},
    ensureJobWorktreeOwnership: async () => {},
    heartbeatMs: 5,
    delivery: { attempts: 1 },
  });
  return { run, commands, logged, results, docker };
}

describe('runAgentProductionBuild', () => {
  it('builds, stores one archive and answers with the plan', async () => {
    const b = build();
    await b.run;
    expect(b.results).toHaveLength(1);
    const [result] = b.results;
    if (result?.status !== 'built') throw new Error(JSON.stringify(result));
    expect(result.plan.services.map((s) => [s.name, s.image, s.memoryPaths])).toEqual([
      ['web', 'agent-hub-app/abc-1:0', []],
      ['db', 'agent-hub-app/abc-1:1', ['/data']],
    ]);
    expect(result.plan.ephemeral).toEqual(['db']);
    const save = b.commands.at(-1)!;
    expect(save.run).toBe(buildSaveCommand(['agent-hub-app/abc-1:0', 'agent-hub-app/abc-1:1']));
    expect(save.env).toMatchObject({
      AH_ARCHIVE_URL: 'https://bucket.example/up',
      COMPOSE_FILE: 'compose.yml',
    });
    // Only the service with a build is built; the other image is pulled.
    expect(b.commands.find((c) => c.run.includes('compose build'))!.run).toMatch(/build 'web'$/);
    expect(b.commands.some((c) => c.run.includes("docker pull -q 'postgres:16'"))).toBe(true);
    expect(b.docker.stopContainer).toHaveBeenCalled();
  });

  it('keeps the resolved compose file, with its secrets, out of the log', async () => {
    const b = build();
    await b.run;
    expect(b.logged.join('')).toContain('==> compose build');
    expect(b.logged.join('')).not.toContain('top-secret-value');
  });

  it('refuses what breaks isolation before it builds anything', async () => {
    const b = build({ config: { services: { web: { build: {}, privileged: true } } } });
    await b.run;
    expect(b.results).toEqual([
      {
        status: 'failed',
        appFault: true,
        detail: expect.stringMatching(/Service "web".*privileged is not allowed/),
      },
    ]);
    expect(b.commands).toHaveLength(1);
  });

  it('tells a broken build from a lost container', async () => {
    const broken = build({ fail: /compose build/ });
    await broken.run;
    expect(broken.results).toEqual([
      { status: 'failed', appFault: true, detail: '"compose build" failed (exit 1).' },
    ]);
    const lost = build({ fail: /compose build/, dies: true });
    await lost.run;
    expect(lost.results).toMatchObject([{ status: 'failed', appFault: false }]);
  });

  it('stops when the Hub no longer wants it, and says nothing', async () => {
    const b = build({ gone: true });
    await b.run;
    expect(b.results).toEqual([]);
    expect(b.docker.stopContainer).toHaveBeenCalled();
  });
});
