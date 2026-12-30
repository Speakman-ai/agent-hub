// Unified one-shot prompt spawner.
//
// Project analyze, heartbeats, crons, and memory reconciliation all
// historically called their own `spawn(claudeBin, …)` block with subtly
// different flag sets. That hardcoded Claude Code as the only engine
// for non-session prompts. Wraps the per-engine flag
// conventions so callers can do:
//
//     const result = await runOneShotPrompt({
//       engine,         // resolved by `engine-resolver.ts`
//       model,
//       prompt,
//       systemPrompt,   // optional — concatenated into prompt for engines without --system-prompt
//       cwd,
//       timeoutMs,
//       env,
//     });
//
// without caring which CLI is on the other end.
//
// Design notes:
//   - Argument shapes are aligned with `routes/sessions.ts::buildSummarizeSpawnArgs`
//     which already worked for all 4 engines. Cron/heartbeat keep their
//     "bypass permissions" Claude flags via the `claudePermissionMode`
//     option so we don't accidentally regress to a permission prompt
//     that hangs forever in --print mode.
//   - The "detailed" variant returns `{stdout, stderr, code}` for the
//     cron path which displays partial output on failure. The simple
//     variant rejects with a string when the process fails.
//   - We don't try to abstract stream-json output; analyze keeps that
//     concern in its own caller and only uses runOneShotPrompt for the
//     plain-text fallback path.
//   - With `spend` set, the CLI is asked for its usage and the run gets a row
//     in the spend ledger. The caller still gets the plain-mode text
//     (`one-shot-output.ts`), and the row is written after it has it.

import { spawn, type ChildProcess } from 'child_process';
import { existsSync } from 'fs';
import { StringDecoder } from 'string_decoder';
import { trackChild, killProcessGroup } from './process-groups.js';
import { claudePermissionModeForSpawn, disableNativeSkillToolArgs } from './claude-cli-args.js';
import { resolveCodexModelSelection } from './codex-model-selection.js';
import { appendCodexShellEnvironmentPolicyArgs } from './codex-exec-sandbox.js';
import { resolveGrokSpawnModel } from './config.js';
import type { AppConfig } from './types.js';
import { resolveCodexHomeForProbe } from './host-cli-home.js';
import { warmCursorAuthForHome } from './cursor-auth-warm.js';
import { cursorSandboxArgs } from './cursor-sandbox-args.js';
import type { SupportedEngine } from './engine-availability.js';
import { resolveMuseSpawnModel } from './muse-cli.js';
import { isolateCheckoutHome } from './child-env.js';
import { createPlainOutput } from './one-shot-output.js';
import { createRunMeter, recordRunSpend, type RunSpendTarget } from './project-run-spend.js';

export interface OneShotSpawnInput {
  engine: SupportedEngine;
  model: string;
  prompt: string;
  systemPrompt?: string;
  cwd: string;
  timeoutMs: number;
  /**
   * Spawn env. Callers pass the result of `buildSpawnEnv(config)`, with
   * any per-skill-credential merging already applied. We don't mutate it.
   */
  env: NodeJS.ProcessEnv;
  /**
   * For Claude only: the `--permission-mode` flag. Cron/heartbeat use
   * `bypassPermissions` to avoid an interactive prompt; analyze uses the
   * same. Defaults to `bypassPermissions` since one-shot non-interactive
   * prompts always need it.
   */
  claudePermissionMode?: 'bypassPermissions' | 'default';
  /**
   * Start with no tools at all, so the run can only answer in text. Used where
   * the prompt carries untrusted text and the run must not touch the
   * filesystem, shell or network. Only engines in NO_TOOLS_ENGINES support it;
   * any other engine makes `buildOneShotSpawnArgs` throw before a spawn.
   */
  noTools?: boolean;
  /**
   * The project this prompt is for. Its cost is then recorded in the spend
   * ledger. Leave it out only for a prompt that belongs to no project.
   */
  spend?: RunSpendTarget;
}

/**
 * Engines with a verified CLI mode that disables every tool. Fail closed: an
 * engine is refused for `noTools` unless it is listed here, so an engine added
 * later cannot silently run untrusted text with tools. Muse is not listed:
 * `muse exec` can turn off writes and the shell but has no flag that turns off
 * file reads.
 */
export const NO_TOOLS_ENGINES: readonly SupportedEngine[] = ['claude-code'];

export function engineSupportsNoTools(engine: string): boolean {
  return (NO_TOOLS_ENGINES as readonly string[]).includes(engine);
}

export class NoToolsUnsupportedError extends Error {
  constructor(readonly engine: string) {
    super(
      `Engine "${engine}" cannot run with all tools disabled; only ${NO_TOOLS_ENGINES.join(', ')} can.`,
    );
    this.name = 'NoToolsUnsupportedError';
  }
}

export interface OneShotDetailed {
  stdout: string;
  stderr: string;
  code: number | null;
  /** True when `timeoutMs` elapsed and the process was killed. */
  timedOut: boolean;
}

export interface RunOneShotOptions extends OneShotSpawnInput {
  /** When true, return `OneShotDetailed`; when false, return trimmed stdout. */
  detailed?: boolean;
}

/**
 * Build the per-engine `{bin, args}` for a one-shot prompt. Pure — no
 * spawn here so callers can introspect the args (the analyze stream
 * path needs `output-format stream-json`, which is added by the caller
 * before spawning).
 */
export function buildOneShotSpawnArgs(
  input: Omit<OneShotSpawnInput, 'env' | 'cwd' | 'timeoutMs'> & { env?: NodeJS.ProcessEnv },
  cfg: AppConfig,
): { bin: string; args: string[] } {
  const { engine, model, prompt, systemPrompt, claudePermissionMode, noTools, spend } = input;
  const trimmedModel = (model || '').trim();

  if (noTools && !engineSupportsNoTools(engine)) throw new NoToolsUnsupportedError(engine);

  if (engine === 'cursor-agent') {
    const args = ['--print', '--force', ...cursorSandboxArgs(cfg.cursorSandboxBypass)];
    // Not `json`: its text also holds what was said before the last tool call.
    if (spend) args.push('--output-format', 'stream-json');
    if (trimmedModel) args.push('--model', trimmedModel);
    // cursor-agent's hidden `--system-prompt` takes a file path, not text.
    args.push(systemPrompt ? `${systemPrompt}\n\n${prompt}` : prompt);
    return { bin: cfg.cursorBin, args };
  }

  if (engine === 'gemini-cli') {
    // Gemini CLI lacks `--system-prompt`; concatenate.
    const body = systemPrompt ? `${systemPrompt}\n\n${prompt}` : prompt;
    const args = ['-p', body];
    if (trimmedModel && trimmedModel !== 'auto') args.push('--model', trimmedModel);
    return { bin: cfg.geminiBin, args };
  }

  if (engine === 'grok-cli') {
    // Grok Build CLI has no `--system-prompt` flag — concatenate into the body
    // like Gemini. `--always-approve` skips interactive approvals so a headless
    // one-shot can't hang; `--no-auto-update` skips background update checks.
    //
    // Without `spend`, output format is intentionally LEFT AT THE DEFAULT
    // (`plain`), NOT `streaming-json`. This is the plain-text one-shot path:
    // `runOneShotPrompt` returns the child's raw stdout and never runs it through
    // `createStreamParser` / `normalizeGrok`. Passing `--output-format
    // streaming-json` here would make the returned "answer" a stream of raw
    // JSON-RPC `session/update` lines instead of human text — the same reason
    // the Gemini one-shot branch above stays on plain `-p` output. Only the
    // interactive chat (chat.ts) and Design (design-multi-engine.ts) paths,
    // which DO feed stdout through the parser, request streaming-json.
    const body = systemPrompt ? `${systemPrompt}\n\n${prompt}` : prompt;
    const args = ['-p', body, '--no-auto-update', '--always-approve'];
    if (spend) args.push('--output-format', 'streaming-json');
    const grokModel = resolveGrokSpawnModel(trimmedModel, cfg);
    if (grokModel) args.push('--model', grokModel);
    return { bin: cfg.grokBin, args };
  }

  if (engine === 'muse-code') {
    // Plain `muse exec` prints only the final reply on stdout, which is what
    // the one-shot callers return. Read-only tools like the Codex branch, no
    // persisted session, and never block on a user-input request.
    const body = systemPrompt ? `${systemPrompt}\n\n${prompt}` : prompt;
    const args = [
      'exec',
      '--trust-workspace',
      '--disable-write',
      '--disable-shell',
      '--no-session-log',
      '--user-input-auto-resolve',
    ];
    const museModel = resolveMuseSpawnModel(trimmedModel, cfg);
    if (museModel) args.push('--model', museModel);
    args.push(body);
    return { bin: cfg.museBin, args };
  }

  if (engine === 'codex-cli') {
    // No --system-prompt; concatenate. `--skip-git-repo-check` lets us
    // run from any cwd; `--sandbox read-only` is conservative for
    // memory/analyze paths. Crons need write access — they pass their
    // own variant when needed (today none do; future work).
    const body = systemPrompt ? `${systemPrompt}\n\n${prompt}` : prompt;
    const args: string[] = ['exec', '--json', '--skip-git-repo-check', '--sandbox', 'read-only'];
    // Codex ChatGPT-OAuth mode rejects most --model values; only pass
    // through models on the curated allowlist.
    const spawnEnv = input.env ?? process.env;
    const codexHome = resolveCodexHomeForProbe(spawnEnv, cfg.dataDir);
    if (trimmedModel && resolveCodexModelSelection(trimmedModel, spawnEnv, codexHome).passModel) {
      args.push('--model', trimmedModel);
    }
    // `?.trim()` guards against an in-memory PATCH config value that wasn't
    // run through the load-time normalizer in `config.ts`. Must come BEFORE
    // the positional body push below.
    const codexProfile = cfg.codexProfile?.trim();
    if (codexProfile) {
      args.push('--profile', codexProfile);
    }
    appendCodexShellEnvironmentPolicyArgs(args, input.env);
    args.push(body);
    return { bin: cfg.codexBin, args };
  }

  // claude-code (default).
  const args: string[] = ['--print'];
  args.push(
    '--permission-mode',
    claudePermissionModeForSpawn(claudePermissionMode ?? 'bypassPermissions'),
  );
  if (spend) args.push('--output-format', 'json');
  if (trimmedModel) args.push('--model', trimmedModel);
  if (systemPrompt) args.push('--system-prompt', systemPrompt);
  // Variadic like --disallowed-tools; the next flag ends it. `--tools` only
  // covers built-in tools, so MCP servers from user or project config are
  // dropped too.
  if (noTools) args.push('--tools', '', '--strict-mcp-config');
  args.push(...disableNativeSkillToolArgs());
  // `--` terminates option parsing so the variadic `--disallowed-tools`
  // doesn't swallow the trailing positional prompt (Claude CLI 2.x).
  args.push('--', prompt);
  return { bin: cfg.claudeBin, args };
}

/**
 * Reduce `codex exec --json` stdout to what a plain-text one-shot caller
 * expects: the completed `agent_message` text, with `turn.failed` / `error`
 * messages moved to `errors` so failover can still classify quota or auth
 * failures. Stdout with no recognizable Codex events comes back unchanged.
 */
export function extractCodexExecOutput(stdout: string): { text: string; errors: string[] } {
  const messages: string[] = [];
  const errors: string[] = [];
  const passthrough: string[] = [];
  let sawEvent = false;
  for (const line of stdout.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let ev: Record<string, unknown> | null = null;
    if (trimmed.startsWith('{')) {
      try {
        const parsed: unknown = JSON.parse(trimmed);
        if (
          parsed &&
          typeof parsed === 'object' &&
          typeof (parsed as { type?: unknown }).type === 'string'
        ) {
          ev = parsed as Record<string, unknown>;
        }
      } catch {
        ev = null;
      }
    }
    if (!ev) {
      passthrough.push(line);
      continue;
    }
    sawEvent = true;
    const item = (ev.item ?? {}) as Record<string, unknown>;
    if (ev.type === 'item.completed' && item.type === 'agent_message') {
      if (typeof item.text === 'string' && item.text.trim()) messages.push(item.text);
    } else if (ev.type === 'item.completed' && item.type === 'error') {
      if (typeof item.message === 'string') errors.push(item.message);
    } else if (ev.type === 'turn.failed') {
      const err = (ev.error ?? {}) as Record<string, unknown>;
      if (typeof err.message === 'string') errors.push(err.message);
    } else if (ev.type === 'error') {
      if (typeof ev.message === 'string') errors.push(ev.message);
    }
  }
  if (!sawEvent) return { text: stdout.trim(), errors: [] };
  // Codex can emit interim agent messages before the final answer; the last
  // one is the reply.
  const text = messages.length
    ? messages[messages.length - 1].trim()
    : passthrough.join('\n').trim();
  return { text, errors };
}

function normalizeOneShotOutput(
  engine: SupportedEngine,
  stdout: string,
  stderr: string,
): { stdout: string; stderr: string } {
  if (engine !== 'codex-cli') return { stdout: stdout.trim(), stderr: stderr.trim() };
  const { text, errors } = extractCodexExecOutput(stdout);
  return {
    stdout: text,
    stderr: [stderr.trim(), ...errors].filter(Boolean).join('\n'),
  };
}

/**
 * Spawn the resolved engine, wait for completion, and return either a
 * trimmed string (default) or a `{stdout, stderr, code, timedOut}`
 * record. Mirrors the historical `runClaude(...)` overloads so callers
 * can swap with minimal diff.
 */
export function runOneShotPrompt(
  input: RunOneShotOptions & { detailed: true },
  cfg: AppConfig,
): Promise<OneShotDetailed>;
export function runOneShotPrompt(input: RunOneShotOptions, cfg: AppConfig): Promise<string>;
export async function runOneShotPrompt(
  input: RunOneShotOptions,
  cfg: AppConfig,
): Promise<string | OneShotDetailed> {
  if (input.noTools && !engineSupportsNoTools(input.engine)) {
    throw new NoToolsUnsupportedError(input.engine);
  }
  // Cursor renews its OAuth token only as a side effect of `cursor-agent
  // status`, never on the `--print` path below. Warm it under the spawn env's
  // pinned HOME so an expired-but-refreshable login self-heals instead of
  // burning a failover hop. Never throws.
  if (input.engine === 'cursor-agent') {
    await warmCursorAuthForHome({ cursorBin: cfg.cursorBin, home: input.env?.HOME });
  }
  return new Promise((resolve, reject) => {
    if (!existsSync(input.cwd)) {
      return reject(
        new Error(
          `Working directory does not exist: "${input.cwd}" — update the cwd in agent/cron settings`,
        ),
      );
    }

    const { bin, args } = buildOneShotSpawnArgs(input, cfg);

    if (!bin || !existsSync(bin)) {
      return reject(
        new Error(
          `Binary for engine "${input.engine}" not found at "${bin || '(unset)'}". Install the CLI or update Settings.`,
        ),
      );
    }

    let stdout = '';
    let stderr = '';
    let timedOut = false;

    const { spend } = input;
    const plain = spend ? createPlainOutput(input.engine) : null;
    const meter =
      spend && (plain || input.engine === 'codex-cli') ? createRunMeter(input.engine) : null;
    const decoder = new StringDecoder('utf8');
    let partialLine = '';
    /** Replaces stdout with what plain mode would have printed. */
    const readStructured = (text: string) => {
      meter?.feed(text);
      if (!plain) return;
      const lines = (partialLine + text).split('\n');
      partialLine = lines.pop() ?? '';
      for (const line of lines) plain.line(line);
      stdout = plain.stdout();
    };
    const plainStderr = () => (plain?.stderr() ?? '') + stderr;

    const env: NodeJS.ProcessEnv = { ...(input.env ?? process.env) };
    isolateCheckoutHome(env, input.cwd);
    const proc: ChildProcess = spawn(bin, args, {
      cwd: input.cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
    });
    trackChild(proc);

    const recordSpend = (answered: boolean) => {
      if (!spend) return;
      const usage = meter?.end() ?? { events: [], worked: false };
      recordRunSpend(spend, { engine: input.engine, model: input.model }, usage, answered);
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killProcessGroup(proc, 'SIGTERM');
      const minutes = Math.round(input.timeoutMs / 60000);
      if (input.detailed) {
        reject(
          Object.assign(new Error(`Timed out after ${minutes} minutes`), {
            stdout,
            stderr: plainStderr(),
            engine: input.engine,
          }),
        );
      } else {
        reject(new Error(`Timed out after ${minutes} minutes`));
      }
    }, input.timeoutMs);

    proc.stdout!.on('data', (chunk: Buffer) => {
      if (!plain) stdout += chunk.toString();
      if (spend) readStructured(decoder.write(chunk));
    });
    proc.stderr!.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });

    proc.on('close', (code: number | null) => {
      clearTimeout(timer);
      if (timedOut) {
        recordSpend(true); // already rejected
        return;
      }
      if (spend) {
        const tail = decoder.end();
        if (partialLine || tail) readStructured(`${tail}\n`);
      }
      const out = normalizeOneShotOutput(input.engine, stdout, plainStderr());
      if (input.detailed) {
        resolve({ stdout: out.stdout, stderr: out.stderr, code, timedOut: false });
      } else if (code !== 0 && !out.stdout) {
        const err = new Error(out.stderr || `Exited with code ${code}`);
        (err as Error & { engine?: string }).engine = input.engine;
        reject(err);
      } else {
        resolve(out.stdout || out.stderr || '(empty response)');
      }
      // After the caller has its answer, so recording cannot delay or fail it.
      recordSpend(code === 0 || out.stdout !== '');
    });

    proc.on('error', (err: Error) => {
      clearTimeout(timer);
      (err as Error & { engine?: string }).engine = input.engine;
      reject(err);
    });
  });
}
