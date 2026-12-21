// Tests for the unified one-shot spawn helper. We exercise the
// pure-function arg builder for each engine; the actual `spawn()` flow
// is covered indirectly by the existing summarize tests. The arg
// builder is what could silently regress when adding a new engine, so
// it's the highest-value layer to lock down.

import { describe, it, expect, afterEach, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { spawn, type ChildProcess } from 'child_process';
import { EventEmitter } from 'events';
import { PassThrough } from 'stream';
import {
  buildOneShotSpawnArgs,
  extractCodexExecOutput,
  NoToolsUnsupportedError,
  runOneShotPrompt,
} from './one-shot-spawn.js';

vi.mock('child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('child_process')>()),
  spawn: vi.fn(() => {
    throw new Error('spawn must not be called');
  }),
}));
import type { AppConfig } from './types.js';

const CFG: AppConfig = {
  claudeBin: '/bin/claude',
  cursorBin: '/bin/cursor-agent',
  geminiBin: '/bin/gemini',
  codexBin: '/bin/codex',
  grokBin: '/bin/grok',
  museBin: '/bin/muse',
} as AppConfig;

const tempHomes: string[] = [];

afterEach(() => {
  for (const home of tempHomes.splice(0)) rmSync(home, { recursive: true, force: true });
});

function writeCodexHomeWithModels(home: string, models: string[]): void {
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, 'auth.json'), JSON.stringify({ auth_mode: 'chatgpt' }));
  writeFileSync(
    join(home, 'models_cache.json'),
    JSON.stringify({ client_version: '0.144.3', models: models.map((slug) => ({ slug })) }),
  );
}

function codexHomeWithModels(models: string[]): string {
  const home = mkdtempSync(join(tmpdir(), 'agent-hub-codex-models-'));
  writeCodexHomeWithModels(home, models);
  tempHomes.push(home);
  return home;
}

describe('buildOneShotSpawnArgs — claude-code', () => {
  it('emits --print + permission mode + model + system + prompt with -- terminator', () => {
    const out = buildOneShotSpawnArgs(
      {
        engine: 'claude-code',
        model: 'claude-sonnet-4-5',
        prompt: 'do the thing',
        systemPrompt: 'be helpful',
      },
      CFG,
    );
    expect(out.bin).toBe('/bin/claude');
    expect(out.args[0]).toBe('--print');
    expect(out.args).toContain('--permission-mode');
    expect(out.args).toContain('bypassPermissions');
    expect(out.args).toContain('--model');
    expect(out.args).toContain('claude-sonnet-4-5');
    expect(out.args).toContain('--system-prompt');
    expect(out.args).toContain('be helpful');
    // The `--` terminator must precede the prompt so the variadic
    // --disallowed-tools doesn't swallow it.
    const dashIdx = out.args.indexOf('--');
    expect(dashIdx).toBeGreaterThan(0);
    expect(out.args[dashIdx + 1]).toBe('do the thing');
  });

  it('omits --model when no model is provided', () => {
    const out = buildOneShotSpawnArgs({ engine: 'claude-code', model: '', prompt: 'p' }, CFG);
    expect(out.args).not.toContain('--model');
  });

  it('noTools disables every built-in tool and keeps the prompt positional', () => {
    const out = buildOneShotSpawnArgs(
      { engine: 'claude-code', model: '', prompt: 'p', noTools: true },
      CFG,
    );
    const toolsIdx = out.args.indexOf('--tools');
    expect(toolsIdx).toBeGreaterThan(-1);
    expect(out.args[toolsIdx + 1]).toBe('');
    expect(out.args[toolsIdx + 2]?.startsWith('--')).toBe(true);
    expect(out.args.slice(-2)).toEqual(['--', 'p']);
    expect(
      buildOneShotSpawnArgs({ engine: 'claude-code', model: '', prompt: 'p' }, CFG).args,
    ).not.toContain('--tools');
  });
});

describe('buildOneShotSpawnArgs — cursor-agent', () => {
  it('emits --print --force --model and the prompt as a positional', () => {
    const out = buildOneShotSpawnArgs(
      { engine: 'cursor-agent', model: 'auto', prompt: 'do it' },
      CFG,
    );
    expect(out.bin).toBe('/bin/cursor-agent');
    expect(out.args).toContain('--print');
    expect(out.args).toContain('--force');
    expect(out.args).toContain('--model');
    expect(out.args).toContain('auto');
    expect(out.args[out.args.length - 1]).toBe('do it');
  });

  // cursor-agent 2026.10.01 reads `--system-prompt <value>` as a file path,
  // so inline text fails with "--system-prompt file not found".
  it('concatenates the system prompt into the body instead of --system-prompt', () => {
    const out = buildOneShotSpawnArgs(
      { engine: 'cursor-agent', model: 'auto', prompt: 'p', systemPrompt: 's' },
      CFG,
    );
    expect(out.args).not.toContain('--system-prompt');
    expect(out.args[out.args.length - 1]).toBe('s\n\np');
  });
});

describe('buildOneShotSpawnArgs — gemini-cli', () => {
  it('concatenates system + prompt because gemini lacks --system-prompt', () => {
    const out = buildOneShotSpawnArgs(
      { engine: 'gemini-cli', model: 'gemini-2.0-flash', prompt: 'P', systemPrompt: 'S' },
      CFG,
    );
    expect(out.bin).toBe('/bin/gemini');
    expect(out.args[0]).toBe('-p');
    expect(out.args[1]).toBe('S\n\nP');
    expect(out.args).toContain('--model');
    expect(out.args).toContain('gemini-2.0-flash');
  });

  it('omits --model when model is "auto"', () => {
    const out = buildOneShotSpawnArgs({ engine: 'gemini-cli', model: 'auto', prompt: 'P' }, CFG);
    expect(out.args).not.toContain('--model');
  });
});

describe('buildOneShotSpawnArgs — grok-cli', () => {
  it('concatenates system + prompt and sets headless flags', () => {
    const out = buildOneShotSpawnArgs(
      { engine: 'grok-cli', model: 'grok-composer-2.5-fast', prompt: 'P', systemPrompt: 'S' },
      CFG,
    );
    expect(out.bin).toBe('/bin/grok');
    expect(out.args[0]).toBe('-p');
    expect(out.args[1]).toBe('S\n\nP');
    expect(out.args).toContain('--no-auto-update');
    expect(out.args).toContain('--always-approve');
    expect(out.args).toContain('--model');
    expect(out.args).toContain('grok-composer-2.5-fast');
  });

  it('omits --model when no model is provided', () => {
    const out = buildOneShotSpawnArgs({ engine: 'grok-cli', model: '', prompt: 'P' }, CFG);
    expect(out.args).not.toContain('--model');
    expect(out.args[1]).toBe('P');
  });

  it('maps retired grok-build-0.1 to grok-build when allowlist is configured', () => {
    const cfg = {
      ...CFG,
      engineValidModels: { 'grok-cli': ['grok-build', 'grok-composer-2.5-fast'] },
      engineDefaultModels: { 'grok-cli': 'grok-composer-2.5-fast' },
    } as AppConfig;
    const out = buildOneShotSpawnArgs(
      { engine: 'grok-cli', model: 'grok-build-0.1', prompt: 'P' },
      cfg,
    );
    expect(out.args).toContain('--model');
    expect(out.args).toContain('grok-build');
  });
});

describe('buildOneShotSpawnArgs — muse-code', () => {
  it('runs a read-only plain-text exec with the prompt last', () => {
    const out = buildOneShotSpawnArgs(
      { engine: 'muse-code', model: 'muse-spark-1.2', prompt: 'P', systemPrompt: 'S' },
      CFG,
    );
    expect(out.bin).toBe('/bin/muse');
    expect(out.args[0]).toBe('exec');
    expect(out.args).not.toContain('--json');
    expect(out.args).not.toContain('--yolo');
    expect(out.args).toEqual(
      expect.arrayContaining(['--disable-write', '--disable-shell', '--no-session-log']),
    );
    expect(out.args[out.args.indexOf('--model') + 1]).toBe('muse-spark-1.2');
    expect(out.args.at(-1)).toBe('S\n\nP');
  });

  it('never falls through to the Claude CLI', () => {
    const out = buildOneShotSpawnArgs(
      { engine: 'muse-code', model: 'muse-spark-1.3', prompt: 'P' },
      CFG,
    );
    expect(out.bin).not.toBe('/bin/claude');
    expect(out.args).not.toContain('--print');
  });
});

describe('buildOneShotSpawnArgs — codex-cli', () => {
  it('passes the GPT-6.2 Sol model when the installed CLI advertises it', () => {
    const home = codexHomeWithModels(['gpt-6.2-sol']);
    const out = buildOneShotSpawnArgs(
      { engine: 'codex-cli', model: 'gpt-6.2-sol', prompt: 'P', env: { CODEX_HOME: home } },
      CFG,
    );
    expect(out.args).toContain('--model');
    expect(out.args).toContain('gpt-6.2-sol');
  });

  it('drops the GPT-6.2 Sol model when the installed CLI does not advertise it', () => {
    const home = codexHomeWithModels(['gpt-6-sol']);
    const out = buildOneShotSpawnArgs(
      { engine: 'codex-cli', model: 'gpt-6.2-sol', prompt: 'P', env: { CODEX_HOME: home } },
      CFG,
    );
    expect(out.args).not.toContain('--model');
    expect(out.args).not.toContain('gpt-6.2-sol');
  });

  it('uses the resolved data-dir Codex home for both auth and capability probes', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'agent-hub-codex-data-'));
    tempHomes.push(dataDir);
    const codexHome = join(dataDir, 'host-creds', 'home', '.codex');
    writeCodexHomeWithModels(codexHome, ['gpt-6.2-sol']);
    const out = buildOneShotSpawnArgs(
      { engine: 'codex-cli', model: 'gpt-6.2-sol', prompt: 'P', env: {} },
      { ...CFG, dataDir } as AppConfig,
    );
    expect(out.args).toContain('--model');
    expect(out.args).toContain('gpt-6.2-sol');
  });

  it('emits exec --json --skip-git-repo-check --sandbox read-only and the body', () => {
    const out = buildOneShotSpawnArgs(
      {
        engine: 'codex-cli',
        model: '',
        prompt: 'P',
        systemPrompt: 'S',
        env: {
          HOME: '/tmp/agent-hub-home',
          PATH: '/app/server/default-skills/agent-hub/scripts:/usr/bin',
          AGENT_HUB_SKILLS_DIR: '/app/server/default-skills/agent-hub',
        },
      },
      CFG,
    );
    expect(out.bin).toBe('/bin/codex');
    expect(out.args.slice(0, 5)).toEqual([
      'exec',
      '--json',
      '--skip-git-repo-check',
      '--sandbox',
      'read-only',
    ]);
    // Body is the last positional and includes the system prompt.
    expect(out.args[out.args.length - 1]).toBe('S\n\nP');
    expect(out.args).toContain(
      'shell_environment_policy.set.PATH="/app/server/default-skills/agent-hub/scripts:/usr/bin"',
    );
  });

  it('appends --profile when cfg.codexProfile is set', () => {
    const cfgWithProfile = { ...CFG, codexProfile: 'oneshot-profile' } as AppConfig;
    const out = buildOneShotSpawnArgs(
      { engine: 'codex-cli', model: '', prompt: 'P', systemPrompt: 'S' },
      cfgWithProfile,
    );
    const idx = out.args.indexOf('--profile');
    expect(idx).toBeGreaterThanOrEqual(0);
    expect(out.args[idx + 1]).toBe('oneshot-profile');
    // Must precede the prompt body (last positional).
    expect(idx).toBeLessThan(out.args.length - 1);
  });

  it('omits --profile when cfg.codexProfile is null/empty/whitespace', () => {
    // Belt-and-braces: covers null, undefined, AND whitespace-only values that
    // could slip through a future PATCH config path.
    for (const profile of [null, undefined, '', '   ', '\t']) {
      const cfg = { ...CFG, codexProfile: profile } as AppConfig;
      const out = buildOneShotSpawnArgs(
        { engine: 'codex-cli', model: '', prompt: 'P', systemPrompt: 'S' },
        cfg,
      );
      expect(out.args).not.toContain('--profile');
    }
  });

  it('trims surrounding whitespace from cfg.codexProfile', () => {
    const cfg = { ...CFG, codexProfile: '  oneshot-profile  ' } as AppConfig;
    const out = buildOneShotSpawnArgs(
      { engine: 'codex-cli', model: '', prompt: 'P', systemPrompt: 'S' },
      cfg,
    );
    const idx = out.args.indexOf('--profile');
    expect(idx).toBeGreaterThanOrEqual(0);
    expect(out.args[idx + 1]).toBe('oneshot-profile');
  });
});

describe('noTools fails closed', () => {
  const refused = ['muse-code', 'codex-cli', 'grok-cli', 'cursor-agent', 'gemini-cli'] as const;

  it.each(refused)('buildOneShotSpawnArgs throws for %s', (engine) => {
    expect(() =>
      buildOneShotSpawnArgs({ engine, model: '', prompt: 'p', noTools: true }, CFG),
    ).toThrow(NoToolsUnsupportedError);
  });

  it('refuses an engine it does not know', () => {
    expect(() =>
      buildOneShotSpawnArgs(
        { engine: 'new-engine' as never, model: '', prompt: 'p', noTools: true },
        CFG,
      ),
    ).toThrow(NoToolsUnsupportedError);
  });

  it.each(refused)('runOneShotPrompt rejects for %s without spawning', async (engine) => {
    await expect(
      runOneShotPrompt(
        { engine, model: '', prompt: 'p', cwd: tmpdir(), timeoutMs: 1000, env: {}, noTools: true },
        CFG,
      ),
    ).rejects.toThrow(NoToolsUnsupportedError);
    expect(spawn).not.toHaveBeenCalled();
  });

  it('still builds the other engines when noTools is not set', () => {
    for (const engine of refused) {
      expect(() => buildOneShotSpawnArgs({ engine, model: '', prompt: 'p' }, CFG)).not.toThrow();
    }
  });
});

// The stream a release digest email shipped verbatim after the run failed
// over from Claude to Codex.
const DIGEST_STREAM = [
  '{"type":"thread.started","thread_id":"thread-1"}',
  '{"type":"turn.started"}',
  JSON.stringify({
    type: 'item.completed',
    item: {
      id: 'item_0',
      type: 'agent_message',
      text: 'Hi Acme team,\n\n**V7 DGN support:** Attach DGN files.',
    },
  }),
  '{"type":"turn.completed","usage":{"input_tokens":17483,"output_tokens":176}}',
].join('\n');

describe('extractCodexExecOutput', () => {
  it('returns only the agent message text from a codex exec --json stream', () => {
    const out = extractCodexExecOutput(DIGEST_STREAM);
    expect(out.text).toBe('Hi Acme team,\n\n**V7 DGN support:** Attach DGN files.');
    expect(out.errors).toEqual([]);
  });

  it('keeps the last agent message when Codex sends interim ones', () => {
    const stream = [
      '{"type":"item.completed","item":{"type":"agent_message","text":"Working on it"}}',
      '{"type":"item.completed","item":{"type":"reasoning","text":"thinking"}}',
      '{"type":"item.completed","item":{"type":"agent_message","text":"Final answer"}}',
    ].join('\n');
    expect(extractCodexExecOutput(stream).text).toBe('Final answer');
  });

  it('collects turn and stream errors so failover can classify them', () => {
    const stream = [
      '{"type":"thread.started","thread_id":"t"}',
      '{"type":"error","message":"You have hit your usage limit"}',
      '{"type":"turn.failed","error":{"message":"usage limit reached"}}',
    ].join('\n');
    const out = extractCodexExecOutput(stream);
    expect(out.text).toBe('');
    expect(out.errors).toEqual(['You have hit your usage limit', 'usage limit reached']);
  });

  it('passes plain text through unchanged', () => {
    expect(extractCodexExecOutput('  just text\n')).toEqual({ text: 'just text', errors: [] });
  });
});

describe('runOneShotPrompt codex-cli output', () => {
  function fakeProc(stdout: string, code: number): ChildProcess {
    const proc = new EventEmitter() as ChildProcess;
    const out = new PassThrough();
    const err = new PassThrough();
    Object.assign(proc, { stdout: out, stderr: err, pid: undefined });
    setImmediate(() => {
      out.write(stdout);
      out.end();
      err.end();
      proc.emit('close', code);
    });
    return proc;
  }

  const cfg = { ...CFG, codexBin: process.execPath, dataDir: tmpdir() } as AppConfig;

  it('returns the digest text, not the raw event stream', async () => {
    vi.mocked(spawn).mockImplementationOnce(() => fakeProc(DIGEST_STREAM, 0));
    const result = await runOneShotPrompt(
      {
        engine: 'codex-cli',
        model: '',
        prompt: 'P',
        cwd: tmpdir(),
        timeoutMs: 10_000,
        env: {},
        detailed: true,
      },
      cfg,
    );
    expect(result.stdout).toBe('Hi Acme team,\n\n**V7 DGN support:** Attach DGN files.');
    expect(result.stdout).not.toContain('thread.started');
  });

  it('rejects with the Codex error when the turn failed with no reply', async () => {
    vi.mocked(spawn).mockImplementationOnce(() =>
      fakeProc('{"type":"turn.failed","error":{"message":"usage limit reached"}}\n', 1),
    );
    await expect(
      runOneShotPrompt(
        { engine: 'codex-cli', model: '', prompt: 'P', cwd: tmpdir(), timeoutMs: 10_000, env: {} },
        cfg,
      ),
    ).rejects.toThrow('usage limit reached');
  });
});
