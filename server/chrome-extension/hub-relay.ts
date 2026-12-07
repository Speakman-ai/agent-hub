/**
 * The Hub side of the `chrome` tool for desktop-run sessions.
 *
 * Those turns run on the owner's machine, but the owner's Chrome extension
 * connects to the Hub. The machine sends each op as a `chrome-op` frame;
 * the Hub runs it on the extension and answers `chrome-op-reply`. Before
 * relaying, the Hub checks that the session exists, runs on that machine and
 * is owned by the machine's user, then drives that owner's browser only. A
 * refused request gets the not-connected result, never another user's data.
 */
import type {
  HubChromeOpReplyFrame,
  RunnerChromeOpFrame,
} from '../../shared/utils/desktopRunnerProtocol.js';
import type { DevtoolsResult } from '../../shared/utils/devtoolsTool.js';
import type { SessionRow } from '../types.js';
import type { DesktopRunnerRegistry } from '../desktop-runner/registry.js';
import { desktopRunnerTarget } from '../desktop-runner/session-runner.js';
import { notConnectedResult, type ChromeExtensionRegistry } from './registry.js';
import { chromeOpClass } from './chrome-react.js';

type RunnerSessionRow = Pick<
  SessionRow,
  'id' | 'runner_kind' | 'runner_machine_id' | 'runner_machine_name' | 'deleted_at'
> & { name?: string | null };

export interface ChromeHubRelayDeps {
  runners: Pick<DesktopRunnerRegistry, 'on' | 'off' | 'sendChromeOpReply'>;
  chrome: Pick<ChromeExtensionRegistry, 'drive'>;
  getSession(sessionId: string): RunnerSessionRow | undefined;
  ownerOf(sessionId: string): string | null;
  logger?: { warn: (m: string) => void };
}

/** Whether this machine may drive the owner's Chrome for this session. */
export function chromeRelayAllowed(
  deps: Pick<ChromeHubRelayDeps, 'getSession' | 'ownerOf'>,
  userId: string,
  machineId: string,
  sessionId: string,
): boolean {
  const session = deps.getSession(sessionId);
  if (!session || session.deleted_at) return false;
  const target = desktopRunnerTarget(session);
  if (!target || target.machineId !== machineId) return false;
  return deps.ownerOf(session.id) === userId;
}

export async function answerChromeOp(
  deps: ChromeHubRelayDeps,
  userId: string,
  machineId: string,
  frame: RunnerChromeOpFrame,
): Promise<HubChromeOpReplyFrame> {
  const op = String((frame.action as { op?: unknown }).op ?? '');
  const base = {
    type: 'chrome-op-reply' as const,
    requestId: frame.requestId,
    sessionId: frame.sessionId,
  };
  // Reads and new_tab only; the machine's own step judges the site policy
  // and refuses the rest before asking.
  const cls = chromeOpClass(op);
  if (cls !== 'read' && cls !== 'open' && op !== 'probe') {
    return {
      ...base,
      result: { ok: false, op, code: 'refused', error: 'This op is not relayed to Chrome.' },
    };
  }
  if (!chromeRelayAllowed(deps, userId, machineId, frame.sessionId)) {
    return { ...base, result: notConnectedResult(op) };
  }
  let result: DevtoolsResult;
  try {
    result = await deps.chrome.drive(userId, frame.sessionId, frame.action, {
      ...(frame.expectOrigin !== undefined ? { expectOrigin: frame.expectOrigin } : {}),
      ...(frame.expectRequestUrl !== undefined ? { expectRequestUrl: frame.expectRequestUrl } : {}),
      ...(frame.timeoutMs !== undefined ? { timeoutMs: frame.timeoutMs } : {}),
      ...(deps.getSession(frame.sessionId)?.name
        ? { sessionName: deps.getSession(frame.sessionId)!.name! }
        : {}),
    });
  } catch {
    result = notConnectedResult(op);
  }
  return { ...base, result };
}

export function createChromeHubRelay(deps: ChromeHubRelayDeps) {
  const logger = deps.logger ?? { warn: (m: string) => console.warn(m) };
  const onFrame = ({
    userId,
    machineId,
    frame,
  }: {
    userId: string;
    machineId: string;
    frame: RunnerChromeOpFrame;
  }) => {
    void answerChromeOp(deps, userId, machineId, frame).then((reply) => {
      if (!deps.runners.sendChromeOpReply(userId, machineId, reply)) {
        logger.warn(`[chrome-extension] op reply for ${frame.sessionId} not delivered`);
      }
    });
  };
  deps.runners.on('chrome-op', onFrame);
  return {
    dispose() {
      deps.runners.off('chrome-op', onFrame);
    },
  };
}
