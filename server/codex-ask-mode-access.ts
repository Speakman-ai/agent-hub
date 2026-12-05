/**
 * How a Codex Ask Mode turn reads the worktree while staying read-only.
 *
 * Ask Mode spawns Codex with its read-only sandbox, which on Linux is
 * bubblewrap and needs unprivileged user namespaces. A Hub in a container
 * usually has none, so every command fails with `bwrap: No permissions to
 * create a new namespace` and the agent answers without seeing the code.
 * This reuses the reviewer's probe and cache (`checkReviewerReadAccess`):
 *
 * - `sandbox`: Codex's own read-only sandbox works here; spawn as before.
 * - `guarded`: Codex runs without its sandbox, launched under the Landlock
 *   launcher (`landlockLaunch`), so the kernel refuses every write outside
 *   a per-turn scratch dir and /dev; Codex gets a shadow home there and the
 *   Hub copies back only rollouts and a token refresh. Enforcement is in place
 *   on the live worktree, decided per turn, so there is no copy to go stale.
 * - `unusable`: neither works; the turn fails with {@link CodexAskModeAccess}
 *   `message` instead of running blind.
 *
 * The check runs wherever chat.ts spawns the CLI, so a desktop-run session
 * probes on the user's machine (macOS seatbelt passes, nothing changes).
 */
import type { spawn } from 'child_process';
import {
  checkReviewerReadAccess,
  coerceReviewerSandboxMode,
  isReviewerWorktreeUnreadableError,
  pickReadCheckFile,
  type ReviewerSandboxSetting,
} from './finalize/reviewer-read-access.js';

export type AskModeSandboxSetting = ReviewerSandboxSetting;

export const coerceAskModeSandboxMode = coerceReviewerSandboxMode;

export type CodexAskModeAccess =
  | { mode: 'sandbox' }
  | { mode: 'guarded'; sandboxError?: string }
  | { mode: 'unusable'; message: string };

/** Who the read-only turn belongs to: an Ask Mode chat turn or a multi-agent advisor. */
export type CodexReadOnlyTurnKind = 'ask-mode' | 'advisor';

export function askModeUnreadableMessage(
  reason: string,
  kind: CodexReadOnlyTurnKind = 'ask-mode',
): string {
  const who = kind === 'advisor' ? 'An advisor' : 'Ask Mode';
  const until =
    kind === 'advisor'
      ? 'Until then, give this advisor another engine.'
      : 'Until then, switch this session to another engine or turn Ask Mode off.';
  return (
    `${who} cannot read files on this Hub with the Codex engine: ${reason}. ` +
    'An operator can allow unprivileged user namespaces in the Hub container so the Codex sandbox starts, ' +
    'or run the Hub on a Linux kernel with Landlock enabled so the guarded read-only mode can be used ' +
    `(askModeSandboxMode must be auto or guarded). ${until}`
  );
}

export async function resolveCodexAskModeAccess(args: {
  cwd: string;
  setting: AskModeSandboxSetting;
  codexBin: string;
  env: NodeJS.ProcessEnv;
  check?: typeof checkReviewerReadAccess;
  spawnFn?: typeof spawn;
  log?: (msg: string) => void;
  kind?: CodexReadOnlyTurnKind;
}): Promise<CodexAskModeAccess> {
  const kind = args.kind ?? 'ask-mode';
  // Nothing to read (an empty folder): no probe is possible, keep the CLI sandbox.
  if (!pickReadCheckFile(args.cwd)) return { mode: 'sandbox' };
  const check = args.check ?? checkReviewerReadAccess;
  try {
    const decision = await check({
      engine: 'codex-cli',
      cwd: args.cwd,
      setting: args.setting,
      codexBin: args.codexBin,
      env: args.env,
      spawnFn: args.spawnFn,
      log: args.log,
      subject: kind === 'advisor' ? 'the advisor' : 'the Ask Mode session',
      settingName: 'askModeSandboxMode',
    });
    if (decision.mode === 'guarded') {
      return {
        mode: 'guarded',
        ...(decision.sandboxError ? { sandboxError: decision.sandboxError } : {}),
      };
    }
    return { mode: 'sandbox' };
  } catch (err) {
    if (!isReviewerWorktreeUnreadableError(err)) throw err;
    return { mode: 'unusable', message: askModeUnreadableMessage(err.reason, kind) };
  }
}
