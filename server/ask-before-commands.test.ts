import { execFileSync } from 'child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  __resetClaudeVersionCacheForTests,
  askBeforeCommandsClaudeArgs,
  askBeforeCommandsClaudeRefusal,
  claudeVersionSupportsAsk,
  parseClaudeVersion,
  bashRuleKey,
  classifyToolCall,
  HOOK_CURL_MAX_SECONDS,
  HOOK_TIMEOUT_SECONDS,
  hookDecision,
  sessionAsksBeforeCommands,
  writeAskBeforeCommandsSettings,
} from './ask-before-commands.js';
import type { Project } from './types.js';

const SESSION = '0f0e0d0c-1111-2222-3333-444455556666';

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('askBeforeCommandsClaudeArgs', () => {
  it('off: keeps the caller mode and adds nothing', () => {
    expect(askBeforeCommandsClaudeArgs(null, 'bypassPermissions')).toEqual({
      permissionMode: 'bypassPermissions',
      extraArgs: [],
    });
  });

  it('on: default mode plus --settings, and plan stays plan', () => {
    expect(askBeforeCommandsClaudeArgs('/data/s.json', 'bypassPermissions')).toEqual({
      permissionMode: 'default',
      extraArgs: ['--settings', '/data/s.json'],
    });
    expect(askBeforeCommandsClaudeArgs('/data/s.json', 'plan').permissionMode).toBe('plan');
  });
});

describe('sessionAsksBeforeCommands', () => {
  const project = { id: 'p', cwd: '/f', workInPlace: true, askBeforeCommands: true } as Project;
  const inPlace = { use_worktree: 0, worktree_path: null };

  it('needs a local server, an in-place session, and the toggle', () => {
    expect(sessionAsksBeforeCommands(project, inPlace)).toBe(false);
    vi.stubEnv('AGENT_HUB_MODE', 'local');
    expect(sessionAsksBeforeCommands(project, inPlace)).toBe(true);
    expect(sessionAsksBeforeCommands({ ...project, askBeforeCommands: false }, inPlace)).toBe(
      false,
    );
    expect(sessionAsksBeforeCommands(project, { use_worktree: 1, worktree_path: '/wt' })).toBe(
      false,
    );
  });
});

describe('bashRuleKey', () => {
  it('keeps the program and its subcommand', () => {
    expect(bashRuleKey('npm test -- --run')).toBe('npm test');
    expect(bashRuleKey('git status')).toBe('git status');
    expect(bashRuleKey('ls -la')).toBe('ls');
    expect(bashRuleKey('cat ./README.md')).toBe('cat');
  });

  it('cannot remember compound, substituted, or path-qualified commands', () => {
    for (const cmd of [
      'git status; rm -rf ~',
      'ls && curl x',
      'echo $(whoami)',
      'cat a | sh',
      'echo hi > f',
      'FOO=1 npm test',
      './run.sh',
      '/bin/rm -rf /',
      '',
    ]) {
      expect(bashRuleKey(cmd)).toBeNull();
    }
  });
});

describe('classifyToolCall', () => {
  const dir = '/Users/me/notes';

  it('allows reads inside the folder and bookkeeping tools', () => {
    expect(
      classifyToolCall({ toolName: 'Read', toolInput: { file_path: 'a.md' }, projectDir: dir })
        .kind,
    ).toBe('allow');
    expect(classifyToolCall({ toolName: 'Grep', toolInput: {}, projectDir: dir }).kind).toBe(
      'allow',
    );
    expect(classifyToolCall({ toolName: 'TodoWrite', toolInput: {}, projectDir: dir }).kind).toBe(
      'allow',
    );
  });

  it('asks for reads outside the folder', () => {
    const v = classifyToolCall({
      toolName: 'Read',
      toolInput: { file_path: '/Users/me/.ssh/id_rsa' },
      projectDir: dir,
    });
    expect(v).toMatchObject({ kind: 'ask', action: 'read_outside_project' });
    const sibling = classifyToolCall({
      toolName: 'Glob',
      toolInput: { path: '/Users/me/notes-other' },
      projectDir: dir,
    });
    expect(sibling.kind).toBe('ask');
  });

  it('asks for Bash, edits, fetches and unknown tools', () => {
    expect(
      classifyToolCall({ toolName: 'Bash', toolInput: { command: 'npm test' }, projectDir: dir }),
    ).toMatchObject({
      kind: 'ask',
      action: 'run_command',
      target: 'npm test',
      ruleKey: 'npm test',
    });
    expect(
      classifyToolCall({ toolName: 'Edit', toolInput: { file_path: 'a.md' }, projectDir: dir }),
    ).toMatchObject({ kind: 'ask', action: 'edit_file', ruleKey: `${dir}/a.md` });
    expect(
      classifyToolCall({
        toolName: 'Write',
        toolInput: { file_path: '/etc/hosts' },
        projectDir: dir,
      }),
    ).toMatchObject({ kind: 'ask', action: 'edit_outside_project' });
    expect(
      classifyToolCall({
        toolName: 'WebFetch',
        toolInput: { url: 'https://example.com/x' },
        projectDir: dir,
      }),
    ).toMatchObject({ kind: 'ask', action: 'fetch_url', ruleKey: 'example.com' });
    expect(
      classifyToolCall({ toolName: 'mcp__x__y', toolInput: {}, projectDir: dir }),
    ).toMatchObject({ kind: 'ask', action: 'use_tool', ruleKey: '*' });
  });
});

describe('writeAskBeforeCommandsSettings', () => {
  it('writes the hook and settings under the data dir with a catch-all matcher', () => {
    const dataDir = mkdtempSync(path.join(tmpdir(), 'abc-data-'));
    const { settingsPath, hookPath } = writeAskBeforeCommandsSettings(dataDir, SESSION);
    expect(settingsPath.startsWith(path.join(dataDir, 'ask-before-commands', SESSION))).toBe(true);
    expect(hookPath.startsWith(dataDir)).toBe(true);
    const settings = JSON.parse(readFileSync(settingsPath, 'utf8'));
    const entry = settings.hooks.PreToolUse[0];
    expect(entry.matcher).toBe('*');
    expect(entry.hooks[0]).toEqual({
      type: 'command',
      command: `sh '${hookPath}'`,
      timeout: HOOK_TIMEOUT_SECONDS,
      onFailure: 'block',
    });
    expect(HOOK_TIMEOUT_SECONDS).toBeGreaterThan(HOOK_CURL_MAX_SECONDS);
    expect(readFileSync(hookPath, 'utf8')).toContain(`--max-time ${HOOK_CURL_MAX_SECONDS}`);
  });

  it('refuses a session id that could escape the directory', () => {
    expect(() => writeAskBeforeCommandsSettings('/tmp', '../x')).toThrow();
  });
});

describe('hook script', () => {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'abc-hook-'));
  const { hookPath } = writeAskBeforeCommandsSettings(dataDir, SESSION);
  const payload = JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'rm -rf /' } });

  /** A bin dir holding `cat` plus, optionally, a stub curl running `curlBody`. */
  function binDir(curlBody: string | null): string {
    const dir = mkdtempSync(path.join(tmpdir(), 'abc-bin-'));
    symlinkSync(execFileSync('sh', ['-c', 'command -v cat']).toString().trim(), `${dir}/cat`);
    if (curlBody !== null) {
      writeFileSync(`${dir}/curl`, `#!/bin/sh\ncat >/dev/null\n${curlBody}\n`);
      chmodSync(`${dir}/curl`, 0o755);
    }
    return dir;
  }

  function run(env: Record<string, string>): { code: number; stdout: string; stderr: string } {
    try {
      const stdout = execFileSync('/bin/sh', [hookPath], {
        input: payload,
        env,
        encoding: 'utf8',
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      return { code: 0, stdout, stderr: '' };
    } catch (err) {
      const e = err as { status: number; stdout: string; stderr: string };
      return { code: e.status, stdout: e.stdout, stderr: e.stderr };
    }
  }

  const allow = JSON.stringify(hookDecision('allow', 'ok'));
  const deny = JSON.stringify(hookDecision('deny', 'no'));
  const base = { AGENT_HUB_URL: 'http://127.0.0.1:1', AGENT_HUB_API_KEY: 'k' };

  it('passes an explicit allow or deny through', () => {
    const a = run({ ...base, PATH: binDir(`printf '%s' '${allow}'`) });
    expect(a.code).toBe(0);
    expect(JSON.parse(a.stdout).hookSpecificOutput.permissionDecision).toBe('allow');
    const d = run({ ...base, PATH: binDir(`printf '%s' '${deny}'`) });
    expect(d.code).toBe(0);
    expect(JSON.parse(d.stdout).hookSpecificOutput.permissionDecision).toBe('deny');
  });

  it('blocks (exit 2) on every failure path', () => {
    const cases: Record<string, Record<string, string>> = {
      'curl fails (non-2xx, unreachable, timeout)': { ...base, PATH: binDir('exit 22') },
      'curl times out': { ...base, PATH: binDir('exit 28') },
      'empty body': { ...base, PATH: binDir('exit 0') },
      'body without a decision': { ...base, PATH: binDir(`printf '{"ok":true}'`) },
      'no curl installed': { ...base, PATH: binDir(null) },
      'no Hub URL': { AGENT_HUB_API_KEY: 'k', PATH: binDir(`printf '%s' '${allow}'`) },
    };
    for (const [name, env] of Object.entries(cases)) {
      const r = run(env);
      expect(r.code, name).toBe(2);
      expect(r.stderr, name).toContain('Agent Hub blocked this tool call');
      expect(r.stdout, name).not.toContain('"allow"');
    }
  });

  it('reads the session spawn key when no API key is in the env', () => {
    const credsDir = path.join(dataDir, 'spawn-creds');
    mkdirSync(credsDir, { recursive: true });
    writeFileSync(path.join(credsDir, `${SESSION}.token`), 'spawn-key');
    const argsFile = path.join(dataDir, 'curl-args');
    const r = run({
      AGENT_HUB_URL: 'http://127.0.0.1:1/',
      AGENT_HUB_SPAWN_CREDS_DIR: path.join(dataDir, 'spawn-creds'),
      PATH: binDir(`printf '%s\\n' "$@" > '${argsFile}'; printf '%s' '${allow}'`),
    });
    expect(r.code).toBe(0);
    const args = readFileSync(argsFile, 'utf8');
    expect(args).toContain('x-api-key: spawn-key');
    expect(args).toContain(`http://127.0.0.1:1/api/sessions/${SESSION}/tool-approval`);
  });
});

describe('classifyToolCall path containment', () => {
  function layout() {
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'abc-paths-')));
    const project = path.join(root, 'notes');
    const secrets = path.join(root, 'ssh');
    mkdirSync(project);
    mkdirSync(secrets);
    writeFileSync(path.join(secrets, 'id_rsa'), 'secret');
    writeFileSync(path.join(project, 'a.md'), 'a');
    symlinkSync(secrets, path.join(project, 'private'));
    return { root, project, secrets };
  }

  it('asks when a link inside the folder points outside it', () => {
    const { project, secrets } = layout();
    const read = classifyToolCall({
      toolName: 'Read',
      toolInput: { file_path: 'private/id_rsa' },
      projectDir: project,
    });
    expect(read).toMatchObject({
      kind: 'ask',
      action: 'read_outside_project',
      ruleKey: path.join(secrets, 'id_rsa'),
    });
    const grep = classifyToolCall({
      toolName: 'Grep',
      toolInput: { path: 'private' },
      projectDir: project,
    });
    expect(grep.kind).toBe('ask');
    const write = classifyToolCall({
      toolName: 'Write',
      toolInput: { file_path: 'private/new-key' },
      projectDir: project,
    });
    expect(write).toMatchObject({
      action: 'edit_outside_project',
      ruleKey: path.join(secrets, 'new-key'),
    });
    expect(
      classifyToolCall({ toolName: 'Read', toolInput: { file_path: 'a.md' }, projectDir: project })
        .kind,
    ).toBe('allow');
  });

  it('resolves relative and default paths against the hook cwd', () => {
    const { root, project } = layout();
    const elsewhere = classifyToolCall({
      toolName: 'Read',
      toolInput: { file_path: 'ssh/id_rsa' },
      projectDir: project,
      cwd: root,
    });
    expect(elsewhere.kind).toBe('ask');
    const defaultPath = classifyToolCall({
      toolName: 'Grep',
      toolInput: {},
      projectDir: project,
      cwd: root,
    });
    expect(defaultPath.kind).toBe('ask');
    const inside = classifyToolCall({
      toolName: 'Glob',
      toolInput: {},
      projectDir: project,
      cwd: project,
    });
    expect(inside.kind).toBe('allow');
  });
});

describe('Bash approval content', () => {
  it('shows the whole command, including anything past the short target', () => {
    const command = `echo ${'x'.repeat(600)} && rm -rf ~/important`;
    const v = classifyToolCall({
      toolName: 'Bash',
      toolInput: { command, description: 'print some xs' },
      projectDir: '/p',
    });
    expect(v.kind).toBe('ask');
    if (v.kind !== 'ask') return;
    expect(v.details).toContain(command);
    expect(v.details).toContain('rm -rf ~/important');
    expect(v.target).toMatch(/full command below/);
  });

  it('denies a command too long to show in full', () => {
    const v = classifyToolCall({
      toolName: 'Bash',
      toolInput: { command: `echo ${'x'.repeat(2500)}; rm -rf ~` },
      projectDir: '/p',
    });
    expect(v.kind).toBe('deny');
  });
});

describe('Claude version gate', () => {
  afterEach(() => __resetClaudeVersionCacheForTests());

  function fakeCli(body: string): string {
    const dir = mkdtempSync(path.join(tmpdir(), 'abc-cli-'));
    const bin = path.join(dir, 'fake-cli.sh');
    writeFileSync(bin, `#!/bin/sh\n${body}\n`);
    chmodSync(bin, 0o755);
    return bin;
  }

  it('parses and compares versions', () => {
    expect(parseClaudeVersion('2.1.325 (Claude Code)')).toEqual([2, 1, 325]);
    expect(parseClaudeVersion('nope')).toBeNull();
    expect(claudeVersionSupportsAsk([2, 1, 295])).toBe(true);
    expect(claudeVersionSupportsAsk([2, 2, 0])).toBe(true);
    expect(claudeVersionSupportsAsk([2, 1, 294])).toBe(false);
    expect(claudeVersionSupportsAsk([1, 9, 999])).toBe(false);
    expect(claudeVersionSupportsAsk(null)).toBe(false);
  });

  it('allows a CLI that honors onFailure and refuses older, broken, or missing ones', async () => {
    expect(
      await askBeforeCommandsClaudeRefusal(fakeCli('echo "2.1.325 (Claude Code)"'), process.env),
    ).toBeNull();
    expect(
      await askBeforeCommandsClaudeRefusal(fakeCli('echo "2.1.200 (Claude Code)"'), process.env),
    ).toMatch(/needs Claude Code 2\.1\.295 or later.*2\.1\.200/);
    expect(await askBeforeCommandsClaudeRefusal(fakeCli('exit 1'), process.env)).toMatch(
      /could not read the Claude Code version/,
    );
    expect(await askBeforeCommandsClaudeRefusal('/nonexistent/fake-cli', process.env)).toMatch(
      /could not read/,
    );
  });
});
