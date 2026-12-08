/**
 * The Hub side of the `chrome` tool for desktop-run sessions.
 *
 * Those turns run on the owner's machine, but the owner's Chrome extension
 * connects to the Hub. The machine sends each op as a `chrome-op` frame;
 * the Hub runs it on the extension and answers `chrome-op-reply`. Before
 * relaying, the Hub checks that the session exists, runs on that machine and
 * is owned by the machine's user, then drives that owner's browser only. A
 * refused request gets the not-connected result, never another user's data.
 *
 * The Hub also holds the session's Chrome grant (chrome-session-grant.ts):
 * the machine asks with a `chrome_access` op before each chrome op, which
 * raises the approval card here, and every other relayed call is refused
 * unless a grant covers it. A Stop on the machine sends `chrome_access_cancel`,
 * which closes the waiting card; a machine whose connection drops closes it
 * from here instead.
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
import { abortChromeConnect } from './chrome-connect-handoff.js';
import type { ChromeConnectOutcome } from '../../shared/utils/chromeConnect.js';
import {
  cancelChromeAccessCards,
  chromeRelayPermitted,
  chromeSessionLive,
  endChromeOnceGrant,
  type ChromeAccessOutcome,
} from './chrome-session-grant.js';

type RunnerSessionRow = Pick<
  SessionRow,
  'id' | 'runner_kind' | 'runner_machine_id' | 'runner_machine_name' | 'deleted_at'
> & { name?: string | null; discarded_at?: string | null };

export interface ChromeHubRelayDeps {
  runners: Pick<DesktopRunnerRegistry, 'on' | 'off' | 'sendChromeOpReply'>;
  chrome: Pick<ChromeExtensionRegistry, 'drive' | 'isConnected'>;
  getSession(sessionId: string): RunnerSessionRow | undefined;
  ownerOf(sessionId: string): string | null;
  /**
   * Ask the session owner (on this Hub) whether the session may use their
   * Chrome. Without it every `chrome_access` is refused, so access stays closed.
   */
  requestAccess?(userId: string, sessionId: string, forOp: string): Promise<ChromeAccessOutcome>;
  /**
   * Put up the Connect your Chrome card for the owner on this Hub and wait
   * for their extension. Without it `chrome_connect` is refused.
   */
  requestConnect?(
    userId: string,
    sessionId: string,
    reason: string,
  ): Promise<{ outcome: ChromeConnectOutcome | 'already_connected'; detail?: string }>;
  logger?: { warn: (m: string) => void };
}

/** Message of a refused relayed call no grant covers. */
export const CHROME_RELAY_NOT_GRANTED =
  'The human has not allowed this session to use their Chrome. Ask again with the op you need.';

/** Whether this machine may drive the owner's Chrome for this session. */
export function chromeRelayAllowed(
  deps: Pick<ChromeHubRelayDeps, 'getSession' | 'ownerOf'>,
  userId: string,
  machineId: string,
  sessionId: string,
): boolean {
  const session = deps.getSession(sessionId);
  if (!session || !chromeSessionLive(session)) return false;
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
  if (op === 'chrome_access_done' || op === 'chrome_access_cancel') {
    if (!chromeRelayAllowed(deps, userId, machineId, frame.sessionId)) {
      return { ...base, result: notConnectedResult(op) };
    }
    // The turn stopped on the machine: close its waiting card, so a later
    // answer finds nothing to approve.
    if (op === 'chrome_access_cancel') cancelChromeAccessCards(frame.sessionId, 'stopped');
    // Either way the op an Allow once answer was for is over.
    endChromeOnceGrant(userId, frame.sessionId);
    return { ...base, result: { ok: true, tab: null, data: { op: 'chrome_access_done' } } };
  }
  if (op === 'chrome_connect' || op === 'chrome_connect_cancel') {
    return { ...base, result: await answerConnect(deps, userId, machineId, frame, op) };
  }
  if (op === 'probe') {
    // Answered here: the extension has no probe, and only a yes counts.
    if (!chromeRelayAllowed(deps, userId, machineId, frame.sessionId)) {
      return { ...base, result: notConnectedResult(op) };
    }
    return {
      ...base,
      result: deps.chrome.isConnected(userId)
        ? { ok: true, tab: null, data: { op: 'probe', connected: true } }
        : notConnectedResult(op),
    };
  }
  if (op === 'chrome_access')
    return { ...base, result: await answerAccess(deps, userId, machineId, frame) };
  // Reads, new_tab and the drive ops only; the machine's own step judges the
  // site policy and refuses the rest before asking.
  const cls = chromeOpClass(op);
  if (cls !== 'read' && cls !== 'open' && cls !== 'drive') {
    return {
      ...base,
      result: { ok: false, op, code: 'refused', error: 'This op is not relayed to Chrome.' },
    };
  }
  if (!chromeRelayAllowed(deps, userId, machineId, frame.sessionId)) {
    return { ...base, result: notConnectedResult(op) };
  }
  if (!chromeRelayPermitted(userId, frame.sessionId)) {
    return { ...base, result: { ok: false, op, code: 'refused', error: CHROME_RELAY_NOT_GRANTED } };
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

async function answerConnect(
  deps: ChromeHubRelayDeps,
  userId: string,
  machineId: string,
  frame: RunnerChromeOpFrame,
  op: 'chrome_connect' | 'chrome_connect_cancel',
): Promise<DevtoolsResult> {
  if (!chromeRelayAllowed(deps, userId, machineId, frame.sessionId)) {
    return notConnectedResult(op);
  }
  if (op === 'chrome_connect_cancel') {
    abortChromeConnect(frame.sessionId, 'the user stopped this turn');
    return { ok: true, tab: null, data: { op: 'chrome_connect', outcome: 'aborted' } };
  }
  if (!deps.requestConnect) {
    return { ok: false, op, code: 'failed', error: 'This Hub cannot wait for your Chrome.' };
  }
  const reason = String((frame.action as { reason?: unknown }).reason ?? '');
  try {
    const r = await deps.requestConnect(userId, frame.sessionId, reason);
    return {
      ok: true,
      tab: null,
      data: { op: 'chrome_connect', outcome: r.outcome, ...(r.detail ? { detail: r.detail } : {}) },
    };
  } catch (err) {
    return {
      ok: false,
      op,
      code: 'failed',
      error: `The Hub could not wait for your Chrome: ${(err as Error)?.message || 'unknown error'}.`,
    };
  }
}

async function answerAccess(
  deps: ChromeHubRelayDeps,
  userId: string,
  machineId: string,
  frame: RunnerChromeOpFrame,
): Promise<DevtoolsResult> {
  const forOp = String((frame.action as { forOp?: unknown }).forOp ?? '');
  if (!chromeRelayAllowed(deps, userId, machineId, frame.sessionId)) {
    return notConnectedResult('chrome_access');
  }
  if (!deps.requestAccess) {
    return {
      ok: false,
      op: 'chrome_access',
      code: 'failed',
      error: 'This Hub cannot ask for access to Chrome.',
    };
  }
  let outcome: ChromeAccessOutcome;
  try {
    outcome = await deps.requestAccess(userId, frame.sessionId, forOp);
  } catch (err) {
    return {
      ok: false,
      op: 'chrome_access',
      code: 'failed',
      error: `The Hub could not raise the approval: ${(err as Error)?.message || 'unknown error'}.`,
    };
  }
  if (outcome.allow) {
    return { ok: true, tab: null, data: { op: 'chrome_access', scope: outcome.scope } };
  }
  return { ok: false, op: 'chrome_access', code: 'refused', error: outcome.markdown };
}

/** Relayed ops that wait on a card here until the machine's turn ends. */
const WAITING_OPS = new Set(['chrome_access', 'chrome_connect']);

export function createChromeHubRelay(deps: ChromeHubRelayDeps) {
  const logger = deps.logger ?? { warn: (m: string) => console.warn(m) };
  // Sessions with a card waiting for a machine, by user and machine. A machine
  // whose connection drops can no longer send its cancel, so its cards close here.
  // Each wait is its own entry in the set of the connection it arrived on, so
  // a reply settling after a disconnect only removes itself, never a wait of
  // the connection that replaced it.
  const waiting = new Map<string, Set<{ sessionId: string }>>();
  const machineKey = (userId: string, machineId: string) => `${userId}\n${machineId}`;
  const startWait = (key: string, sessionId: string) => {
    let set = waiting.get(key);
    if (!set) {
      set = new Set();
      waiting.set(key, set);
    }
    const entry = { sessionId };
    set.add(entry);
    const owner = set;
    return () => {
      owner.delete(entry);
      if (owner.size === 0 && waiting.get(key) === owner) waiting.delete(key);
    };
  };
  const onFrame = ({
    userId,
    machineId,
    frame,
  }: {
    userId: string;
    machineId: string;
    frame: RunnerChromeOpFrame;
  }) => {
    const op = String((frame.action as { op?: unknown }).op ?? '');
    const key = machineKey(userId, machineId);
    const waits = WAITING_OPS.has(op);
    const endWait = waits ? startWait(key, frame.sessionId) : null;
    void answerChromeOp(deps, userId, machineId, frame).then((reply) => {
      endWait?.();
      if (!deps.runners.sendChromeOpReply(userId, machineId, reply)) {
        logger.warn(`[chrome-extension] op reply for ${frame.sessionId} not delivered`);
      }
    });
  };
  // The registry emits this before a replacing connection registers, so a
  // card raised over the new connection is never closed here.
  const onDisconnect = (info: { userId: string; machineId: string }) => {
    const key = machineKey(info.userId, info.machineId);
    const set = waiting.get(key);
    waiting.delete(key);
    for (const sessionId of new Set(Array.from(set ?? [], (e) => e.sessionId))) {
      cancelChromeAccessCards(sessionId, 'runner_disconnected');
      abortChromeConnect(sessionId, 'the machine running this turn disconnected');
    }
  };
  deps.runners.on('chrome-op', onFrame);
  deps.runners.on('disconnect', onDisconnect);
  return {
    dispose() {
      deps.runners.off('chrome-op', onFrame);
      deps.runners.off('disconnect', onDisconnect);
    },
  };
}
