/**
 * The Hub side of the devtools site policy for desktop-run sessions.
 *
 * The debug browser runs on the owner's machine, but the session, its owner's
 * browser profile policy and its approvals live here. The machine asks:
 *
 * - `site-policy`: the owner's policy entries, read once per devtools op for
 *   its block checks. Read fresh each time, so a rule changed here applies to
 *   the next op.
 * - `site-approval`: may an op of this kind run on this URL. The Hub's own
 *   gate decides (block, require and ask rules, Always allow rules) and
 *   raises the approval in the existing approvals table, broadcast to the
 *   web app, mobile and the Code mode panel. The reply goes out once a person
 *   answers, the 24 hour timeout denies it, or the request is cancelled.
 * - `site-approval-cancel`: the turn stopped on the machine; close the card.
 *
 * Approvals are answered through the approvals API, which refuses agent
 * credentials. A runner may only ask about sessions that run on it, for its
 * own user. Every decision is audited like the cloud browser tool's.
 */
import {
  type HubSiteApprovalReplyFrame,
  type HubSitePolicyReplyFrame,
  type SitePolicyEntry,
  SITE_POLICY_MAX_ENTRIES,
} from '../../shared/utils/desktopRunnerProtocol.js';
import { devtoolsKindIsControl } from '../../shared/utils/devtoolsTool.js';
import type { SessionRow } from '../types.js';
import { createBrowserDomainGate, listBrowserDomainPolicies } from '../browser-domain-policy.js';
import { getBrowserProfile } from '../browser-profiles-store.js';
import { activeServerProfileKey } from '../server-profile-scope.js';
import { cancelApprovalRequest, type ApprovalContext } from '../approval-requests.js';
import { logBrowserToolAudit } from '../browser-tool-audit.js';
import { authorizeWithGate } from '../devtools/devtools-site-policy.js';
import type { DesktopRunnerRegistry, RunnerSitePolicyRequestFrame } from './registry.js';
import { desktopRunnerTarget } from './session-runner.js';

type RunnerSessionRow = Pick<
  SessionRow,
  'id' | 'agent_id' | 'runner_kind' | 'runner_machine_id' | 'runner_machine_name' | 'deleted_at'
> & { name?: string | null };

export interface DesktopSitePolicyHubDeps {
  registry: Pick<DesktopRunnerRegistry, 'on' | 'off' | 'sendSitePolicyReply'>;
  getSession(sessionId: string): RunnerSessionRow | undefined;
  ownerOf(sessionId: string): string | null;
  /** The session agent's name and project, for the approval card and the profile key. */
  agentOf(agentId: string): { name: string | null; projectId: string | null } | null;
  broadcast(data: Record<string, unknown>): void;
  audit?: typeof logBrowserToolAudit;
  /** Approval timeout; defaults to the approvals module's 24 hours. */
  timeoutMs?: number;
  logger?: { warn: (m: string) => void };
}

type Frame<T extends RunnerSitePolicyRequestFrame['type']> = Extract<
  RunnerSitePolicyRequestFrame,
  { type: T }
>;

/** The approval context of a session this runner may ask about, or null. */
export function runnerSessionContext(
  deps: Pick<DesktopSitePolicyHubDeps, 'getSession' | 'ownerOf' | 'agentOf'>,
  userId: string,
  machineId: string,
  sessionId: string,
): ApprovalContext | null {
  const session = deps.getSession(sessionId);
  const target = session && !session.deleted_at ? desktopRunnerTarget(session) : null;
  if (!session || !target || target.machineId !== machineId) return null;
  if (deps.ownerOf(session.id) !== userId) return null;
  const agent = deps.agentOf(session.agent_id);
  return {
    sessionId: session.id,
    ownerUserId: userId,
    agentId: session.agent_id,
    agentName: agent?.name ?? null,
    projectId: agent?.projectId ?? null,
    sessionName: session.name ?? null,
  };
}

/** The owner's policy entries for the session's profile. */
export function sitePolicyEntriesFor(ctx: ApprovalContext): SitePolicyEntry[] {
  if (!ctx.ownerUserId || !ctx.projectId) return [];
  const profileId = getBrowserProfile(
    activeServerProfileKey({
      userId: ctx.ownerUserId,
      agentId: ctx.agentId,
      projectId: ctx.projectId,
    }),
  )?.id;
  if (!profileId) return [];
  const entries = listBrowserDomainPolicies(profileId);
  // A partial list would read a dropped block rule as "unlisted": refuse instead.
  if (entries.length > SITE_POLICY_MAX_ENTRIES) {
    throw new Error(
      `the browser profile has ${entries.length} site rules, more than the ${SITE_POLICY_MAX_ENTRIES} the desktop app can check`,
    );
  }
  return entries.map((e) => ({ domain: e.domain, policy: e.policy }));
}

export function createDesktopSitePolicyHub(deps: DesktopSitePolicyHubDeps) {
  const logger = deps.logger ?? { warn: (m: string) => console.warn(m) };
  const audit = deps.audit ?? logBrowserToolAudit;
  const keyOf = (userId: string, machineId: string, requestId: string) =>
    `${userId}\n${machineId}\n${requestId}`;
  // Requests waiting on a person, by runner request; the approval id once raised.
  const waiting = new Map<string, { approvalId: string | null; cancelled: boolean }>();

  const send = (
    userId: string,
    machineId: string,
    reply: HubSitePolicyReplyFrame | HubSiteApprovalReplyFrame,
  ) => {
    if (!deps.registry.sendSitePolicyReply(userId, machineId, reply)) {
      logger.warn(`[desktop-runner] site policy reply for ${reply.sessionId} not delivered`);
    }
  };

  function answerPolicy(userId: string, machineId: string, frame: Frame<'site-policy'>) {
    const base = { type: 'site-policy-reply' as const, requestId: frame.requestId };
    const ctx = runnerSessionContext(deps, userId, machineId, frame.sessionId);
    if (!ctx) {
      send(userId, machineId, {
        ...base,
        sessionId: frame.sessionId,
        ok: false,
        error: 'Session not found on the Hub.',
        entries: [],
      });
      return;
    }
    try {
      send(userId, machineId, {
        ...base,
        sessionId: ctx.sessionId,
        ok: true,
        entries: sitePolicyEntriesFor(ctx),
      });
    } catch (err) {
      send(userId, machineId, {
        ...base,
        sessionId: ctx.sessionId,
        ok: false,
        error: `The Hub could not read the site policy: ${(err as Error)?.message || 'unknown error'}`,
        entries: [],
      });
    }
  }

  async function answerApproval(userId: string, machineId: string, frame: Frame<'site-approval'>) {
    const reply = (r: Omit<HubSiteApprovalReplyFrame, 'type' | 'requestId' | 'sessionId'>) =>
      send(userId, machineId, {
        type: 'site-approval-reply',
        requestId: frame.requestId,
        sessionId: frame.sessionId,
        ...r,
      });
    const ctx = runnerSessionContext(deps, userId, machineId, frame.sessionId);
    if (!ctx) {
      reply({ ok: false, proceed: false, error: 'Session not found on the Hub.' });
      return;
    }
    const key = keyOf(userId, machineId, frame.requestId);
    const state = { approvalId: null as string | null, cancelled: false };
    waiting.set(key, state);
    const auditOp = `devtools:${frame.kind}`;
    let site: string | undefined;
    try {
      site = new URL(frame.url).origin;
    } catch {
      site = undefined;
    }
    try {
      const gate = createBrowserDomainGate(ctx, {
        broadcast: deps.broadcast,
        isCancelled: () => state.cancelled,
        ...(deps.timeoutMs ? { timeoutMs: deps.timeoutMs } : {}),
        onPending: (a) => {
          state.approvalId = a.id;
        },
      });
      const verdict = await authorizeWithGate(gate, {
        kind: frame.kind,
        action: frame.action,
        url: frame.url,
        description: frame.description,
      });
      audit({
        chatSessionId: ctx.sessionId,
        op: auditOp,
        ok: verdict.proceed,
        hostExit: verdict.proceed ? 0 : 1,
        detail: verdict.proceed
          ? `desktop:allowed${devtoolsKindIsControl(frame.kind) ? ':control' : ''}`
          : `desktop:${verdict.hostDetail}`,
        ...(site ? { urlSnippet: site } : {}),
      });
      reply(
        verdict.proceed
          ? { ok: true, proceed: true, ...(verdict.notice ? { notice: verdict.notice } : {}) }
          : {
              ok: true,
              proceed: false,
              markdown: verdict.markdown,
              hostDetail: verdict.hostDetail,
              halt: verdict.halt,
            },
      );
    } catch (err) {
      audit({
        chatSessionId: ctx.sessionId,
        op: auditOp,
        ok: false,
        hostExit: 1,
        detail: 'desktop:policy_error',
        ...(site ? { urlSnippet: site } : {}),
      });
      reply({
        ok: false,
        proceed: false,
        error: `The Hub could not check the site policy: ${(err as Error)?.message || 'unknown error'}`,
      });
    } finally {
      waiting.delete(key);
    }
  }

  function cancel(userId: string, machineId: string, requestId: string) {
    const state = waiting.get(keyOf(userId, machineId, requestId));
    if (!state) return;
    state.cancelled = true;
    if (state.approvalId) cancelApprovalRequest(state.approvalId, 'stopped');
  }

  const onFrame = ({
    userId,
    machineId,
    frame,
  }: {
    userId: string;
    machineId: string;
    frame: RunnerSitePolicyRequestFrame;
  }) => {
    switch (frame.type) {
      case 'site-policy':
        answerPolicy(userId, machineId, frame);
        return;
      case 'site-approval':
        void answerApproval(userId, machineId, frame);
        return;
      case 'site-approval-cancel': {
        // Only the runner that asked can cancel; the key carries its identity.
        const ctx = runnerSessionContext(deps, userId, machineId, frame.sessionId);
        if (ctx) cancel(userId, machineId, frame.requestId);
        return;
      }
    }
  };
  // Nothing on a machine that went away would act on an answer.
  const onDisconnect = (info: { userId: string; machineId: string }) => {
    const prefix = `${info.userId}\n${info.machineId}\n`;
    for (const key of [...waiting.keys()]) {
      if (key.startsWith(prefix)) cancel(info.userId, info.machineId, key.slice(prefix.length));
    }
  };
  deps.registry.on('site-policy', onFrame);
  deps.registry.on('disconnect', onDisconnect);
  return {
    dispose() {
      deps.registry.off('site-policy', onFrame);
      deps.registry.off('disconnect', onDisconnect);
    },
  };
}
