import { describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { parse as parseYaml } from 'yaml';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, '..');

function readWorkflow(name: string): string {
  return fs.readFileSync(path.join(repoRoot, '.github', 'workflows', name), 'utf8');
}

function isExecutable(relPath: string): boolean {
  return Boolean(fs.statSync(path.join(repoRoot, relPath)).mode & 0o100);
}

/**
 * Comment-free view of a workflow. These files carry long explanatory headers
 * that name the very scripts and switches under test, so asserting on the raw
 * text either matches prose or orders steps by where they are documented rather
 * than where they run.
 */
function withoutComments(workflow: string): string {
  return workflow
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('#'))
    .join('\n');
}

describe('release workflows', () => {
  it('retries prod terraform init with a longer registry timeout', () => {
    const release = parseYaml(readWorkflow('release-all.yml'));
    const init = release.jobs['terraform-apply'].steps.find(
      (step: { name?: string }) => step.name === 'Terraform init',
    );

    expect(Number(init.env.TF_REGISTRY_CLIENT_TIMEOUT)).toBeGreaterThan(10);
    expect(Number(init.env.TF_REGISTRY_DISCOVERY_RETRY)).toBeGreaterThan(1);
    expect(init.run).toMatch(/for attempt in 1 2 3; do\n\s+if terraform init -input=false/);
    expect(init.run).toContain('exit 1');
  });

  it('checks ops/terraform in Finalize with the version the release applies it with', () => {
    const setup = parseYaml(readWorkflow('release-all.yml')).jobs['terraform-apply'].steps.find(
      (step: { name?: string }) => step.name === 'Setup Terraform',
    );
    const script = path.join(repoRoot, 'ops/scripts/check-terraform.sh');
    const checked = execFileSync(script, ['--print-version'], { encoding: 'utf8' }).trim();
    expect(checked).toBe(setup.with.terraform_version);

    const { terraform } = parseYaml(
      fs.readFileSync(path.join(repoRoot, '.agent-hub/ci.yaml'), 'utf8'),
    ).jobs;
    expect(terraform.steps[0].run).toBe('ops/scripts/check-terraform.sh');
    expect(terraform.paths).toEqual(
      expect.arrayContaining(['ops/terraform/**', '.github/workflows/release-all.yml']),
    );
  });

  it('release-all.yml regenerates and commits OpenAPI docs after bumping the app version', () => {
    const workflow = readWorkflow('release-all.yml');
    const installServerDeps = workflow.indexOf('\n        run: cd server && npm ci --include=dev');
    const versionBump = workflow.indexOf('npm version "$BUMP" --no-git-tag-version');
    const generateOpenApi = workflow.indexOf('\n          npm run generate:openapi');
    const commitOpenApi = workflow.indexOf('docs/api/openapi.yaml');

    expect(installServerDeps).toBeGreaterThanOrEqual(0);
    expect(versionBump).toBeGreaterThanOrEqual(0);
    expect(installServerDeps).toBeLessThan(generateOpenApi);
    expect(generateOpenApi).toBeGreaterThan(versionBump);
    expect(commitOpenApi).toBeGreaterThan(generateOpenApi);
  });

  it('release-all.yml keeps the schema of the release for the upgrade tests of the next one', () => {
    const { steps } = parseYaml(readWorkflow('release-all.yml')).jobs.release;
    const run = (name: string) => steps.find((s: { name: string }) => s.name === name).run;
    const bump: string = run('Bump version & sync lockfiles');
    expect(bump.indexOf('npm run snapshot:released-schema')).toBeGreaterThan(
      bump.indexOf('npm version "$BUMP"'),
    );
    expect(run('Commit, tag, and push')).toMatch(
      /git add .*server\/test\/fixtures\/released-schema\.sql/,
    );
  });

  it('release-all.yml runs the tests that read the schema after writing it and before the push', () => {
    const { steps } = parseYaml(readWorkflow('release-all.yml')).jobs.release;
    const order = [
      'npm run snapshot:released-schema',
      'npm run check:released-schema',
      'git commit',
      'git push origin main',
    ].map((command) => steps.findIndex((s: { run?: string }) => s.run?.includes(command)));
    expect(order).not.toContain(-1);
    expect(order[0]).toBeLessThan(order[1]);
    expect(order[1]).toBeLessThan(order[2]);
    expect(order[2]).toBe(order[3]);
    expect(steps[order[1]]).not.toHaveProperty('if');
    expect(steps[order[1]]).not.toHaveProperty('continue-on-error');
  });

  it('release-all.yml shows a schema that was kept back without failing the run', () => {
    const { jobs } = parseYaml(readWorkflow('release-all.yml'));
    const report = jobs['released-schema'];
    expect(report.if).toBe("needs.release.outputs.schema_refreshed == 'false'");
    expect(report['continue-on-error']).toBe(true);
    expect(jobs.release.outputs.schema_refreshed).toBe('${{ steps.schema.outputs.refreshed }}');
    for (const [name, job] of Object.entries<{ needs?: string | string[] }>(jobs)) {
      expect([job.needs].flat(), name).not.toContain('released-schema');
    }
  });

  it('configures non-gating reusable AMI bakes inside the called workflow', () => {
    const bake = parseYaml(readWorkflow('bake-finalize-runner-ami.yml'));
    const release = parseYaml(readWorkflow('release-all.yml'));
    const callers = [release.jobs['bake-finalize-ami-prod']];

    expect(bake.on.workflow_call.inputs.allow_failure).toMatchObject({
      type: 'boolean',
      default: false,
    });
    expect(bake.jobs.bake['continue-on-error']).toBe('${{ inputs.allow_failure }}');
    for (const caller of callers) {
      expect(caller.uses).toBe('./.github/workflows/bake-finalize-runner-ami.yml');
      expect(caller.with.allow_failure).toBe(true);
      expect(caller).not.toHaveProperty('continue-on-error');
    }
  });

  it('serializes AMI bake and pin operations per fleet', () => {
    const bake = parseYaml(readWorkflow('bake-finalize-runner-ami.yml'));

    expect(bake.jobs.bake.concurrency).toEqual({
      group: 'finalize-runner-ami-${{ inputs.fleet }}',
      'cancel-in-progress': false,
    });
  });

  // The "Resolve runner image" step rejects prod + empty image with
  // "prod bake requires runner_image". If the manual dispatch defaults to
  // fleet=prod but leaves runner_image optional/empty, submitting the form
  // with its defaults always fails that step. Pin the default form state so it
  // stays executable.
  it('keeps the manual-dispatch default form executable', () => {
    const bake = parseYaml(readWorkflow('bake-finalize-runner-ami.yml'));
    const inputs = bake.on.workflow_dispatch.inputs;
    const fleetDefault = inputs.fleet.default;
    const imageRequired = inputs.runner_image.required === true;
    // Required dispatch inputs must be supplied, so they can never reach the
    // step empty; optional ones fall back to their (possibly empty) default.
    const imageDefault = imageRequired ? '<supplied>' : (inputs.runner_image.default ?? '');

    // Replicate the resolve step's rejection condition.
    const resolveWouldReject = imageDefault === '' && fleetDefault === 'prod';
    expect(resolveWouldReject).toBe(false);

    // The prod fleet has no static default tag, so the image must be mandatory.
    expect(fleetDefault).toBe('prod');
    expect(imageRequired).toBe(true);
  });
});

/** The two steps as the runner would run them, on a repo whose `origin` is a folder. */
describe('release-all.yml: the released schema in the release commit', () => {
  const SCHEMA = 'server/test/fixtures/released-schema.sql';

  function release(checkExit: number) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'release-schema-'));
    const repo = path.join(dir, 'repo');
    const origin = path.join(dir, 'origin.git');
    const git = (...args: string[]) =>
      execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: 'pipe' });
    fs.mkdirSync(path.join(repo, path.dirname(SCHEMA)), { recursive: true });
    fs.mkdirSync(path.join(repo, 'docs/api'), { recursive: true });
    execFileSync('git', ['init', '-q', '--bare', origin]);
    git('init', '-q', '-b', 'main');
    git('config', 'user.name', 'Release');
    git('config', 'user.email', 'release@example.com');
    git('remote', 'add', 'origin', origin);
    const bumped = ['package.json', 'package-lock.json'].flatMap((f) => [f, `server/${f}`]);
    const write = (version: string) => {
      for (const f of [...bumped, 'docs/api/openapi.yaml']) {
        fs.writeFileSync(path.join(repo, f), version);
      }
      fs.writeFileSync(
        path.join(repo, SCHEMA),
        `-- Schema of release ${version}. Written by the release workflow; do not edit.\n`,
      );
    };
    write('1.0.0');
    git('add', '-A');
    git('commit', '-q', '-m', 'before');
    write('1.0.1');

    const bin = path.join(dir, 'bin');
    fs.mkdirSync(bin);
    const calls = path.join(dir, 'npm-calls');
    fs.writeFileSync(
      path.join(bin, 'npm'),
      `#!/bin/sh\necho "$* $(head -c 26 ${SCHEMA})" >> "${calls}"\nexit ${checkExit}\n`,
      { mode: 0o755 },
    );
    const output = path.join(dir, 'output');
    const summary = path.join(dir, 'summary');
    fs.writeFileSync(output, '');
    fs.writeFileSync(summary, '');
    const { steps } = parseYaml(readWorkflow('release-all.yml')).jobs.release;
    const run = (name: string, env: Record<string, string> = {}) => {
      const step = steps.find((s: { name: string }) => s.name === name);
      const result = spawnSync('bash', ['-e', '-c', step.run], {
        cwd: repo,
        encoding: 'utf8',
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH}`,
          TAG: 'v1.0.1',
          VERSION: '1.0.1',
          GITHUB_OUTPUT: output,
          GITHUB_STEP_SUMMARY: summary,
          ...env,
        },
      });
      expect(result.status, result.stderr).toBe(0);
      return result.stdout;
    };
    const log = run('Check the tests that read the released schema');
    const refreshed = /^refreshed=(.*)$/m.exec(fs.readFileSync(output, 'utf8'))![1]!;
    run('Commit, tag, and push', { SCHEMA_REFRESHED: refreshed, RUN_URL: 'https://run.example' });
    const pushed = (args: string[]) =>
      execFileSync('git', ['--git-dir', origin, ...args], { encoding: 'utf8' });
    const result = {
      log,
      refreshed,
      calls: fs.readFileSync(calls, 'utf8').trim(),
      summary: fs.readFileSync(summary, 'utf8'),
      schema: pushed(['show', `main:${SCHEMA}`]),
      version: pushed(['show', 'v1.0.1:package.json']),
      message: pushed(['log', '-1', '--format=%B', 'main']).trim(),
    };
    fs.rmSync(dir, { recursive: true, force: true });
    return result;
  }

  it('pushes the new schema when the tests pass with it', () => {
    const r = release(0);
    expect(r.calls).toBe('run check:released-schema -- Schema of release 1.0.1');
    expect(r.refreshed).toBe('true');
    expect(r.schema).toContain('release 1.0.1.');
    expect(r.message).toBe('chore(release): v1.0.1');
    expect(r.summary).toBe('');
  });

  it('releases with the schema of the release before when they fail, and says so', () => {
    const r = release(1);
    expect(r.refreshed).toBe('false');
    expect(r.schema).toContain('release 1.0.0.');
    expect(r.version).toBe('1.0.1');
    expect(r.log).toMatch(/^::warning .*v1\.0\.1.*stays at v1\.0\.0/m);
    expect(r.summary).toContain('stays at v1.0.0');
    expect(r.message).toMatch(
      /^chore\(release\): v1\.0\.1\n\nreleased-schema\.sql was not refreshed: .*\nhttps:\/\/run\.example$/,
    );
  });
});

/**
 * The prod Terraform apply runs unattended on every release. Three properties
 * make that safe, and each is a silent-until-catastrophic failure if it drifts:
 * the apply always runs, it cannot land an unguarded plan, and env changes are
 * adopted in place rather than by rebuilding the Hub.
 */
describe('release-all.yml — unattended prod terraform apply', () => {
  const workflow = readWorkflow('release-all.yml');
  const steps = withoutComments(workflow);

  it('applies on every release rather than behind an opt-in input', () => {
    expect(steps).toContain('terraform-apply:');
    // The old `apply_terraform` dispatch input gated the job off by default,
    // which is how infra changes sat unapplied for weeks.
    expect(steps).not.toContain('apply_terraform');
  });

  it('guards the saved plan before applying it', () => {
    const plan = steps.indexOf('-out="$RUNNER_TEMP/prod.plan"');
    const guard = steps.indexOf('./scripts/assert-no-protected-replacements.sh');
    const apply = steps.indexOf(
      'terraform apply -input=false -auto-approve "$RUNNER_TEMP/prod.plan"',
    );

    expect(plan).toBeGreaterThanOrEqual(0);
    expect(guard).toBeGreaterThan(plan);
    // Apply must consume the SAVED plan. A fresh `terraform apply -var-file=...`
    // here would re-plan and could land changes the guard never inspected.
    expect(apply).toBeGreaterThan(guard);
  });

  it('adopts env changes over SSM instead of replacing the instance', () => {
    expect(steps).toContain('ops/scripts/sync-hub-env.sh');
    expect(steps).toContain('hub_env_managed');
    // Nothing the pipeline actually executes may force an instance rebuild.
    expect(steps).not.toMatch(/user_data_replace_on_change/);
    expect(steps).not.toMatch(/-replace=aws_instance\.app/);
  });

  it('hands the sync its managed-key inventory so disabled features are retracted', () => {
    // Without the inventory the sync is upsert-only: turning a feature off in
    // Terraform leaves its old keys live on the Hub and reports no change.
    expect(steps).toContain('hub_env_managed_keys');
    expect(steps).toContain('--managed-keys-file');
  });

  it('passes the retraction-check exemptions so a retraction is verified, not assumed', () => {
    // The host fails the release when a retracted key is still set in the
    // container; without this list the keys pinned by docker run -e would trip
    // it on every retraction.
    expect(steps).toContain('hub_env_runtime_injected_keys');
    expect(steps).toContain('--runtime-keys-file');
  });

  it('never swallows a failed terraform output', () => {
    // An empty hub_env_managed is a valid instruction meaning "retract every
    // managed key", so a swallowed failure hands that instruction to the live
    // Hub. Behaviour is covered in release-hub-env-inputs.test.ts, which runs
    // the step; this pins the shape so the suppression cannot creep back.
    const collect = steps.slice(
      steps.indexOf('- name: Collect Hub env sync inputs'),
      steps.indexOf('- name: Sync Hub env over SSM'),
    );
    expect(collect).not.toContain('|| true');
    expect(collect).not.toContain('2>/dev/null');
  });

  it('pins the runner-agent fleet to the image this release pushed', () => {
    // prod.tfvars points the fleet at `agent-hub-finalize-runner:main`, which
    // Release never retags. Without this override the fleet task definition
    // never changes, so agents stay on a stale image while the Hub upgrades.
    const release = parseYaml(workflow);
    const job = release.jobs['terraform-apply'];
    const imageExpr =
      "format('{0}/agent-hub-finalize-runner:{1}', vars.ECR_REGISTRY || 'public.ecr.aws/h9t4v7h0', needs.release.outputs.tag)";
    expect(job.needs).toContain('docker-ecr-dev');
    const image: string = job.env.RELEASE_FINALIZE_AGENT_IMAGE;
    expect(image).toContain("needs.docker-ecr-dev.result == 'success'");
    // Same artifact the AMI bake pre-pulls.
    expect(image).toContain(imageExpr);
    expect(release.jobs['bake-finalize-ami-prod'].with.runner_image).toContain(imageExpr);
    // A TF_VAR_* env var loses to any -var-file entry, so it must not be the
    // delivery mechanism.
    expect(job.env).not.toHaveProperty('TF_VAR_finalize_agent_image_uri');
  });

  it('always resolves the fleet image, falling back to the deployed one, never :main', () => {
    const resolve = steps.slice(
      steps.indexOf('- name: Resolve finalize runner-agent image'),
      steps.indexOf('- name: Terraform plan'),
    );
    expect(resolve).toContain('IMAGE="$RELEASE_FINALIZE_AGENT_IMAGE"');
    // A failed push keeps the fleet where it is instead of planning the
    // tfvars `:main` fallback.
    expect(resolve).toContain('terraform show -json > "$STATE_JSON"');
    expect(resolve).toContain('./scripts/finalize-agent-image.sh deployed "$STATE_JSON"');
    expect(resolve).toContain('echo "FINALIZE_AGENT_IMAGE=$IMAGE" >> "$GITHUB_ENV"');
    expect(steps.indexOf('- name: Terraform init')).toBeLessThan(
      steps.indexOf('- name: Resolve finalize runner-agent image'),
    );
  });

  it('passes the resolved image unconditionally as -var after the prod -var-file', () => {
    const plan = steps.slice(
      steps.indexOf('- name: Terraform plan'),
      steps.indexOf('- name: Assert the plan pins the runner fleet image'),
    );
    const varFile = plan.indexOf('-var-file=environments/prod/prod.tfvars');
    const agentVar = plan.indexOf('-var "finalize_agent_image_uri=${FINALIZE_AGENT_IMAGE}"');
    expect(varFile).toBeGreaterThanOrEqual(0);
    expect(agentVar).toBeGreaterThan(varFile);
    expect(plan.indexOf('-out="$RUNNER_TEMP/prod.plan"')).toBeGreaterThan(agentVar);
  });

  it('promotes the resolved AMI pin to -var so tfvars cannot revert the bake', () => {
    // TF_VAR_* ranks below every -var-file, so the bake/SSM AMI pin must also be
    // an explicit -var placed after the prod tfvars.
    const plan = steps.slice(
      steps.indexOf('- name: Terraform plan'),
      steps.indexOf('- name: Assert the plan pins the runner fleet image'),
    );
    expect(plan).toContain(
      'AMI_VAR=(-var "finalize_runner_ami_id=${TF_VAR_finalize_runner_ami_id}")',
    );
    expect(plan.indexOf('"${AMI_VAR[@]}"')).toBeGreaterThan(
      plan.indexOf('-var-file=environments/prod/prod.tfvars'),
    );
  });

  it('verifies the effective fleet image in the saved plan on every apply', () => {
    const release = parseYaml(workflow);
    const guardStep = release.jobs['terraform-apply'].steps.find(
      (s: { name?: string }) => s.name === 'Assert the plan pins the runner fleet image',
    );
    // Unconditional: a push-failure run is exactly when a downgrade could slip in.
    expect(guardStep).toBeDefined();
    expect(guardStep.if).toBeUndefined();
    const show = steps.indexOf('terraform show -json "$RUNNER_TEMP/prod.plan"');
    const check = steps.indexOf(
      './scripts/finalize-agent-image.sh assert "$RUNNER_TEMP/prod.plan.json" "$FINALIZE_AGENT_IMAGE"',
    );
    const apply = steps.indexOf(
      'terraform apply -input=false -auto-approve "$RUNNER_TEMP/prod.plan"',
    );
    expect(show).toBeGreaterThanOrEqual(0);
    expect(check).toBeGreaterThan(show);
    expect(apply).toBeGreaterThan(check);
    expect(isExecutable('ops/terraform/scripts/finalize-agent-image.sh')).toBe(true);
  });

  it('ships the referenced helper scripts as executables', () => {
    expect(isExecutable('ops/terraform/scripts/assert-no-protected-replacements.sh')).toBe(true);
    expect(isExecutable('ops/scripts/sync-hub-env.sh')).toBe(true);
    expect(isExecutable('ops/scripts/hub-env-upsert.remote.sh')).toBe(true);
  });
});
