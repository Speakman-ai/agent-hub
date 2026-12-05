// The editor build's tool checks and non-interactive runners
// (editor-build/scripts/tools.sh, apply.sh) and the build workflow's step
// time limits. Fake quilt/patch binaries on a restricted PATH stand in for
// the real tools; nothing here fetches code-server.
import { spawn, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import YAML from 'yaml';

import { run } from '../../editor-build/scripts/bump.mjs';

const REPO = resolve(import.meta.dirname, '../..');
const SCRIPTS = join(REPO, 'editor-build/scripts');
const TOOLS = join(SCRIPTS, 'tools.sh');
const APPLY = join(SCRIPTS, 'apply.sh');

// System commands the scripts use, linked into one dir so PATH can leave out
// any real quilt or patch on the host.
const SYSTEM_TOOLS = [
  'bash',
  'sh',
  'env',
  'node',
  'uname',
  'head',
  'grep',
  'mktemp',
  'ln',
  'rm',
  'find',
  'dirname',
  'cat',
  'perl',
  'sleep',
  'timeout',
];

function systemBin(root) {
  const dir = join(root, 'sys');
  mkdirSync(dir, { recursive: true });
  for (const t of SYSTEM_TOOLS) {
    const r = spawnSync('bash', ['-c', `command -v ${t}`], { encoding: 'utf8' });
    const p = r.stdout.trim();
    if (r.status === 0 && p.startsWith('/')) symlinkSync(p, join(dir, t));
  }
  return dir;
}

/**
 * A killed process can stay a zombie until its reaper (init, or a container's
 * PID 1) collects it, and kill(pid, 0) still succeeds on a zombie, so read the
 * state from /proc where it exists.
 */
function isRunning(pid) {
  const stat = `/proc/${pid}/stat`;
  if (existsSync('/proc/self/stat')) {
    if (!existsSync(stat)) return false;
    const state = readFileSync(stat, 'utf8').split(') ')[1]?.[0];
    return state !== 'Z' && state !== 'X';
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function script(dir, name, body) {
  const p = join(dir, name);
  writeFileSync(p, `#!/bin/sh\n${body}\n`);
  chmodSync(p, 0o755);
}

const GNU_PATCH = 'if [ "$1" = --version ]; then echo "GNU patch 2.7.6"; exit 0; fi\nexit 0';
const BSD_PATCH = 'if [ "$1" = --version ]; then echo "patch 2.0-12u11 Apple"; exit 0; fi\nexit 0';

/** A fake quilt that records how it was called, then exits 0. */
function fakeQuilt(dir, record) {
  script(
    dir,
    'quilt',
    [
      'if [ "$1" = --version ]; then echo 0.69; exit 0; fi',
      // Reading stdin returns at once only when it is /dev/null; an inherited
      // open pipe would block here until the test's time limit.
      `stdin="$(cat)"`,
      `{`,
      `  printf 'argv:%s\\n' "$*"`,
      `  printf 'stdin:[%s]\\n' "$stdin"`,
      `  printf 'QUILT_PAGER:%s:%s\\n' "\${QUILT_PAGER+set}" "$QUILT_PAGER"`,
      `  printf 'QUILT_PATCH_OPTS:%s\\n' "$QUILT_PATCH_OPTS"`,
      `  printf 'QUILT_PATCHES:%s\\n' "$QUILT_PATCHES"`,
      `  printf 'QUILT_PUSH_ARGS:%s\\n' "\${QUILT_PUSH_ARGS-unset}"`,
      `  printf 'patch:%s\\n' "$(patch --version | head -1)"`,
      `} > '${record}'`,
    ].join('\n'),
  );
}

/** Spawn with stdin left as an open pipe the child never sees closed. */
function runOpenStdin(cmd, args, env, timeoutMs = 20_000) {
  return new Promise((resolveRun) => {
    const child = spawn(cmd, args, { env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      resolveRun({ code: 'hung', stdout, stderr });
    }, timeoutMs);
    child.on('close', (code) => {
      clearTimeout(timer);
      resolveRun({ code, stdout, stderr });
    });
  });
}

function setup({ quilt = true, patch = 'gnu', gpatch = null } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'eb-tools-'));
  const fake = join(root, 'fake');
  mkdirSync(fake);
  const record = join(root, 'quilt-call.txt');
  if (quilt) fakeQuilt(fake, record);
  if (patch) script(fake, 'patch', patch === 'gnu' ? GNU_PATCH : BSD_PATCH);
  if (gpatch) script(fake, 'gpatch', GNU_PATCH);
  const src = join(root, 'cs');
  mkdirSync(join(src, 'patches'), { recursive: true });
  writeFileSync(join(src, 'patches/series'), 'upstream.diff\n');
  const env = {
    PATH: `${fake}:${systemBin(root)}`,
    HOME: root,
    TMPDIR: root,
    EDITOR_BUILD_APPLY: 'quilt',
    QUILT_PUSH_ARGS: '--fuzz=2',
  };
  return { root, src, record, env };
}

function readRecord(record) {
  return Object.fromEntries(
    readFileSync(record, 'utf8')
      .trim()
      .split('\n')
      .map((l) => [l.slice(0, l.indexOf(':')), l.slice(l.indexOf(':') + 1)]),
  );
}

describe('apply.sh runs quilt non-interactively', () => {
  it('closes stdin, turns off the pager, passes --batch and a two-word --fuzz 0', async () => {
    const { src, record, env } = setup();
    const r = await runOpenStdin('bash', [APPLY, src], env);
    expect(r.code).not.toBe('hung');
    expect(existsSync(record)).toBe(true);
    const call = readRecord(record);
    // `--fuzz=0` sends Homebrew quilt's compat getopt into an endless loop.
    expect(call.argv).toBe('--quiltrc=- push -a --fuzz 0 --leave-rejects');
    expect(call.stdin).toBe('[]');
    expect(call.QUILT_PAGER).toBe('set:');
    expect(call.QUILT_PATCH_OPTS).toBe('--batch');
    expect(call.QUILT_PATCHES).toBe('patches');
    expect(call.QUILT_PUSH_ARGS).toBe('unset');
    expect(call.patch).toBe('GNU patch 2.7.6');
    expect(r.stdout).toContain('apply: platform linux, mode quilt');
    expect(r.stdout).toMatch(/tool: quilt = .*\(0\.69\)/);
    expect(r.stdout).toMatch(/tool: patch = .*\(GNU patch 2\.7\.6\)/);
  });

  it('puts gpatch first on PATH as patch when the system patch is BSD (macOS)', async () => {
    const { src, record, env } = setup({ patch: 'bsd', gpatch: true });
    const r = await runOpenStdin('bash', [APPLY, src], env);
    expect(r.code).not.toBe('hung');
    expect(readRecord(record).patch).toBe('GNU patch 2.7.6');
    expect(r.stdout).toMatch(/tool: patch = .*editor-build-tools\.[^/]+\/patch \(GNU patch/);
  });

  it('lists every reject file when quilt fails', async () => {
    const { src, env, root } = setup();
    script(
      join(root, 'fake'),
      'quilt',
      'if [ "$1" = --version ]; then echo 0.69; exit 0; fi\necho "Hunk #1 FAILED"; exit 1',
    );
    mkdirSync(join(src, 'lib/vscode'), { recursive: true });
    writeFileSync(join(src, 'lib/vscode/a.ts.rej'), '');
    writeFileSync(join(src, 'b.json.rej'), '');
    const r = await runOpenStdin('bash', [APPLY, src], env);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('quilt push failed; rejected hunks in:');
    expect(r.stderr).toContain('lib/vscode/a.ts.rej');
    expect(r.stderr).toContain('b.json.rej');
  });
});

describe('apply.sh requirement check', () => {
  it('fails in one line when quilt is missing', () => {
    const { src, env } = setup({ quilt: false });
    const r = spawnSync('bash', [APPLY, src], { env, encoding: 'utf8', input: '' });
    expect(r.status).toBe(1);
    expect(r.stderr.trim()).toBe(
      'editor-build: quilt is required and is not on PATH (linux: apt-get install quilt)',
    );
  });

  it('refuses BSD patch when no GNU patch is installed', () => {
    const { src, record, env } = setup({ patch: 'bsd' });
    const r = spawnSync('bash', [APPLY, src], { env, encoding: 'utf8', input: '' });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(
      /^editor-build: GNU patch is required, found .*\/patch \(patch 2\.0-12u11 Apple\)/,
    );
    expect(existsSync(record)).toBe(false);
  });

  it('refuses an unknown apply mode', () => {
    const { src, env } = setup();
    const r = spawnSync('bash', [APPLY, src], {
      env: { ...env, EDITOR_BUILD_APPLY: 'patch' },
      encoding: 'utf8',
      input: '',
    });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("EDITOR_BUILD_APPLY must be quilt or git, got 'patch'");
  });
});

describe('tools.sh', () => {
  function sourced(body, env = {}) {
    return spawnSync('bash', ['-c', `set -euo pipefail; . '${TOOLS}'; ${body}`], {
      encoding: 'utf8',
      env: { ...process.env, ...env },
      input: '',
    });
  }

  it('names the install command for each platform', () => {
    const r = sourced(
      'eb_platform() { echo macos; }; eb_install_hint quilt; eb_install_hint gpatch; eb_install_hint gtimeout',
    );
    expect(r.stdout.split('\n')).toEqual([
      'brew install quilt',
      'brew install gpatch',
      'brew install coreutils',
      '',
    ]);
  });

  for (const kind of ['gnu', 'perl']) {
    it(`stops a command that outlives its limit (${kind})`, () => {
      const pre =
        kind === 'perl'
          ? 'EB_TIMEOUT_KIND=perl; EB_TIMEOUT_BIN="$(command -v perl)";'
          : 'eb_select_timeout;';
      if (
        kind === 'gnu' &&
        sourced('eb_select_timeout; echo $EB_TIMEOUT_KIND').stdout.trim() !== 'gnu'
      )
        return;
      const started = Date.now();
      const r = sourced(`${pre} eb_bounded 1 "slow thing" sleep 20`);
      expect(Date.now() - started).toBeLessThan(15_000);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain('slow thing did not finish within 1s and was stopped');
    });

    it(`stops the command's children too (${kind})`, () => {
      const pre =
        kind === 'perl'
          ? 'EB_TIMEOUT_KIND=perl; EB_TIMEOUT_BIN="$(command -v perl)";'
          : 'eb_select_timeout;';
      if (
        kind === 'gnu' &&
        sourced('eb_select_timeout; echo $EB_TIMEOUT_KIND').stdout.trim() !== 'gnu'
      )
        return;
      const dir = mkdtempSync(join(tmpdir(), 'eb-group-'));
      const pidFile = join(dir, 'child.pid');
      const started = Date.now();
      // spawnSync returns only once stdout closes, so a surviving child that
      // holds it open shows up as elapsed time and as its output.
      const r = sourced(
        `${pre} eb_bounded 1 demo sh -c 'sleep 30 & echo $! > ${pidFile}; sleep 30; echo child-completed'`,
      );
      expect(Date.now() - started).toBeLessThan(20_000);
      expect(r.status).toBe(1);
      expect(r.stdout).not.toContain('child-completed');
      const childPid = Number(readFileSync(pidFile, 'utf8').trim());
      expect(isRunning(childPid)).toBe(false);
    });

    it(`kills a child that ignores TERM after the grace period (${kind})`, () => {
      if (kind !== 'perl') return;
      const started = Date.now();
      const r = sourced(
        `EB_TIMEOUT_KIND=perl; EB_TIMEOUT_BIN="$(command -v perl)"; eb_bounded 1 stubborn sh -c 'trap "" TERM; sleep 30 & wait'`,
      );
      expect(Date.now() - started).toBeLessThan(20_000);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain('stubborn did not finish within 1s');
    });

    it(`gives the command /dev/null as stdin and keeps its status (${kind})`, async () => {
      const pre =
        kind === 'perl'
          ? 'EB_TIMEOUT_KIND=perl; EB_TIMEOUT_BIN="$(command -v perl)";'
          : 'eb_select_timeout;';
      const r = await runOpenStdin(
        'bash',
        [
          '-c',
          `. '${TOOLS}'; ${pre} eb_bounded 10 cat cat; echo "cat:$?"; eb_bounded 10 f sh -c 'exit 3' || echo "f:$?"`,
        ],
        process.env,
      );
      expect(r.code).toBe(0);
      expect(r.stdout).toBe('cat:0\nf:3\n');
    });
  }
});

describe('bump.mjs run()', () => {
  it('closes the child stdin so a reader sees end of input', async () => {
    const r = await run(
      process.execPath,
      ['-e', 'process.stdin.resume(); process.stdin.on("end", () => { console.log("eof"); })'],
      { timeout: 10_000 },
    );
    expect(r).toMatchObject({ code: 0, stdout: 'eof\n' });
  });

  it('turns off git credential prompts', async () => {
    const r = await run(process.execPath, ['-e', 'console.log(process.env.GIT_TERMINAL_PROMPT)']);
    expect(r.stdout).toBe('0\n');
  });
});

describe('editor-build.yml', () => {
  const wf = YAML.parse(readFileSync(join(REPO, '.github/workflows/editor-build.yml'), 'utf8'));
  const BUILD_JOBS = ['linux', 'macos', 'windows'];

  it('gives every step a time limit inside the job limit', () => {
    for (const [name, job] of Object.entries(wf.jobs)) {
      for (const step of job.steps) {
        const label = `${name}: ${step.name ?? step.uses ?? step.run}`;
        expect(typeof step['timeout-minutes'], label).toBe('number');
        expect(step['timeout-minutes'], label).toBeGreaterThan(0);
      }
      if (BUILD_JOBS.includes(name)) {
        const total = job.steps.reduce((n, s) => n + s['timeout-minutes'], 0);
        expect(total, name).toBeLessThanOrEqual(job['timeout-minutes']);
      }
    }
  });

  it('bounds fetch and apply in minutes, not hours', () => {
    for (const name of BUILD_JOBS) {
      const step = wf.jobs[name].steps.find(
        (s) => s.name === 'Fetch the pinned code-server and apply the patches',
      );
      expect(step['timeout-minutes'], name).toBeLessThanOrEqual(10);
    }
  });

  it('installs quilt, GNU patch and coreutils on macOS and picks the apply mode per job', () => {
    const install = wf.jobs.macos.steps.find((s) => s.name === 'Install build tools');
    expect(install.run.split(/\s+/)).toEqual(
      expect.arrayContaining(['quilt', 'gpatch', 'coreutils']),
    );
    expect(wf.jobs.linux.env.EDITOR_BUILD_APPLY).toBe('quilt');
    expect(wf.jobs.macos.env.EDITOR_BUILD_APPLY).toBe('quilt');
    expect(wf.jobs.windows.env.EDITOR_BUILD_APPLY).toBe('git');
  });
});
