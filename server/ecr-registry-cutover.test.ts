import { execFileSync, spawnSync } from 'child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';
import { describe, expect, it } from 'vitest';
import YAML from 'yaml';

/**
 * The public image registry is named by one value (the ECR_REGISTRY GitHub
 * Variable, fed to Terraform as agent_hub_image_registry and to the Hub host as
 * /etc/agent-hub/image-registry), and moving it is a Variable change plus a roll.
 * Runbook: docs/deployment/ecr-registry-cutover.md.
 */

const repoRoot = path.join(__dirname, '..');
const workflowsDir = path.join(repoRoot, '.github', 'workflows');
const publishPath = path.join(workflowsDir, 'ecr-publish-rollout-docker-dev.yml');
const releasePath = path.join(workflowsDir, 'release-all.yml');
const copyScript = path.join(repoRoot, 'ops', 'scripts', 'ecr-public-copy-images.sh');
const tfDir = path.join(repoRoot, 'ops', 'terraform');

const OLD = 'public.ecr.aws/h9t4v7h0';
const NEW = 'public.ecr.aws/newalias1';
const DIGEST_A = `sha256:${'a'.repeat(64)}`;
const DIGEST_B = `sha256:${'b'.repeat(64)}`;

type Step = { name?: string; id?: string; if?: string; run?: string; env?: Record<string, string> };

function publishDoc() {
  return YAML.parse(readFileSync(publishPath, 'utf8'));
}

function pushStep(name: string): Step {
  const steps: Step[] = publishDoc().jobs.push.steps;
  const step = steps.find((s) => s.name === name);
  expect(step, `push step "${name}"`).toBeTruthy();
  return step!;
}

function tmp(prefix: string): string {
  return mkdtempSync(path.join(os.tmpdir(), prefix));
}

/** A bin dir with stub docker / aws / sleep that log their argv to calls.log. */
function stubBin(dir: string, dockerBody: string): { bin: string; log: string } {
  const bin = path.join(dir, 'bin');
  const log = path.join(dir, 'calls.log');
  execFileSync('mkdir', ['-p', bin]);
  writeFileSync(log, '');
  writeFileSync(
    path.join(bin, 'docker'),
    // `docker login --password-stdin` drains the piped token before it logs, like
    // the real one: the aws end of the pipe never dies of SIGPIPE and its call
    // is always logged first.
    `#!/bin/bash\nif [[ "$*" == *--password-stdin* ]]; then cat >/dev/null; fi\necho "docker $*" >> "${log}"\n${dockerBody}\nexit 0\n`,
    { mode: 0o755 },
  );
  writeFileSync(path.join(bin, 'aws'), `#!/bin/bash\necho "aws $*" >> "${log}"\necho token\n`, {
    mode: 0o755,
  });
  writeFileSync(path.join(bin, 'sleep'), '#!/bin/bash\nexit 0\n', { mode: 0o755 });
  return { bin, log };
}

function calls(log: string): string[] {
  return readFileSync(log, 'utf8').trim().split('\n').filter(Boolean);
}

describe('rollout points the Hub at the ECR_REGISTRY registry', () => {
  const FIXTURES = {
    'first-boot script (current user-data)': 'template-agenthub-server-run.sh',
    'stale script (pre-desktop)': 'stale-agenthub-server-run.sh',
  };

  /** The run-script patch helpers exactly as SSM receives them (jq drops blank lines). */
  function ensureHelpers(): string {
    const steps: Step[] = publishDoc().jobs['deploy-dev-sandbox'].steps;
    const run = steps.find((s) => s.run?.includes('ENSURE_EOF'))?.run ?? '';
    const m = run.match(/<<'ENSURE_EOF'\n([\s\S]*?)\nENSURE_EOF\n/);
    expect(m, 'ENSURE_EOF heredoc in the deploy step').toBeTruthy();
    return m![1]
      .split('\n')
      .filter((l) => l.length > 0)
      .join('\n');
  }

  function setup(fixture: string, opts: { tag?: string; registry?: string }) {
    const dir = tmp('registry-run-');
    const script = path.join(dir, 'agenthub-server-run.sh');
    const tagFile = path.join(dir, 'image-tag');
    const registryFile = path.join(dir, 'image-registry');
    writeFileSync(script, readFileSync(path.join(__dirname, 'test', 'fixtures', fixture), 'utf8'));
    if (opts.tag) writeFileSync(tagFile, `${opts.tag}\n`);
    if (opts.registry) writeFileSync(registryFile, `${opts.registry}\n`);
    const localize = (text: string) =>
      text
        .replaceAll('/usr/local/bin/agenthub-server-run.sh', script)
        .replaceAll('/etc/agent-hub/image-tag', tagFile)
        .replaceAll('/etc/agent-hub/image-registry', registryFile);
    const patch = () =>
      spawnSync(
        'bash',
        [
          '-c',
          `set -euo pipefail\nsudo() { "$@"; }\n${localize(ensureHelpers())}\nensure_image_registry_override`,
        ],
        { encoding: 'utf8' },
      );
    const run = () => {
      const { bin, log } = stubBin(dir, '');
      const res = spawnSync('bash', ['-c', localize(readFileSync(script, 'utf8'))], {
        encoding: 'utf8',
        env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
      });
      const all = calls(log);
      return {
        res,
        pulls: all.filter((c) => c.startsWith('docker pull')).map((c) => c.split(' ').pop()),
        runLine: all.find((c) => c.startsWith('docker run ')) ?? '',
      };
    };
    return { dir, script, patch, run };
  }

  for (const [label, fixture] of Object.entries(FIXTURES)) {
    describe(label, () => {
      it('reproduces the gap: without the patch the baked registry is always pulled', () => {
        const { dir, run } = setup(fixture, { tag: 'v9.9.9', registry: NEW });
        try {
          const { pulls } = run();
          expect(pulls[0]).toBe(`${OLD}/agent-hub:v9.9.9`);
          expect(pulls.some((p) => p?.startsWith(NEW))).toBe(false);
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      });

      it('pulls every image from the registry file after the patch, keeping the deploy tag', () => {
        const { dir, script, patch, run } = setup(fixture, { tag: 'v9.9.9', registry: NEW });
        try {
          const first = patch();
          expect(first.status, first.stderr).toBe(0);
          expect(first.stdout).toContain('Patching');
          const once = readFileSync(script, 'utf8');
          expect(patch().status).toBe(0);
          expect(readFileSync(script, 'utf8'), 'patch is idempotent').toBe(once);

          const { res, pulls, runLine } = run();
          expect(res.status, res.stderr).toBe(0);
          expect(pulls).toContain(`${NEW}/agent-hub:v9.9.9`);
          expect(pulls).toContain(`${NEW}/agent-hub-finalize-runner:v9.9.9`);
          expect(pulls.some((p) => p?.startsWith(`${OLD}/`))).toBe(false);
          expect(runLine).toContain(
            `FINALIZE_RUNNER_IMAGE_UBUNTU_24_04=${NEW}/agent-hub-finalize-runner:v9.9.9`,
          );
          expect(runLine.trim().endsWith(`${NEW}/agent-hub:v9.9.9`)).toBe(true);
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      });

      it('keeps the baked registry when no registry file exists (default)', () => {
        const { dir, patch, run } = setup(fixture, { tag: 'main' });
        try {
          expect(patch().status).toBe(0);
          const { res, pulls } = run();
          expect(res.status, res.stderr).toBe(0);
          expect(pulls[0]).toBe(`${OLD}/agent-hub:main`);
          expect(pulls.every((p) => p?.startsWith(`${OLD}/`))).toBe(true);
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      });
    });
  }

  it('moves the desktop image and its fallback to the new registry too', () => {
    const { dir, patch, run } = setup(FIXTURES['first-boot script (current user-data)'], {
      tag: 'v9.9.9',
      registry: `${NEW}/`,
    });
    try {
      expect(patch().status).toBe(0);
      const { pulls } = run();
      // Nothing pulls in the stub except via the exact refs, so the desktop
      // loop tries the tagged image then the :main fallback, both on NEW.
      expect(pulls).toContain(`${NEW}/agent-hub-desktop:v9.9.9`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('writes the registry file only when the ECR_REGISTRY Variable is set, on both deploy paths', () => {
    const yml = readFileSync(publishPath, 'utf8');
    expect(yml).toMatch(/^\s+IMAGE_REGISTRY_OVERRIDE: \$\{\{ vars\.ECR_REGISTRY \}\}$/m);
    expect(yml.match(/IMAGE_REGISTRY="\$IMAGE_REGISTRY_OVERRIDE"/g)?.length).toBe(2);
    const gated =
      /if \[ -n "\\\$IMAGE_REGISTRY" \]; then\n\s+printf '%s\\n' "\\\$IMAGE_REGISTRY" \| sudo tee \/etc\/agent-hub\/image-registry >\/dev\/null\n\s+ensure_image_registry_override\n\s+fi/g;
    expect(yml.match(gated)?.length).toBe(2);
  });

  it('keeps the override out of the user-data template (a user-data change stops and starts the Hub)', () => {
    const tpl = readFileSync(path.join(tfDir, 'agent-hub-user-data.tftpl'), 'utf8');
    expect(tpl).not.toContain('/etc/agent-hub/image-registry');
  });
});

describe('dual publish to a mirror registry', () => {
  it('is off unless ECR_MIRROR_REGISTRY is set, with no fallback value', () => {
    const env = publishDoc().env as Record<string, string>;
    expect(env.ECR_MIRROR_REGISTRY).toBe('${{ vars.ECR_MIRROR_REGISTRY }}');
    expect(env.ECR_MIRROR_ROLE_TO_ASSUME).toBe('${{ vars.ECR_MIRROR_PUSH_ROLE_ARN }}');
    for (const name of [
      'Configure AWS credentials for the mirror registry (OIDC)',
      'Copy images to the mirror registry',
    ]) {
      expect(pushStep(name).if).toBe("steps.mirror.outputs.enabled == 'true'");
    }
  });

  it('runs after every primary push and before the summary', () => {
    const names = (publishDoc().jobs.push.steps as Step[]).map((s) => s.name);
    const at = (n: string) => names.indexOf(n);
    expect(at('Check mirror registry settings')).toBeGreaterThan(at('Build + push desktop image'));
    expect(at('Check mirror registry settings')).toBeGreaterThan(
      at('Build + push Finalize runner image'),
    );
    expect(at('Copy images to the mirror registry')).toBeLessThan(at('Summary'));
  });

  function runCheck(env: Record<string, string>) {
    const dir = tmp('mirror-check-');
    const out = path.join(dir, 'out');
    writeFileSync(out, '');
    const res = spawnSync('bash', ['-c', pushStep('Check mirror registry settings').run!], {
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH ?? '',
        GITHUB_OUTPUT: out,
        ECR_PUBLIC_URI: `${OLD}/agent-hub`,
        ECR_MIRROR_REGISTRY: '',
        ECR_MIRROR_ROLE_TO_ASSUME: '',
        ...env,
      },
    });
    const outputs = readFileSync(out, 'utf8');
    rmSync(dir, { recursive: true, force: true });
    return { res, outputs };
  }

  it('reports disabled when the Variable is unset', () => {
    const { res, outputs } = runCheck({});
    expect(res.status).toBe(0);
    expect(outputs).toBe('enabled=false\n');
  });

  it('enables the copy when registry and role are both set', () => {
    const { res, outputs } = runCheck({
      ECR_MIRROR_REGISTRY: NEW,
      ECR_MIRROR_ROLE_TO_ASSUME: 'role',
    });
    expect(res.status, res.stdout).toBe(0);
    expect(outputs).toContain('enabled=true');
    expect(outputs).toContain(`primary=${OLD}`);
  });

  it('fails when the mirror role is missing or the mirror is the primary', () => {
    expect(runCheck({ ECR_MIRROR_REGISTRY: NEW }).res.status).toBe(1);
    expect(
      runCheck({ ECR_MIRROR_REGISTRY: `${OLD}/`, ECR_MIRROR_ROLE_TO_ASSUME: 'role' }).res.status,
    ).toBe(1);
  });

  function runCopy(env: Record<string, string>, dockerBody: string) {
    const dir = tmp('mirror-copy-');
    const { bin, log } = stubBin(dir, dockerBody);
    const summary = path.join(dir, 'summary');
    const res = spawnSync('bash', ['-c', pushStep('Copy images to the mirror registry').run!], {
      cwd: repoRoot,
      encoding: 'utf8',
      env: {
        PATH: `${bin}:${process.env.PATH}`,
        GITHUB_STEP_SUMMARY: summary,
        AWS_REGION: 'us-east-1',
        ECR_MIRROR_REGISTRY: NEW,
        ECR_PUBLIC_DESKTOP_REPO: 'agent-hub-desktop',
        PRIMARY: OLD,
        SERVER_DIGEST: DIGEST_A,
        RUNNER_DIGEST: DIGEST_B,
        DESKTOP_DIGEST: '',
        ST_SHA: 'abc123def456',
        ST_BRANCH: 'v1.2.3',
        ST_EXTRA: 'v1.2.3',
        ...env,
      },
    });
    const all = calls(log);
    rmSync(dir, { recursive: true, force: true });
    return { res, creates: all.filter((c) => c.includes('imagetools create')), all };
  }

  /** inspect answers with the digest in a digest ref, else the digest that repo's tags should carry. */
  const INSPECT_ECHOES_DIGEST = `if [ "$1 $2 $3" = "buildx imagetools inspect" ]; then
  ref="\${@: -1}"
  case "$ref" in *agent-hub-finalize-runner:*) d="${DIGEST_B}";; *:*) d="${DIGEST_A}";; esac
  [[ "$ref" == *@* ]] && d="\${ref##*@}"
  printf '{"schemaVersion":2,"digest":"%s","size":1}\\n' "$d"
fi`;

  it('copies the server and runner digests under every tag this run pushed', () => {
    const { res, creates, all } = runCopy({}, INSPECT_ECHOES_DIGEST);
    expect(res.status, res.stderr + res.stdout).toBe(0);
    expect(all[0]).toMatch(/^aws ecr-public get-login-password --region us-east-1/);
    expect(all).toContain('docker login --username AWS --password-stdin public.ecr.aws');
    expect(creates).toEqual([
      `docker buildx imagetools create --prefer-index=false --tag ${NEW}/agent-hub:abc123def456 --tag ${NEW}/agent-hub:v1.2.3 ${OLD}/agent-hub@${DIGEST_A}`,
      `docker buildx imagetools create --prefer-index=false --tag ${NEW}/agent-hub-finalize-runner:abc123def456 --tag ${NEW}/agent-hub-finalize-runner:v1.2.3 ${OLD}/agent-hub-finalize-runner@${DIGEST_B}`,
    ]);
  });

  it('adds the release tag when it differs from the moving tag, and copies the desktop image', () => {
    const { res, creates } = runCopy(
      { ST_BRANCH: 'main', ST_EXTRA: 'v1.2.3', DESKTOP_DIGEST: DIGEST_A },
      INSPECT_ECHOES_DIGEST,
    );
    expect(res.status, res.stderr).toBe(0);
    expect(creates[0]).toContain(
      `--tag ${NEW}/agent-hub:abc123def456 --tag ${NEW}/agent-hub:main --tag ${NEW}/agent-hub:v1.2.3 `,
    );
    expect(creates[2]).toContain(`${OLD}/agent-hub-desktop@${DIGEST_A}`);
  });

  it('fails the job when a copied tag does not match the pushed digest', () => {
    const WRONG = `if [ "$2 $3" = "imagetools inspect" ]; then
  ref="\${@: -1}"
  if [[ "$ref" == *@* ]]; then d="\${ref##*@}"; else d="sha256:${'c'.repeat(64)}"; fi
  printf '{"digest":"%s"}\\n' "$d"
fi`;
    const { res } = runCopy({}, WRONG);
    expect(res.status).toBe(1);
    expect(res.stderr).toMatch(/expected sha256:a{64}/);
  });

  it('does not fail the job when only the desktop copy fails', () => {
    const DESKTOP_FAILS = `${INSPECT_ECHOES_DIGEST}
if [ "$3" = create ] && [[ "$*" == *agent-hub-desktop* ]]; then exit 1; fi`;
    const { res } = runCopy({ DESKTOP_DIGEST: DIGEST_A }, DESKTOP_FAILS);
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain('Desktop image not mirrored');
  });
});

/**
 * A fake registry with buildx's documented create behavior: one source is
 * copied as-is when it is an index or when --prefer-index=false is passed;
 * otherwise (the default) a single-platform manifest is wrapped in a new index
 * with a different digest.
 */
describe('ecr-public-copy-images.sh keeps the source digest', () => {
  const WRAPPED = `sha256:${'e'.repeat(64)}`;

  function registryStub(dir: string, kind: 'manifest' | 'index'): string {
    const state = path.join(dir, 'tags');
    execFileSync('mkdir', ['-p', state]);
    return `state="${state}"
key() { printf '%s' "$1" | tr '/:@' '___'; }
if [ "$2 $3" = "imagetools inspect" ]; then
  ref="\${@: -1}"
  if [[ "$ref" == *@* ]]; then d="\${ref##*@}"
  elif [ -f "$state/$(key "$ref")" ]; then d="$(cat "$state/$(key "$ref")")"
  else d="${DIGEST_A}"; fi
  printf '{"schemaVersion":2,"mediaType":"x","digest":"%s","size":1}\\n' "$d"
fi
if [ "$2 $3" = "imagetools create" ]; then
  src="\${@: -1}"; prefer_index=true; tags=()
  shift 3
  while [ $# -gt 1 ]; do
    case "$1" in
      --prefer-index=false) prefer_index=false ;;
      --tag) tags+=("$2"); shift ;;
    esac
    shift
  done
  if [[ "$src" == *@* ]]; then d="\${src##*@}"; else d="${DIGEST_A}"; fi
  if [ "${kind}" = manifest ] && [ "$prefer_index" = true ]; then d="${WRAPPED}"; fi
  for t in "\${tags[@]}"; do printf '%s' "$d" > "$state/$(key "$t")"; done
fi`;
  }

  function copy(kind: 'manifest' | 'index', script = copyScript) {
    const dir = tmp('copy-digest-');
    const { bin } = stubBin(dir, registryStub(dir, kind));
    const res = spawnSync(
      'bash',
      [script, '--from', OLD, '--to', NEW, '--repo', 'agent-hub', '--source', 'v2.31.296'],
      { encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } },
    );
    rmSync(dir, { recursive: true, force: true });
    return res;
  }

  it.each(['manifest', 'index'] as const)(
    'copies a single-platform %s with the same digest',
    (kind) => {
      const res = copy(kind);
      expect(res.status, res.stderr).toBe(0);
      expect(res.stdout).toContain(`ok ${NEW}/agent-hub:v2.31.296 ${DIGEST_A}`);
    },
  );

  it('would fail on a single manifest without --prefer-index=false (the stub catches it)', () => {
    const dir = tmp('copy-noflag-');
    const noFlag = path.join(dir, 'copy.sh');
    writeFileSync(
      noFlag,
      readFileSync(copyScript, 'utf8').replace('create --prefer-index=false', 'create'),
    );
    try {
      const res = copy('manifest', noFlag);
      expect(res.status).toBe(1);
      expect(res.stderr).toContain(`is ${WRAPPED}, expected ${DIGEST_A}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('ecr-public-copy-images.sh argument checks', () => {
  const run = (...args: string[]) => spawnSync('bash', [copyScript, ...args], { encoding: 'utf8' });

  it('prints the copy command on --dry-run, defaulting the tag to a tag source', () => {
    const res = run(
      '--from',
      OLD,
      '--to',
      NEW,
      '--repo',
      'agent-hub',
      '--source',
      'v2.31.296',
      '--dry-run',
    );
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout.trim()).toBe(
      `docker buildx imagetools create --prefer-index=false --tag ${NEW}/agent-hub:v2.31.296 ${OLD}/agent-hub:v2.31.296`,
    );
  });

  it('rejects the same registry, a digest without --tag, and a full image ref as registry', () => {
    expect(
      run('--from', OLD, '--to', `${OLD}/`, '--repo', 'agent-hub', '--source', 'main').status,
    ).toBe(2);
    expect(
      run('--from', OLD, '--to', NEW, '--repo', 'agent-hub', '--source', DIGEST_A).status,
    ).toBe(2);
    expect(
      run('--from', `${OLD}/agent-hub:main`, '--to', NEW, '--repo', 'agent-hub', '--source', 'main')
        .status,
    ).toBe(2);
    expect(
      run('--from', OLD, '--to', NEW, '--repo', 'agent-hub', '--source', 'bad tag!').status,
    ).toBe(2);
  });
});

describe('Terraform owns the new registry and reads the same value', () => {
  const read = (rel: string) => readFileSync(path.join(tfDir, rel), 'utf8');

  it('creates the three repos through a us-east-1 provider, never destroying them', () => {
    const main = read('main.tf');
    expect(main).toMatch(
      /provider "aws" \{\n\s+alias\s+= "ecr_public"\n\s+region = "us-east-1"\n\}/,
    );
    const ecr = read('ecr-public.tf');
    expect(ecr).toMatch(
      /resource "aws_ecrpublic_repository" "images" \{[\s\S]*?provider = aws\.ecr_public/,
    );
    expect(ecr).toMatch(/prevent_destroy = true/);
    expect(ecr).not.toMatch(/force_destroy\s*=\s*true/);
    for (const v of [
      'var.ecr_public_repo_name',
      'var.ecr_public_finalize_runner_repo_name',
      'var.ecr_public_desktop_repo_name',
    ]) {
      expect(ecr).toContain(`(${v}) = {`);
    }
  });

  it('lets the existing push role push to those repos in its own account', () => {
    const oidc = read('github-oidc.tf');
    for (const v of [
      'ecr_public_repo_name',
      'ecr_public_finalize_runner_repo_name',
      'ecr_public_desktop_repo_name',
    ]) {
      expect(oidc).toContain(
        `"arn:aws:ecr-public::\${data.aws_caller_identity.current.account_id}:repository/\${var.${v}}"`,
      );
    }
  });

  it('turns the repos on in prod only', () => {
    expect(read('environments/prod/prod.tfvars')).toMatch(
      /^manage_ecr_public_repositories = true$/m,
    );
    expect(read('variables.tf')).toMatch(
      /variable "manage_ecr_public_repositories" \{[\s\S]*?default\s+= false/,
    );
  });

  it('feeds ECR_REGISTRY to agent_hub_image_registry, only when set', () => {
    const yml = readFileSync(releasePath, 'utf8');
    expect(yml).toMatch(/^\s+ECR_REGISTRY: \$\{\{ vars\.ECR_REGISTRY \}\}$/m);
    expect(yml).toContain('append_tf_var TF_VAR_agent_hub_image_registry "${ECR_REGISTRY}"');
    expect(read('variables.tf')).toMatch(
      /variable "agent_hub_image_registry" \{[\s\S]*?default\s+= ""/,
    );
  });

  it('routes the Hub, runner, desktop and fleet images through the registry override', () => {
    const locals = read('locals-agent-hub.tf');
    expect(locals).toMatch(
      /agent_hub_image_uri_trim = \(\n\s+local\.agent_hub_image_registry != ""/,
    );
    expect(locals).toMatch(/finalize_agent_image_uri_effective = \(/);
    expect(read('finalize-runners.tf')).toContain(
      'agent_image_uri = local.finalize_agent_image_uri_effective',
    );
  });
});

describe('one default registry', () => {
  // Code and config that fall back to a registry when ECR_REGISTRY is unset must
  // all name the same one, the Terraform default alias. Docs, tests and
  // fixtures are out of scope: they may name other registries on purpose.
  const SCANNED = [
    'CLAUDE.md',
    'docker-compose.yml',
    'scripts/push-image.sh',
    'server/finalize/runner/build.sh',
    'ops/scripts/bake-finalize-runner-ami.sh',
    'ops/scripts/ecr-public-copy-images.sh',
  ];

  function files(): string[] {
    const tracked = execFileSync('git', ['ls-files', '.github/workflows', 'ops/terraform'], {
      cwd: repoRoot,
      encoding: 'utf8',
    })
      .split('\n')
      .filter((f) => /\.(ya?ml|tf|tftpl|tfvars)$/.test(f));
    return [...tracked, ...SCANNED];
  }

  it('names only the Terraform default alias', () => {
    const alias = readFileSync(path.join(tfDir, 'variables.tf'), 'utf8').match(
      /variable "ecr_public_registry_alias" \{[\s\S]*?default\s+= "([a-z0-9-]+)"/,
    )?.[1];
    expect(alias).toBe('h9t4v7h0');
    const offenders: string[] = [];
    for (const rel of files()) {
      let body: string;
      try {
        body = readFileSync(path.join(repoRoot, rel), 'utf8');
      } catch {
        continue;
      }
      for (const m of body.matchAll(/public\.ecr\.aws\/([A-Za-z0-9_-]+)/g)) {
        if (m[1] !== alias) offenders.push(`${rel}: ${m[0]}`);
      }
    }
    expect(offenders, offenders.join('\n')).toEqual([]);
  });

  it('uses the same fallback in every workflow expression', () => {
    for (const f of [
      'ecr-publish-rollout-docker-dev.yml',
      'release-all.yml',
      'bake-finalize-runner-ami.yml',
    ]) {
      const yml = readFileSync(path.join(workflowsDir, f), 'utf8');
      const fallbacks = [...yml.matchAll(/vars\.ECR_REGISTRY \|\| '([^']+)'/g)].map((m) => m[1]);
      expect(fallbacks.length, f).toBeGreaterThan(0);
      expect(new Set(fallbacks), f).toEqual(new Set([OLD]));
    }
  });
});
