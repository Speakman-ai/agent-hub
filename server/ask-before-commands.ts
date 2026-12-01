/**
 * "Ask before commands" for local work-in-place projects.
 *
 * Local sessions normally run Claude with `bypassPermissions`. With the
 * project toggle on, Claude instead runs in `default` permission mode with a
 * PreToolUse hook. The hook posts each tool call to
 * `POST /api/sessions/:sessionId/tool-approval`, which either allows it at
 * once (reads inside the project folder, bookkeeping tools, a saved Always
 * allow rule) or raises a chat approval card and waits for the answer.
 *
 * Fail closed everywhere. By default Claude Code lets a tool call through
 * when a hook cannot start, times out, or exits with a code other than 0 or
 * 2, so:
 *   - the hook sets `onFailure: "block"`, and a Claude Code older than the
 *     release that honors it is refused (`askBeforeCommandsClaudeRefusal`);
 *   - the script exits 2 (block) on anything but an explicit allow or deny
 *     from the Hub: curl failure, non-2xx, unreachable Hub, empty body;
 *   - curl's own `--max-time` ends before the hook `timeout`, so the script
 *     always gets to answer;
 *   - `default` permission mode in `--print` denies any call nothing
 *     approved, which covers the hook never running at all.
 *
 * Nothing is written into the user's folder: the settings file and script
 * live under the Hub data dir and reach Claude through `--settings`.
 *
 * Only Claude Code supports this. Cursor, Codex and Gemini have no hook that
 * can route an approval to chat, so their turns are refused while the toggle
 * is on rather than run with full access.
 */
import { execFile } from 'child_process';
import { mkdirSync, realpathSync, writeFileSync } from 'fs';
import { promisify } from 'util';
import { APPROVAL_DETAILS_MAX_CHARS } from './approval-requests.js';
import path from 'path';
import { projectWorksInPlace, sessionWorksInPlace } from './project-mode.js';
import type { ClaudePermissionMode } from './claude-cli-args.js';
import type { Project } from './types.js';

const execFileAsync = promisify(execFile);

export const ASK_BEFORE_COMMANDS_ENGINES = ['claude-code'] as const;

/** First Claude Code release that honors `onFailure: "block"` on hooks. */
export const MIN_CLAUDE_VERSION_FOR_ASK: readonly [number, number, number] = [2, 1, 295];

/** `2.1.325 (Claude Code)` → [2, 1, 325]; null when there is no version. */
export function parseClaudeVersion(output: string): [number, number, number] | null {
  const m = /(\d+)\.(\d+)\.(\d+)/.exec(output);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

export function claudeVersionSupportsAsk(v: readonly [number, number, number] | null): boolean {
  if (!v) return false;
  for (let i = 0; i < 3; i++) {
    if (v[i]! !== MIN_CLAUDE_VERSION_FOR_ASK[i]!) return v[i]! > MIN_CLAUDE_VERSION_FOR_ASK[i]!;
  }
  return true;
}

const supportedBins = new Set<string>();

/**
 * Null when `claudeBin` honors `onFailure: "block"`, else the reason to
 * refuse the turn. Without that field a hook that never answers lets the
 * call through, so an older or unreadable CLI is refused, never run.
 * Only a passing answer is cached, so an upgrade is picked up at once.
 */
export async function askBeforeCommandsClaudeRefusal(
  claudeBin: string,
  env: NodeJS.ProcessEnv,
): Promise<string | null> {
  if (supportedBins.has(claudeBin)) return null;
  let output = '';
  try {
    output = (await execFileAsync(claudeBin, ['--version'], { env, timeout: 15_000 })).stdout;
  } catch {
    output = '';
  }
  const version = parseClaudeVersion(output);
  if (claudeVersionSupportsAsk(version)) {
    supportedBins.add(claudeBin);
    return null;
  }
  const min = MIN_CLAUDE_VERSION_FOR_ASK.join('.');
  return version
    ? `Ask before commands needs Claude Code ${min} or later to block tool calls safely, and this machine has ${version.join('.')}. Update Claude Code, or turn Ask before commands off in project settings.`
    : `Ask before commands could not read the Claude Code version, so it cannot confirm tool calls are blocked safely. Check that Claude Code ${min} or later is installed, or turn Ask before commands off in project settings.`;
}

/** Test-only. */
export function __resetClaudeVersionCacheForTests(): void {
  supportedBins.clear();
}

/** How long a command approval waits for a human before it is denied. */
export const COMMAND_APPROVAL_TIMEOUT_MS = 30 * 60 * 1000;
/** curl gives up a minute after the Hub would have timed the approval out. */
export const HOOK_CURL_MAX_SECONDS = COMMAND_APPROVAL_TIMEOUT_MS / 1000 + 60;
/** Claude's per-hook timeout (seconds), well past curl's deadline. */
export const HOOK_TIMEOUT_SECONDS = HOOK_CURL_MAX_SECONDS + 240;

export function projectAsksBeforeCommands(project: Project | null | undefined): boolean {
  return projectWorksInPlace(project) && project?.askBeforeCommands === true;
}

/** True when this session's tool calls need a human's yes. */
export function sessionAsksBeforeCommands(
  project: Project | null | undefined,
  session: Parameters<typeof sessionWorksInPlace>[1],
): boolean {
  return project?.askBeforeCommands === true && sessionWorksInPlace(project, session);
}

export function engineSupportsAskBeforeCommands(engine: string): boolean {
  return (ASK_BEFORE_COMMANDS_ENGINES as readonly string[]).includes(engine);
}

export function askBeforeCommandsUnsupportedMessage(engine: string): string {
  return (
    `Ask before commands is on for this project, and ${engine} cannot route tool approvals to chat. ` +
    'Switch this session to Claude Code, or turn Ask before commands off in project settings.'
  );
}

/** Tools that read or plan and never touch anything outside the project folder. */
const PATH_READ_TOOLS: Record<string, string[]> = {
  Read: ['file_path'],
  Glob: ['path'],
  Grep: ['path'],
  LS: ['path'],
  NotebookRead: ['notebook_path'],
};

/** Tools with no side effects of their own; tools they lead to still hit the hook. */
const ALWAYS_ALLOWED_TOOLS = new Set([
  'TodoWrite',
  'TodoRead',
  'Task',
  'Agent',
  'ExitPlanMode',
  'EnterPlanMode',
  'BashOutput',
  'KillShell',
  'KillBash',
  'ListMcpResourcesTool',
]);

const EDIT_TOOLS: Record<string, string> = {
  Write: 'file_path',
  Edit: 'file_path',
  MultiEdit: 'file_path',
  NotebookEdit: 'notebook_path',
};

export type ToolCallVerdict =
  | { kind: 'allow'; reason: string }
  | { kind: 'deny'; reason: string }
  | {
      kind: 'ask';
      /** Approval card verb. */
      action: string;
      target: string;
      details: string;
      /** What Always allow remembers; null when this call cannot be remembered. */
      ruleKey: string | null;
    };

function insideDir(dir: string, p: string): boolean {
  const rel = path.relative(dir, p);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * Where `p` really points: symlinks resolved. A path that does not exist yet
 * (a file about to be written) resolves through its nearest existing
 * ancestor. Null when that cannot be done, so the caller asks.
 */
export function realPathOrNull(p: string): string | null {
  let current = path.resolve(p);
  const rest: string[] = [];
  for (;;) {
    try {
      return path.join(realpathSync(current), ...rest.reverse());
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return null;
      const parent = path.dirname(current);
      if (parent === current) return null;
      rest.push(path.basename(current));
      current = parent;
    }
  }
}

/**
 * A tool's path argument, resolved the way the tool will see it: relative
 * paths against the hook's cwd, a missing path meaning the cwd itself.
 */
function toolPath(baseDir: string, raw: unknown): string {
  if (typeof raw !== 'string' || !raw.trim()) return baseDir;
  return path.resolve(baseDir, raw.trim());
}

/** True only when `p` provably stays inside the project after symlinks. */
function provablyInside(realProjectDir: string | null, p: string): boolean {
  if (!realProjectDir) return false;
  const real = realPathOrNull(p);
  return real !== null && insideDir(realProjectDir, real);
}

/**
 * Shell syntax that chains, substitutes or redirects. A command using any of
 * it is still allowed once, but Always allow is not offered: a remembered
 * `git status; rm -rf ~` would otherwise allow the second half forever.
 */
const COMPOUND_SHELL = /[;&|<>`\n\r]|\$\(|\$\{/;

/**
 * What Always allow remembers for a Bash call: the program plus its
 * subcommand when there is one (`npm test`, `git status`, `ls`). Later calls
 * match when they start with the same words. Null for compound commands and
 * for env-prefixed or path-qualified programs, which are too easy to bend.
 */
export function bashRuleKey(command: unknown): string | null {
  if (typeof command !== 'string') return null;
  const trimmed = command.trim();
  if (!trimmed || COMPOUND_SHELL.test(trimmed)) return null;
  const words = trimmed.split(/\s+/);
  const program = words[0]!;
  if (!/^[A-Za-z0-9][A-Za-z0-9._+-]*$/.test(program)) return null;
  const sub = words[1];
  if (sub && /^[A-Za-z][A-Za-z0-9:._-]*$/.test(sub)) return `${program} ${sub}`;
  return program;
}

function preview(value: unknown, max = 1500): string {
  let text: string;
  try {
    text = typeof value === 'string' ? value : JSON.stringify(value);
  } catch {
    text = String(value);
  }
  return text.length > max ? `${text.slice(0, max)}...` : text;
}

/**
 * Decide what a tool call needs. Reads inside the project folder and the
 * bookkeeping tools run without asking; everything else asks.
 */
export function classifyToolCall(input: {
  toolName: string;
  toolInput: Record<string, unknown>;
  projectDir: string;
  /** The hook payload's `cwd`; relative paths resolve against it. */
  cwd?: string | null;
}): ToolCallVerdict {
  const { toolName, toolInput, projectDir } = input;
  const baseDir =
    typeof input.cwd === 'string' && path.isAbsolute(input.cwd) ? input.cwd : projectDir;
  const realProjectDir = realPathOrNull(projectDir);

  if (ALWAYS_ALLOWED_TOOLS.has(toolName)) {
    return { kind: 'allow', reason: `${toolName} has no side effects` };
  }

  const readFields = PATH_READ_TOOLS[toolName];
  if (readFields) {
    const paths = readFields.map((f) => toolPath(baseDir, toolInput[f]));
    const outside = paths.find((p) => !provablyInside(realProjectDir, p));
    if (!outside) return { kind: 'allow', reason: 'read inside the project folder' };
    const real = realPathOrNull(outside);
    return {
      kind: 'ask',
      action: 'read_outside_project',
      target: real && real !== outside ? `${outside} (links to ${real})` : outside,
      details: `${toolName} outside the project folder ${projectDir}`,
      ruleKey: real,
    };
  }

  const editField = EDIT_TOOLS[toolName];
  if (editField) {
    const raw = toolInput[editField];
    const file = typeof raw === 'string' && raw.trim() ? path.resolve(baseDir, raw.trim()) : null;
    const real = file ? realPathOrNull(file) : null;
    const inside = file ? provablyInside(realProjectDir, file) : false;
    return {
      kind: 'ask',
      action: inside ? 'edit_file' : 'edit_outside_project',
      target: file && real && real !== file ? `${file} (links to ${real})` : (file ?? '(no path)'),
      details: `${toolName}: ${preview(toolInput, 1200)}`,
      ruleKey: real,
    };
  }

  if (toolName === 'Bash') {
    const command = typeof toolInput.command === 'string' ? toolInput.command : '';
    const description = typeof toolInput.description === 'string' ? toolInput.description : '';
    // The person must see every character they approve. The card's target
    // is short, so the whole command goes in `details`; one too long to
    // show in full is refused rather than approved unseen.
    const details = description
      ? `${command}\n\nThe agent describes it as: ${description}`
      : command;
    if (details.length > APPROVAL_DETAILS_MAX_CHARS) {
      return {
        kind: 'deny',
        reason: `This command is ${command.length} characters, too long to show in full on an approval card. Split it into shorter commands, or write it to a script file in the project first (that edit is approved on its own).`,
      };
    }
    return {
      kind: 'ask',
      action: 'run_command',
      target:
        command.length > 200
          ? `${command.slice(0, 200)}... (full command below)`
          : command || '(empty command)',
      details,
      ruleKey: bashRuleKey(command),
    };
  }

  if (toolName === 'WebFetch') {
    let host: string | null = null;
    try {
      host = new URL(String(toolInput.url ?? '')).hostname || null;
    } catch {
      host = null;
    }
    return {
      kind: 'ask',
      action: 'fetch_url',
      target: preview(toolInput.url ?? '(no url)', 500),
      details: typeof toolInput.prompt === 'string' ? preview(toolInput.prompt, 500) : '',
      ruleKey: host,
    };
  }

  return {
    kind: 'ask',
    action: 'use_tool',
    target: toolName,
    details: preview(toolInput),
    ruleKey: '*',
  };
}

export interface HookDecision {
  hookSpecificOutput: {
    hookEventName: 'PreToolUse';
    permissionDecision: 'allow' | 'deny';
    permissionDecisionReason: string;
  };
}

export function hookDecision(decision: 'allow' | 'deny', reason: string): HookDecision {
  return {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: decision,
      permissionDecisionReason: reason,
    },
  };
}

const SESSION_ID_RE = /^[A-Za-z0-9-]+$/;

/**
 * The PreToolUse hook. POSIX sh plus curl; no jq. Prints the Hub's JSON
 * verbatim when it is an explicit allow or deny, and exits 2 (block) in
 * every other case.
 */
export function buildHookScript(sessionId: string): string {
  if (!SESSION_ID_RE.test(sessionId)) throw new Error(`Invalid sessionId: ${sessionId}`);
  return `#!/bin/sh
# Agent Hub "Ask before commands" PreToolUse hook. Generated; do not edit.
# Anything but an explicit allow or deny from the Hub blocks the tool call.
deny() {
  echo "Agent Hub blocked this tool call: $1. Ask before commands is on for this project, so nothing runs without an answer from the person." >&2
  exit 2
}
input=$(cat) || deny "could not read the tool call"
[ -n "$AGENT_HUB_URL" ] || deny "AGENT_HUB_URL is not set"
command -v curl >/dev/null 2>&1 || deny "curl is not installed"
key="$AGENT_HUB_API_KEY"
if [ -z "$key" ] && [ -n "$AGENT_HUB_DATA_DIR" ] && [ -r "$AGENT_HUB_DATA_DIR/spawn-creds/${sessionId}.token" ]; then
  key=$(cat "$AGENT_HUB_DATA_DIR/spawn-creds/${sessionId}.token")
fi
url="\${AGENT_HUB_URL%/}/api/sessions/${sessionId}/tool-approval"
if [ -n "$key" ]; then
  body=$(printf '%s' "$input" | curl -sS --fail --max-time ${HOOK_CURL_MAX_SECONDS} -X POST \\
    -H 'Content-Type: application/json' -H "x-api-key: $key" \\
    -H 'X-Agent-Hub-Session-Id: ${sessionId}' --data-binary @- "$url") || deny "the Hub did not answer"
else
  body=$(printf '%s' "$input" | curl -sS --fail --max-time ${HOOK_CURL_MAX_SECONDS} -X POST \\
    -H 'Content-Type: application/json' \\
    -H 'X-Agent-Hub-Session-Id: ${sessionId}' --data-binary @- "$url") || deny "the Hub did not answer"
fi
case "$body" in
  *'"permissionDecision":"allow"'*|*'"permissionDecision":"deny"'*)
    printf '%s\\n' "$body"
    exit 0
    ;;
esac
deny "the Hub sent no decision"
`;
}

export function askBeforeCommandsDir(dataDir: string, sessionId: string): string {
  if (!SESSION_ID_RE.test(sessionId)) throw new Error(`Invalid sessionId: ${sessionId}`);
  return path.join(dataDir, 'ask-before-commands', sessionId);
}

export function buildAskBeforeCommandsSettings(hookPath: string) {
  return {
    hooks: {
      PreToolUse: [
        {
          matcher: '*',
          hooks: [
            {
              type: 'command',
              command: `sh '${hookPath.replace(/'/g, `'\\''`)}'`,
              timeout: HOOK_TIMEOUT_SECONDS,
              // A hook that cannot start, is killed, times out, or prints
              // invalid output blocks the call instead of letting it through.
              onFailure: 'block',
            },
          ],
        },
      ],
    },
  };
}

/**
 * Write the hook script and the `--settings` file under the Hub data dir.
 * Rewritten every turn so a Hub upgrade replaces an older script. Left in
 * place after the turn: a background subagent may still call the hook.
 */
export function writeAskBeforeCommandsSettings(
  dataDir: string,
  sessionId: string,
): { settingsPath: string; hookPath: string } {
  const dir = askBeforeCommandsDir(dataDir, sessionId);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const hookPath = path.join(dir, 'pre-tool-use.sh');
  const settingsPath = path.join(dir, 'settings.json');
  writeFileSync(hookPath, buildHookScript(sessionId), { mode: 0o700 });
  writeFileSync(
    settingsPath,
    JSON.stringify(buildAskBeforeCommandsSettings(hookPath), null, 2) + '\n',
    { mode: 0o600 },
  );
  return { settingsPath, hookPath };
}

/**
 * Permission mode plus extra args for a Claude spawn. Off: the caller's
 * usual mode. On: `default`, so anything the hook does not approve is
 * denied; `plan` (read-only sessions) stays `plan`, which is stricter.
 */
export function askBeforeCommandsClaudeArgs(
  settingsPath: string | null,
  fallbackMode: ClaudePermissionMode,
): { permissionMode: ClaudePermissionMode; extraArgs: string[] } {
  if (!settingsPath) return { permissionMode: fallbackMode, extraArgs: [] };
  return {
    permissionMode: fallbackMode === 'plan' ? 'plan' : 'default',
    extraArgs: ['--settings', settingsPath],
  };
}
