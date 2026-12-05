/**
 * The Hub side of flow secrets for desktop-run sessions.
 *
 * A recorded flow runs in the debug browser on the owner's machine, but the
 * session's credential requests and the owner's skill credentials are stored
 * here. The machine's local server asks with a `flow-secret` frame and the
 * reply carries the values, which the machine hands to Electron main for that
 * one run. Before releasing anything the Hub checks that:
 *
 * - the session exists, is not deleted, and runs on a desktop machine;
 * - the asking connection is that machine (its machine id);
 * - the connection's user owns the session;
 * - for a credential request: it belongs to the session, was submitted and
 *   has not expired (the same rules as the REST consume);
 * - for skill credentials: each skill is enabled for the session's agent and
 *   declares the key (a Server Agent session's added and pinned skills count,
 *   as at spawn), and the owner stored a value for it.
 *
 * Values are never logged: the audit line names the source kind and result.
 */
import type {
  FlowSecretErrorCode,
  HubFlowSecretReplyFrame,
  RunnerFlowSecretFrame,
} from '../../shared/utils/desktopRunnerProtocol.js';
import type { Project, SessionRow } from '../types.js';
import { logBrowserToolAudit } from '../browser-tool-audit.js';
import {
  consumeCredentialRequestForFlow,
  readSkillCredentialsForFlow,
  type FlowSecretLookup,
} from '../flow-secret-sources.js';
import type { DesktopRunnerRegistry } from './registry.js';
import { desktopRunnerTarget } from './session-runner.js';
import { serverAgentSkillScopeForSession } from '../server-agent-skills.js';

type RunnerSessionRow = Pick<
  SessionRow,
  | 'id'
  | 'agent_id'
  | 'runner_kind'
  | 'runner_machine_id'
  | 'runner_machine_name'
  | 'deleted_at'
  | 'session_mode'
>;

export interface DesktopFlowSecretsHubDeps {
  registry: Pick<DesktopRunnerRegistry, 'on' | 'off' | 'sendFlowSecretReply'>;
  getSession(sessionId: string): RunnerSessionRow | undefined;
  ownerOf(sessionId: string): string | null;
  /** The project the session's agent belongs to. */
  projectOf(agentId: string): Project | null;
  consume?: typeof consumeCredentialRequestForFlow;
  readSkills?: typeof readSkillCredentialsForFlow;
  /** The session's added skills; a Server Agent session's owner picks, by default. */
  skillScope?: typeof serverAgentSkillScopeForSession;
  audit?: typeof logBrowserToolAudit;
  logger?: { warn: (m: string) => void };
}

/** Why a runner may not read secrets for this session, or null when it may. */
export function flowSecretRefusal(
  deps: Pick<DesktopFlowSecretsHubDeps, 'getSession' | 'ownerOf'>,
  userId: string,
  machineId: string,
  sessionId: string,
): string | null {
  const session = deps.getSession(sessionId);
  if (!session || session.deleted_at) return 'Session not found on the Hub.';
  const target = desktopRunnerTarget(session);
  if (!target) return 'The session does not run on a desktop machine.';
  if (target.machineId !== machineId) return 'The session runs on another machine.';
  if (deps.ownerOf(session.id) !== userId) return 'Only the session owner can read its secrets.';
  return null;
}

export function answerFlowSecret(
  deps: DesktopFlowSecretsHubDeps,
  userId: string,
  machineId: string,
  frame: RunnerFlowSecretFrame,
): HubFlowSecretReplyFrame {
  const audit = deps.audit ?? logBrowserToolAudit;
  const base = {
    type: 'flow-secret-reply' as const,
    requestId: frame.requestId,
    sessionId: frame.sessionId,
  };
  const fail = (code: FlowSecretErrorCode, error: string): HubFlowSecretReplyFrame => ({
    ...base,
    ok: false,
    code,
    error,
  });
  const refusal = flowSecretRefusal(deps, userId, machineId, frame.sessionId);
  const kind = frame.source.kind;
  if (refusal) {
    audit({
      chatSessionId: frame.sessionId,
      op: 'devtools:flow_secret',
      ok: false,
      hostExit: 1,
      detail: `desktop:${kind}:refused`,
    });
    return fail('refused', refusal);
  }
  let result: FlowSecretLookup;
  if (frame.source.kind === 'credential-request') {
    result = (deps.consume ?? consumeCredentialRequestForFlow)(
      frame.sessionId,
      frame.source.credentialRequestId,
    );
  } else {
    const session = deps.getSession(frame.sessionId)!;
    result = (deps.readSkills ?? readSkillCredentialsForFlow)({
      ownerId: userId,
      agentId: session.agent_id,
      project: deps.projectOf(session.agent_id),
      extraSkills: (deps.skillScope ?? serverAgentSkillScopeForSession)(session, userId),
      refs: frame.source.refs,
    });
  }
  audit({
    chatSessionId: frame.sessionId,
    op: 'devtools:flow_secret',
    ok: result.ok,
    hostExit: result.ok ? 0 : 1,
    detail: `desktop:${kind}:${result.ok ? `released ${Object.keys(result.values).length}` : result.code}`,
  });
  return result.ok ? { ...base, ok: true, values: result.values } : fail(result.code, result.error);
}

export function createDesktopFlowSecretsHub(deps: DesktopFlowSecretsHubDeps) {
  const logger = deps.logger ?? { warn: (m: string) => console.warn(m) };
  const onFrame = ({
    userId,
    machineId,
    frame,
  }: {
    userId: string;
    machineId: string;
    frame: RunnerFlowSecretFrame;
  }) => {
    let reply: HubFlowSecretReplyFrame;
    try {
      reply = answerFlowSecret(deps, userId, machineId, frame);
    } catch {
      reply = {
        type: 'flow-secret-reply',
        requestId: frame.requestId,
        sessionId: frame.sessionId,
        ok: false,
        code: 'failed',
        error: 'The Hub could not read the values.',
      };
    }
    if (!deps.registry.sendFlowSecretReply(userId, machineId, reply)) {
      logger.warn(`[desktop-runner] flow secret reply for ${frame.sessionId} not delivered`);
    }
  };
  deps.registry.on('flow-secret', onFrame);
  return {
    dispose() {
      deps.registry.off('flow-secret', onFrame);
    },
  };
}
