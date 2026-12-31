import { useCallback, useEffect, useState } from 'react';
import {
  APPROVAL_REQUESTED_EVENT,
  APPROVAL_RESOLVED_EVENT,
  type ApprovalDecision,
  type ApprovalWire,
} from '../utils/approvals.js';
import type { LaunchOptionsWire } from '../utils/launchChoice.js';
import { LAUNCH_RUN_EVENT, type LaunchRunWire } from '../utils/launchRun.js';
import { useLoaded, useSave, type ListedProject } from './useProjectAutonomy.js';

/** One client's calls and event stream. Must keep its identity between renders. */
export interface LaunchRunSource {
  get: (projectId: string) => Promise<LaunchRunWire>;
  retry: (projectId: string) => Promise<unknown>;
  approval: (approvalId: string) => Promise<ApprovalWire>;
  /** Every server event. Returns what ends it. */
  subscribe: (listener: (event: Record<string, unknown>) => void) => () => void;
}

/** The request the launch waits for, when it was sent to this person. */
async function ownApproval(
  source: LaunchRunSource,
  id: string | null | undefined,
): Promise<ApprovalWire | null> {
  if (!id) return null;
  try {
    const approval = await source.approval(id);
    return approval.status === 'pending' ? approval : null;
  } catch (err) {
    // Someone else's.
    if ([403, 404].includes(Number((err as { status?: unknown })?.status))) return null;
    throw err;
  }
}

/** The launch of a project, kept up to date by the server's events. */
export function useLaunchRun(
  source: LaunchRunSource,
  project: ListedProject | null | undefined,
  revision: unknown,
) {
  const load = useCallback(
    async (projectId: string) => {
      const run = await source.get(projectId);
      return { run, approval: await ownApproval(source, run.waitingOn?.approvalId) };
    },
    [source],
  );
  const { projectId, data, failed, reload } = useLoaded(load, project, revision);
  const { busy, problem, save } = useSave(reload, undefined);
  const [answer, setAnswer] = useState<{ id: string; decision: ApprovalDecision | null } | null>(
    null,
  );

  useEffect(() => {
    if (!projectId) return undefined;
    return source.subscribe((event) => {
      const ours = event.type === LAUNCH_RUN_EVENT && event.projectId === projectId;
      const answered =
        event.type === APPROVAL_REQUESTED_EVENT || event.type === APPROVAL_RESOLVED_EVENT;
      if (ours || answered) void reload();
    });
  }, [source, projectId, reload]);

  const approval = data?.approval && data.approval.id !== answer?.id ? data.approval : null;
  const waiting = data?.run.waitingOn;
  const goesOn =
    !!answer &&
    !!waiting?.code.endsWith('_approval') &&
    (!waiting.approvalId || waiting.approvalId === answer.id);
  return {
    run: data?.run ?? null,
    failed,
    reload,
    busy,
    problem,
    approval,
    /** The answer just given here, until the launch has gone on with it. */
    answered: goesOn ? answer.decision : null,
    onSettled: (id: string, decision: ApprovalDecision | null) => {
      setAnswer({ id, decision });
      void reload();
    },
    retry: () => save(() => source.retry(projectId!)),
  };
}

/**
 * What New Project may offer. Null until it is known, when this Hub cannot host apps,
 * and when it does not answer, as an older one: then there is no launch to choose.
 */
export function useLaunchOptions(load: () => Promise<LaunchOptionsWire>): LaunchOptionsWire | null {
  const [options, setOptions] = useState<LaunchOptionsWire | null>(null);
  useEffect(() => {
    let current = true;
    load().then(
      (loaded) => current && setOptions(loaded.available ? loaded : null),
      () => {},
    );
    return () => {
      current = false;
    };
  }, [load]);
  return options;
}
