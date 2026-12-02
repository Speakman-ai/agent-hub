/**
 * The Hub side of preview `verify` / `verify_status` for desktop-run sessions.
 *
 * These sessions have no Hub worktree: the code is in the linked folder on
 * the owner's machine. So the machine works out the code side (the feature
 * map, which features the diff touches, their fingerprints and the head sha)
 * and the Hub keeps the evidence, in the same table and artifact store as
 * cloud sessions. A runner sends `verify-record` (one result plus its
 * screenshot) or `verify-evidence` (read only), each listing the touched
 * features and their fingerprints. The Hub answers with `verify-reply`
 * carrying the evidence rows the gate reads for those features, newest
 * first, so the machine can evaluate the gate.
 *
 * A runner may only write to sessions that run on it, for its own user.
 */
import {
  type VerifyFeatureRef,
  type HubVerifyReplyFrame,
  type VerifyEvidenceEntry,
} from '../../shared/utils/desktopRunnerProtocol.js';
import type { SessionRow } from '../types.js';
import type { StoreVerificationInput, VerificationEvidence } from '../verification-evidence.js';
import type { DesktopRunnerRegistry, RunnerVerifyFrame } from './registry.js';
import { desktopRunnerTarget } from './session-runner.js';

type RunnerSessionRow = Pick<
  SessionRow,
  'id' | 'agent_id' | 'runner_kind' | 'runner_machine_id' | 'runner_machine_name' | 'deleted_at'
>;

export interface DesktopVerifyHubDeps {
  registry: Pick<DesktopRunnerRegistry, 'on' | 'off' | 'sendVerifyReply'>;
  getSession(sessionId: string): RunnerSessionRow | undefined;
  ownerOf(sessionId: string): string | null;
  /** Write one evidence row (and its screenshot artifact); returns the row id. */
  store(input: StoreVerificationInput): Promise<string>;
  /** The session's evidence, newest first. */
  list(sessionId: string): VerificationEvidence[];
  logger?: { warn: (m: string) => void };
}

export function toEvidenceEntry(e: VerificationEvidence): VerifyEvidenceEntry {
  return {
    id: e.id,
    featureId: e.featureId,
    featureName: e.featureName,
    proof: e.proof.slice(0, 50).map((p) => p.slice(0, 1000)),
    result: e.result,
    commitSha: e.commitSha,
    fingerprint: e.fingerprint,
    note: e.note ? e.note.slice(0, 2000) : null,
    artifactId: e.artifactId,
    createdBy: e.createdBy,
    createdAt: e.createdAt,
  };
}

/**
 * The rows the gate reads for `features`, newest first: per feature, its
 * newest row (`latest`) and its newest row for the current fingerprint
 * (`fresh`). However many checks a session records, that is at most two rows
 * per feature, so nothing the gate needs is ever cut off.
 */
export function evidenceForGate(
  all: VerificationEvidence[],
  features: VerifyFeatureRef[],
): VerificationEvidence[] {
  const keep = new Set<string>();
  for (const { featureId, fingerprint } of features) {
    const forFeature = all.filter((e) => e.featureId === featureId);
    if (forFeature[0]) keep.add(forFeature[0].id);
    const fresh = forFeature.find((e) => e.fingerprint === fingerprint);
    if (fresh) keep.add(fresh.id);
  }
  return all.filter((e) => keep.has(e.id));
}

/** Handle one runner verify frame and build its reply. Exposed for tests. */
export async function answerVerifyFrame(
  deps: Omit<DesktopVerifyHubDeps, 'registry'>,
  userId: string,
  machineId: string,
  frame: RunnerVerifyFrame,
): Promise<HubVerifyReplyFrame> {
  const reply = (
    ok: boolean,
    extra: { error?: string; recordedId?: string; evidence?: VerifyEvidenceEntry[] } = {},
  ): HubVerifyReplyFrame => ({
    type: 'verify-reply',
    requestId: frame.requestId,
    sessionId: frame.sessionId,
    ok,
    ...(extra.error ? { error: extra.error } : {}),
    ...(extra.recordedId ? { recordedId: extra.recordedId } : {}),
    evidence: extra.evidence ?? [],
  });
  const session = deps.getSession(frame.sessionId);
  const target = session && !session.deleted_at ? desktopRunnerTarget(session) : null;
  // Missing, foreign and other-machine sessions read alike.
  if (
    !session ||
    !target ||
    target.machineId !== machineId ||
    deps.ownerOf(session.id) !== userId
  ) {
    return reply(false, { error: 'Session not found on the Hub.' });
  }
  const evidence = () =>
    evidenceForGate(deps.list(session.id), frame.features).map(toEvidenceEntry);
  try {
    if (frame.type === 'verify-evidence') return reply(true, { evidence: evidence() });
    const recordedId = await deps.store({
      sessionId: session.id,
      feature: { id: frame.featureId, name: frame.featureName, proof: frame.proof },
      result: frame.result,
      headSha: frame.headSha,
      fingerprint: frame.fingerprint,
      note: frame.note,
      createdBy: session.agent_id,
      screenshot: frame.screenshot
        ? {
            body: Buffer.from(frame.screenshot.data, 'base64'),
            contentType: frame.screenshot.mime,
          }
        : null,
    });
    return reply(true, { recordedId, evidence: evidence() });
  } catch (err) {
    return reply(false, {
      error: `The Hub could not store the evidence: ${(err as Error)?.message || 'unknown error'}`,
    });
  }
}

export function createDesktopVerifyHub(deps: DesktopVerifyHubDeps) {
  const logger = deps.logger ?? { warn: (m: string) => console.warn(m) };
  const onVerify = ({
    userId,
    machineId,
    frame,
  }: {
    userId: string;
    machineId: string;
    frame: RunnerVerifyFrame;
  }) => {
    void answerVerifyFrame(deps, userId, machineId, frame).then((reply) => {
      if (!deps.registry.sendVerifyReply(userId, machineId, reply)) {
        logger.warn(`[desktop-runner] verify reply for ${frame.sessionId} not delivered`);
      }
    });
  };
  deps.registry.on('verify', onVerify);
  return {
    dispose() {
      deps.registry.off('verify', onVerify);
    },
  };
}
