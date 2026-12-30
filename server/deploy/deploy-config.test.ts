/**
 * Deploy-config parser validation tests (no IO).
 */
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, it, expect } from 'vitest';
import { autonomy } from '../test/autonomy.js';
import {
  parseDeployConfig,
  requireHealthAllowed,
  resolveDeployEnvironment,
  DeployConfigError,
  DEPLOY_DEFAULT_RUNS_ON,
  DEPLOY_TIMEOUT_DEFAULT_MINUTES,
} from './deploy-config.js';

const VALID = `
version: 1
environments:
  dev:
    steps:
      - name: build
        run: ./build.sh
      - run: ./deploy-dev.sh
  production:
    approval: true
    runs-on: ubuntu-24.04
    timeout_minutes: 30
    steps:
      - run: ./deploy-prod.sh
`;

describe('parseDeployConfig — happy path', () => {
  it('parses environments, defaults, and step names', () => {
    const cfg = parseDeployConfig(VALID);
    expect(cfg.version).toBe(1);
    expect([...cfg.environments.keys()]).toEqual(['dev', 'production']);

    const dev = cfg.environments.get('dev')!;
    expect(dev.approval).toBe(false);
    expect(dev.runsOn).toBe(DEPLOY_DEFAULT_RUNS_ON);
    expect(dev.timeoutMinutes).toBe(DEPLOY_TIMEOUT_DEFAULT_MINUTES);
    expect(dev.origin).toBeNull();
    expect(dev.readiness).toBeNull();
    expect(dev.steps).toEqual([
      { name: 'build', run: './build.sh' },
      { name: 'step 2', run: './deploy-dev.sh' }, // name defaults to "step <index>"
    ]);

    const prod = cfg.environments.get('production')!;
    expect(prod.approval).toBe(true);
    expect(prod.runsOn).toBe('ubuntu-24.04');
    expect(prod.timeoutMinutes).toBe(30);
  });

  it('preserves environment insertion order', () => {
    const cfg = parseDeployConfig(`
version: 1
environments:
  staging: { steps: [{ run: a }] }
  alpha: { steps: [{ run: b }] }
  prod: { steps: [{ run: c }] }
`);
    expect([...cfg.environments.keys()]).toEqual(['staging', 'alpha', 'prod']);
  });

  it('parses optional origin and a readiness path on the same origin', () => {
    const cfg = parseDeployConfig(`
version: 1
environments:
  local-preview:
    origin: http://127.0.0.1:4310
    readiness: /health
    steps:
      - run: ./deploy-local.sh
`);
    const env = cfg.environments.get('local-preview')!;
    expect(env.origin).toBe('http://127.0.0.1:4310');
    expect(env.readiness).toBe('http://127.0.0.1:4310/health');
  });
});

describe('parseDeployConfig — rejections', () => {
  const cases: Array<{ name: string; yaml: string; reason: string }> = [
    { name: 'non-mapping root', yaml: '- a\n- b', reason: 'invalid_root' },
    { name: 'wrong version', yaml: 'version: 2\nenvironments: {}', reason: 'invalid_version' },
    {
      name: 'missing version',
      yaml: 'environments:\n  dev: { steps: [{ run: x }] }',
      reason: 'invalid_version',
    },
    {
      name: 'empty environments',
      yaml: 'version: 1\nenvironments: {}',
      reason: 'missing_environments',
    },
    {
      name: 'unknown top-level key',
      yaml: 'version: 1\nbogus: true\nenvironments:\n  dev: { steps: [{ run: x }] }',
      reason: 'unknown_key',
    },
    {
      name: 'unknown environment key',
      yaml: 'version: 1\nenvironments:\n  dev:\n    nope: 1\n    steps: [{ run: x }]',
      reason: 'unknown_key',
    },
    {
      name: 'unknown step key',
      yaml: 'version: 1\nenvironments:\n  dev:\n    steps:\n      - run: x\n        shell: zsh',
      reason: 'unknown_key',
    },
    {
      name: 'missing steps',
      yaml: 'version: 1\nenvironments:\n  dev: { approval: false }',
      reason: 'missing_steps',
    },
    {
      name: 'empty steps list',
      yaml: 'version: 1\nenvironments:\n  dev: { steps: [] }',
      reason: 'missing_steps',
    },
    {
      name: 'step missing run',
      yaml: 'version: 1\nenvironments:\n  dev:\n    steps:\n      - name: x',
      reason: 'missing_run',
    },
    {
      name: 'non-boolean approval',
      yaml: 'version: 1\nenvironments:\n  dev:\n    approval: yes-please\n    steps: [{ run: x }]',
      reason: 'invalid_approval',
    },
    {
      name: 'timeout below floor',
      yaml: 'version: 1\nenvironments:\n  dev:\n    timeout_minutes: 0\n    steps: [{ run: x }]',
      reason: 'invalid_timeout',
    },
    {
      name: 'timeout above ceiling',
      yaml: 'version: 1\nenvironments:\n  dev:\n    timeout_minutes: 9999\n    steps: [{ run: x }]',
      reason: 'invalid_timeout',
    },
    {
      name: 'origin with a path',
      yaml: 'version: 1\nenvironments:\n  dev:\n    origin: http://127.0.0.1:4310/app\n    steps: [{ run: x }]',
      reason: 'invalid_origin',
    },
    {
      name: 'readiness path without origin',
      yaml: 'version: 1\nenvironments:\n  dev:\n    readiness: /health\n    steps: [{ run: x }]',
      reason: 'invalid_readiness',
    },
    {
      name: 'readiness on a different origin',
      yaml: 'version: 1\nenvironments:\n  dev:\n    origin: http://127.0.0.1:4310\n    readiness: http://127.0.0.1:9999/health\n    steps: [{ run: x }]',
      reason: 'invalid_readiness',
    },
    { name: 'malformed yaml', yaml: 'version: 1\n  bad: : :', reason: 'invalid_yaml' },
  ];

  for (const c of cases) {
    it(`rejects ${c.name} with reason=${c.reason}`, () => {
      try {
        parseDeployConfig(c.yaml);
        throw new Error('expected parseDeployConfig to throw');
      } catch (err) {
        expect(err).toBeInstanceOf(DeployConfigError);
        expect((err as DeployConfigError).reason).toBe(c.reason);
      }
    });
  }
});

describe('github_workflow steps', () => {
  it('compiles a github_workflow step into a run script and keeps the spec', () => {
    const cfg = parseDeployConfig(`
version: 1
environments:
  production:
    steps:
      - name: Release
        github_workflow:
          workflow: release.yml
          ref: main
          inputs:
            bump: patch
          poll_interval_seconds: 15
`);
    const step = resolveDeployEnvironment(cfg, 'production').steps[0];
    expect(step.name).toBe('Release');
    expect(step.githubWorkflow).toEqual({
      workflow: 'release.yml',
      ref: 'main',
      inputs: { bump: 'patch' },
      pollIntervalSeconds: 15,
    });
    // The executable `run` is the compiled dispatch+poll script.
    expect(step.run).toContain('gh workflow run');
    expect(step.run).toContain('gh run watch');
  });

  it('rejects a step that sets both run and github_workflow', () => {
    try {
      parseDeployConfig(`
version: 1
environments:
  production:
    steps:
      - run: ./x.sh
        github_workflow:
          workflow: release.yml
`);
      throw new Error('expected throw');
    } catch (err) {
      expect(err).toBeInstanceOf(DeployConfigError);
      expect((err as DeployConfigError).reason).toBe('conflicting_step');
    }
  });

  it('rejects a github_workflow step missing a workflow', () => {
    try {
      parseDeployConfig(`
version: 1
environments:
  production:
    steps:
      - github_workflow:
          ref: main
`);
      throw new Error('expected throw');
    } catch (err) {
      expect(err).toBeInstanceOf(DeployConfigError);
      expect((err as DeployConfigError).reason).toBe('missing_workflow');
    }
  });

  it('rejects a github_workflow step missing a ref (workflow_dispatch needs a branch/tag)', () => {
    try {
      parseDeployConfig(`
version: 1
environments:
  production:
    steps:
      - github_workflow:
          workflow: release.yml
`);
      throw new Error('expected throw');
    } catch (err) {
      expect(err).toBeInstanceOf(DeployConfigError);
      expect((err as DeployConfigError).reason).toBe('missing_workflow_ref');
    }
  });
});

describe("this repo's .agent-hub/deploy.yaml", () => {
  // Regression: the github_workflow dispatch-and-watch step type shipped, but our
  // own production deploy step kept using a fire-and-forget `run: gh workflow run`
  // — so deploys reported success the instant the dispatch queued and never
  // listened for the release workflow's conclusion. Pin the production step to the
  // watch-to-completion shape so it can't silently regress to fire-and-forget.
  const deployYamlPath = fileURLToPath(new URL('../../.agent-hub/deploy.yaml', import.meta.url));
  const raw = readFileSync(deployYamlPath, 'utf8');

  it('parses without error', () => {
    expect(() => parseDeployConfig(raw)).not.toThrow();
  });

  it('dispatches release-all.yml AND watches it to completion (not fire-and-forget)', () => {
    const cfg = parseDeployConfig(raw);
    const prod = resolveDeployEnvironment(cfg, 'production');
    expect(prod.approval).toBe(false);
    const step = prod.steps.find((s) => s.githubWorkflow);
    expect(step, 'production must use a github_workflow step, not a bare `run:`').toBeTruthy();
    expect(step!.githubWorkflow).toEqual({
      workflow: 'release-all.yml',
      ref: 'main',
      inputs: { bump: 'patch' },
    });
    // The compiled run must actually poll the run to completion.
    expect(step!.run).toContain('gh run watch');
    expect(step!.run).toContain('--exit-status');
  });

  it('builds and submits the iOS binary through EAS without GitHub', () => {
    const cfg = parseDeployConfig(raw);
    const mobile = resolveDeployEnvironment(cfg, 'mobile-production');

    expect(mobile.approval).toBe(false);
    expect(mobile.runsOn).toBe('ubuntu-24.04');
    expect(mobile.timeoutMinutes).toBe(240);
    expect(mobile.steps).toHaveLength(1);
    expect(mobile.steps[0]).toMatchObject({ name: 'build-and-submit-ios' });
    expect(mobile.steps[0].githubWorkflow).toBeUndefined();
    // npm lifecycle scripts must never inherit the deploy credential. The shell
    // retains it as an unexported variable and only passes it to the EAS binary.
    expect(mobile.steps[0].run).toContain('expo_token="${EXPO_TOKEN:-}"');
    expect(mobile.steps[0].run).toContain('unset EXPO_TOKEN');
    expect(mobile.steps[0].run).toContain('test -n "$expo_token"');
    expect(mobile.steps[0].run).toContain('npm ci --include=dev');
    expect(mobile.steps[0].run).toContain(
      "env -u EXPO_TOKEN npx --yes --package=eas-cli@18.4.0 -- sh -c 'command -v eas'",
    );
    expect(mobile.steps[0].run).toContain('EXPO_TOKEN="$expo_token" "$eas_bin" build');
    const tokenUnsetAt = mobile.steps[0].run.indexOf('unset EXPO_TOKEN');
    const dependencyInstallAt = mobile.steps[0].run.indexOf('npm ci --include=dev');
    // The first hand-off of the token (to the build-history script, which only
    // calls eas) must come after npm ci.
    const easRunAt = mobile.steps[0].run.indexOf('EXPO_TOKEN="$expo_token"');
    expect(tokenUnsetAt).toBeLessThan(dependencyInstallAt);
    expect(dependencyInstallAt).toBeLessThan(easRunAt);
    expect(mobile.steps[0].run.slice(tokenUnsetAt, easRunAt)).not.toMatch(/\bEXPO_TOKEN=/);
    expect(mobile.steps[0].run).toContain('--platform ios');
    // Android submission needs a Google Service Account key that EAS cannot
    // create non-interactively, so the deploy must not build Android.
    expect(mobile.steps[0].run).not.toMatch(/--platform (?:all|android)\b/);
    expect(mobile.steps[0].run).toContain('--profile production');
    expect(mobile.steps[0].run).toContain('--auto-submit');
    expect(mobile.steps[0].run).toContain('--non-interactive');
    expect(mobile.steps[0].run).not.toMatch(/\b(?:gh|github)\b/i);
  });

  it('bumps the user-facing app version before every EAS build', () => {
    // EAS autoIncrement only bumps the build number, so without this every
    // TestFlight build ships as the same app.json version.
    const run = resolveDeployEnvironment(parseDeployConfig(raw), 'mobile-production').steps[0]
      .run as string;
    // The full paginated history is read (see mobile/scripts/eas-ios-build-history.test.mjs).
    const historyAt = run.indexOf(
      'EXPO_TOKEN="$expo_token" bash scripts/eas-ios-build-history.sh "$eas_bin" "$builds_dir"',
    );
    const bumpAt = run.indexOf('node scripts/next-app-version.mjs "$builds_dir"/page-*.json');
    const buildAt = run.indexOf('"$eas_bin" build --platform ios');
    expect(historyAt).toBeGreaterThan(-1);
    expect(bumpAt).toBeGreaterThan(historyAt);
    expect(buildAt).toBeGreaterThan(bumpAt);
    expect(run).not.toContain('build:list');
    for (const script of ['next-app-version.mjs', 'eas-ios-build-history.sh']) {
      expect(
        existsSync(fileURLToPath(new URL(`../../mobile/scripts/${script}`, import.meta.url))),
      ).toBe(true);
    }
  });

  it('pins the App Store Connect app id so non-interactive submit can run', () => {
    // `eas submit --non-interactive` cannot look up the App Store Connect app
    // and fails with "Set ascAppId in the submit profile" without this.
    const eas = JSON.parse(
      readFileSync(fileURLToPath(new URL('../../mobile/eas.json', import.meta.url)), 'utf8'),
    ) as { submit?: { production?: { ios?: { ascAppId?: unknown } } } };
    expect(eas.submit?.production?.ios?.ascAppId).toMatch(/^\d+$/);
  });
});

describe('resolveDeployEnvironment', () => {
  it('returns the named environment', () => {
    const cfg = parseDeployConfig(VALID);
    expect(resolveDeployEnvironment(cfg, 'dev').name).toBe('dev');
  });

  it('throws unknown_environment for an undeclared env', () => {
    const cfg = parseDeployConfig(VALID);
    try {
      resolveDeployEnvironment(cfg, 'qa');
      throw new Error('expected throw');
    } catch (err) {
      expect(err).toBeInstanceOf(DeployConfigError);
      expect((err as DeployConfigError).reason).toBe('unknown_environment');
    }
  });
});

describe('an environment hosted by Agent Hub', () => {
  const yaml = (body: string) => `version: 1\nenvironments:\n  production:\n${body}`;
  const HOSTED = yaml('    hosting: hub\n');

  it('has no steps', () => {
    const env = parseDeployConfig(HOSTED).environments.get('production')!;
    expect(env).toMatchObject({ hosting: 'hub', steps: [], approval: false });
  });

  it('refuses what only a deploy by steps has, and other hosts', () => {
    for (const extra of ['steps: [{ run: x }]', 'runs-on: host', 'timeout_minutes: 5']) {
      expect(() => parseDeployConfig(yaml(`    hosting: hub\n    ${extra}\n`))).toThrow(
        /cannot be used with "hosting: hub"/,
      );
    }
    expect(() => parseDeployConfig(yaml('    hosting: vercel\n'))).toThrow(/must be "hub"/);
  });

  it('is only for projects created with the self-running option', () => {
    const config = parseDeployConfig(HOSTED);
    expect(requireHealthAllowed({ autonomy: autonomy({ enabled: false }) }, config)).toBe(config);
    expect(() => requireHealthAllowed({}, config)).toThrow(/"hosting" is only available/);
  });
});
