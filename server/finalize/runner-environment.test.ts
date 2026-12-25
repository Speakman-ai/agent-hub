import { describe, expect, it } from 'vitest';
import {
  ENVIRONMENT_GATEWAY_PORT,
  ENVIRONMENT_READY_MARKER,
  buildEnvironmentDiagnosticsCommand,
  buildEnvironmentOverrideYaml,
  buildEnvironmentPhases,
  environmentComposeEnv,
  environmentContainerName,
  parseDockerPortOutput,
  runEnvironmentBringup,
  type EnvironmentExec,
  type RunnerEnvironmentSpec,
} from './runner-environment.js';
import { newEnvironmentBoot } from './environment-boot.js';
import { buildStartJobContainerArgv } from './runner-exec-args.js';

const SPEC: RunnerEnvironmentSpec = {
  composeProject: 'pr-42',
  composeFile: 'docker-compose.preview.yml',
  service: 'app',
  port: 3000,
  health: '/healthz',
  steps: [{ name: 'migrate', run: 'docker compose exec -T app npm run db:migrate' }],
};

/** Fake exec: records commands; the health probe returns queued status codes. */
function fakeExec(opts: { fail?: string; health?: string[] } = {}) {
  const calls: Array<{ run: string; env: Record<string, string> }> = [];
  const health = [...(opts.health ?? ['200'])];
  const exec: EnvironmentExec = async (run, o) => {
    calls.push({ run, env: o.env });
    if (opts.fail && run.includes(opts.fail)) return { exitCode: 1, stdout: '' };
    if (run.startsWith('curl')) return { exitCode: 0, stdout: health.shift() ?? '000' };
    return { exitCode: 0, stdout: '' };
  };
  return { exec, calls };
}

describe('environment compose wiring', () => {
  it('publishes the exposed service on the gateway port via an override', () => {
    expect(buildEnvironmentOverrideYaml(SPEC)).toBe(
      `services:\n  "app":\n    ports:\n      - "${ENVIRONMENT_GATEWAY_PORT}:3000"\n`,
    );
    expect(environmentComposeEnv(SPEC)).toEqual({
      COMPOSE_PROJECT_NAME: 'pr-42',
      COMPOSE_FILE: 'docker-compose.preview.yml:/tmp/agent-hub-prenv.compose.yml',
    });
  });

  it('runs override, compose up, then seed steps in order', () => {
    expect(buildEnvironmentPhases(SPEC).map((p) => p.name)).toEqual([
      'compose override',
      'compose build',
      'compose up',
      'migrate',
    ]);
  });

  it('parses docker port output', () => {
    expect(parseDockerPortOutput('0.0.0.0:49153\n[::]:49153\n')).toBe(49153);
    expect(parseDockerPortOutput('127.0.0.1:32768')).toBe(32768);
    expect(parseDockerPortOutput('')).toBeNull();
  });

  it('names environment containers apart from Finalize runners', () => {
    expect(environmentContainerName('Env/1-g2')).toBe('prenv-env-1-g2');
  });

  it('the DinD container publishes the gateway port only when asked', () => {
    const base = {
      containerName: 'prenv-x',
      image: 'img',
      worktreePath: '/w',
      workspaceMount: '/w',
      composeProjectName: 'pr-1',
      env: {},
      resourceEnv: {},
    };
    expect(buildStartJobContainerArgv(base)).not.toContain('-p');
    const argv = buildStartJobContainerArgv({
      ...base,
      publish: [{ containerPort: ENVIRONMENT_GATEWAY_PORT, hostIp: '127.0.0.1' }],
    });
    expect(argv[argv.indexOf('-p') + 1]).toBe(`127.0.0.1::${ENVIRONMENT_GATEWAY_PORT}`);
  });
});

describe('runEnvironmentBringup', () => {
  it('brings the stack up, waits for health, then marks it ready', async () => {
    const { exec, calls } = fakeExec({ health: ['000', '502', '200'] });
    const logs: string[] = [];
    const res = await runEnvironmentBringup({
      spec: SPEC,
      env: { DATABASE_PASSWORD: 's3cret' },
      exec,
      log: (l) => logs.push(l),
      sleep: async () => {},
    });
    expect(res).toEqual({ ok: true });
    expect(calls[1].run).toBe('docker compose build');
    expect(calls[2].run).toBe('docker compose up -d --no-build --remove-orphans');
    // Secrets and compose targeting reach every command.
    expect(calls[3].env).toMatchObject({
      DATABASE_PASSWORD: 's3cret',
      COMPOSE_PROJECT_NAME: 'pr-42',
    });
    expect(calls.filter((c) => c.run.startsWith('curl'))).toHaveLength(3);
    expect(calls[calls.length - 1].run).toBe(`touch ${ENVIRONMENT_READY_MARKER}`);
    expect(logs).toContain('health: HTTP 502');
  });

  it('goes on with a normal boot when saved layers cannot be restored, and times each phase', async () => {
    let clock = 0;
    const took: Array<[string, number]> = [
      ['AH_LAYER_CACHE_URL', 200],
      ['docker compose build', 5_000],
      ['docker compose up', 700],
      ['db:migrate', 30],
      ['curl', 9],
    ];
    const urls: Array<string | undefined> = [];
    const exec: EnvironmentExec = async (run, o) => {
      urls.push(o.env.AH_LAYER_CACHE_URL);
      clock += took.find(([part]) => run.includes(part))?.[1] ?? 0;
      if (run.includes('AH_LAYER_CACHE_URL')) return { exitCode: null, stdout: '', timedOut: true };
      return { exitCode: 0, stdout: run.startsWith('curl') ? '200' : '' };
    };
    const boot = newEnvironmentBoot();
    const res = await runEnvironmentBringup({
      spec: { ...SPEC, layerCache: { restoreUrl: 'https://signed' } },
      env: {},
      exec,
      log: () => {},
      now: () => clock,
      boot,
    });
    expect(res).toEqual({ ok: true });
    expect(boot).toEqual({
      layerCache: 'miss',
      phases: { cache: 200, build: 5_000, start: 700, data: 30, health: 9 },
    });
    // Only the restore step is given the URL.
    expect(urls.filter(Boolean)).toEqual(['https://signed']);
  });

  it('keeps the timings of a boot that fails', async () => {
    const boot = newEnvironmentBoot();
    await runEnvironmentBringup({
      spec: SPEC,
      env: {},
      exec: fakeExec({ fail: 'compose up' }).exec,
      log: () => {},
      boot,
    });
    expect(Object.keys(boot.phases)).toEqual(['build', 'start']);
  });

  it('does not report ready when the ready marker cannot be written', async () => {
    const calls: string[] = [];
    const exec: EnvironmentExec = async (run) => {
      calls.push(run);
      if (run.startsWith('curl')) return { exitCode: 0, stdout: '200' };
      if (run.startsWith('touch')) return { exitCode: 1, stdout: '' };
      return { exitCode: 0, stdout: '' };
    };
    const logs: string[] = [];
    const res = await runEnvironmentBringup({
      spec: SPEC,
      env: {},
      exec,
      log: (l) => logs.push(l),
      sleep: async () => {},
    });
    expect(res).toEqual({
      ok: false,
      error: 'Could not record the environment as ready (exit 1).',
    });
    expect(calls.filter((c) => c.startsWith('touch'))).toHaveLength(3);
    expect(logs).not.toContain('==> environment is healthy');
  });

  it('a transient marker failure is retried', async () => {
    let touches = 0;
    const exec: EnvironmentExec = async (run) => {
      if (run.startsWith('curl')) return { exitCode: 0, stdout: '200' };
      if (run.startsWith('touch')) return { exitCode: ++touches === 1 ? null : 0, stdout: '' };
      return { exitCode: 0, stdout: '' };
    };
    const res = await runEnvironmentBringup({
      spec: SPEC,
      env: {},
      exec,
      log: () => {},
      sleep: async () => {},
    });
    expect(res).toEqual({ ok: true });
    expect(touches).toBe(2);
  });

  it('fails on the first failing phase without probing health', async () => {
    const { exec, calls } = fakeExec({ fail: 'db:migrate' });
    const res = await runEnvironmentBringup({ spec: SPEC, env: {}, exec, log: () => {} });
    expect(res).toEqual({ ok: false, error: '"migrate" failed (exit 1).' });
    expect(calls.some((c) => c.run.startsWith('curl'))).toBe(false);
  });

  it('names the deadline when a phase is killed for running too long', async () => {
    const exec: EnvironmentExec = async (run) =>
      run.startsWith('docker compose up')
        ? { exitCode: 1, stdout: '', timedOut: true }
        : { exitCode: 0, stdout: '200' };
    const res = await runEnvironmentBringup({ spec: SPEC, env: {}, exec, log: () => {} });
    expect(res).toEqual({ ok: false, error: '"compose up" timed out after 30 min.' });
  });

  it('a slow build gets its own deadline instead of sharing the up deadline', () => {
    const phases = buildEnvironmentPhases(SPEC);
    const build = phases.find((p) => p.name === 'compose build');
    const up = phases.find((p) => p.name === 'compose up');
    expect(build?.deadlineMs).toBe(30 * 60_000);
    expect(up?.deadlineMs).toBe(30 * 60_000);
    expect(up?.run).toContain('--no-build');
  });

  it('dumps container status and logs into the phase log when compose up fails', async () => {
    const calls: Array<{ run: string; phase: number; quiet?: boolean }> = [];
    const exec: EnvironmentExec = async (run, o) => {
      calls.push({ run, phase: o.phase, quiet: o.quiet });
      return run.startsWith('docker compose up')
        ? { exitCode: 1, stdout: '', timedOut: true }
        : { exitCode: 0, stdout: '' };
    };
    const res = await runEnvironmentBringup({ spec: SPEC, env: {}, exec, log: () => {} });
    expect(res).toEqual({ ok: false, error: '"compose up" timed out after 30 min.' });
    const upIndex = calls.findIndex((c) => c.run.startsWith('docker compose up'));
    const diag = calls[upIndex + 1];
    expect(diag.run).toBe(buildEnvironmentDiagnosticsCommand());
    expect(diag.run).toContain('docker compose ps -a');
    expect(diag.run).toContain('docker compose logs');
    expect(diag.phase).toBe(calls[upIndex].phase);
    expect(diag.quiet).toBeFalsy();
  });

  it('logs container output on a health timeout only when the spec asks for it', async () => {
    for (const captureContainerLogs of [undefined, true]) {
      const { exec, calls } = fakeExec({});
      let t = 0;
      const res = await runEnvironmentBringup({
        spec: { ...SPEC, captureContainerLogs },
        env: {},
        exec: async (run, o) =>
          run.startsWith('curl') ? { exitCode: 0, stdout: '000' } : exec(run, o),
        log: () => {},
        now: () => (t += 60 * 60_000),
        sleep: async () => {},
      });
      expect(res).toMatchObject({ ok: false });
      expect(calls.some((c) => c.run.includes('docker compose logs'))).toBe(
        captureContainerLogs === true,
      );
    }
  });

  it('does not run diagnostics when writing the override fails', async () => {
    const { exec, calls } = fakeExec({ fail: 'cat >' });
    await runEnvironmentBringup({ spec: SPEC, env: {}, exec, log: () => {} });
    expect(calls.some((c) => c.run === buildEnvironmentDiagnosticsCommand())).toBe(false);
  });

  it('keeps the exit-code error when a timed-out command still exited 0', async () => {
    const exec: EnvironmentExec = async (run) =>
      run.startsWith('curl')
        ? { exitCode: 0, stdout: '200' }
        : { exitCode: 0, stdout: '', timedOut: run.startsWith('docker compose up') };
    const res = await runEnvironmentBringup({
      spec: SPEC,
      env: {},
      exec,
      log: () => {},
      sleep: async () => {},
    });
    expect(res).toEqual({ ok: true });
  });

  it('fails when the service never becomes healthy in time', async () => {
    let t = 0;
    const { exec } = fakeExec({ health: [] });
    const res = await runEnvironmentBringup({
      spec: { ...SPEC, healthTimeoutMs: 10_000 },
      env: {},
      exec,
      log: () => {},
      now: () => t,
      sleep: async (ms) => {
        t += ms;
      },
    });
    expect(res.ok).toBe(false);
    expect(!res.ok && res.error).toMatch(/did not become healthy within 10s/);
  });

  it('stops when aborted', async () => {
    const ac = new AbortController();
    ac.abort();
    const { exec, calls } = fakeExec();
    const res = await runEnvironmentBringup({
      spec: SPEC,
      env: {},
      exec,
      log: () => {},
      signal: ac.signal,
    });
    expect(res.ok).toBe(false);
    expect(calls).toHaveLength(0);
  });
});
