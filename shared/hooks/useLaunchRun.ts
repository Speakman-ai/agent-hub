import { useCallback, useEffect, useRef, useState } from 'react';
import {
  canContinue,
  currentStepId,
  toProvisioningPayload,
  withLaunchOffer,
} from '../utils/adaptiveQuestionnaire.js';
import {
  APPROVAL_REQUESTED_EVENT,
  APPROVAL_RESOLVED_EVENT,
  type ApprovalDecision,
  type ApprovalWire,
} from '../utils/approvals.js';
import {
  LAUNCH_OFFER_LOADING,
  launchOfferFrom,
  wantsLaunch,
  type LaunchOffer,
  type LaunchOptionsWire,
} from '../utils/launchChoice.js';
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
 * What New Project may offer, and how to ask again. `refresh` resolves to the new answer;
 * meanwhile the offer is `loading`.
 */
export function useLaunchOptions(load: () => Promise<LaunchOptionsWire>) {
  const [offer, setOffer] = useState<LaunchOffer>(LAUNCH_OFFER_LOADING);
  const asked = useRef(0);
  const refresh = useCallback(async (): Promise<LaunchOffer> => {
    const nth = ++asked.current;
    setOffer(LAUNCH_OFFER_LOADING);
    let answer: LaunchOffer;
    try {
      answer = launchOfferFrom(await load());
    } catch {
      answer = { state: 'unknown' };
    }
    if (nth === asked.current) setOffer(answer);
    return answer;
  }, [load]);
  useEffect(() => {
    void refresh();
    return () => {
      asked.current++;
    };
  }, [refresh]);
  return { offer, refresh };
}

/**
 * Sends the wizard's draft. An ordinary project goes out at once. For a launch the Hub is
 * asked again first, because what it offers may have changed since the step was answered;
 * when it did, nothing is sent and the wizard shows the new offer.
 */
export function useDraftSubmit(
  stored: any,
  offer: LaunchOffer,
  refresh: (() => Promise<LaunchOffer>) | undefined,
  send: (payload: ReturnType<typeof toProvisioningPayload>) => void,
) {
  const latest = useRef({ stored, send });
  latest.current = { stored, send };
  const pending = useRef<object | null>(null);
  const cancel = useCallback(() => {
    pending.current = null;
  }, []);
  useEffect(() => cancel, [cancel]);

  const submit = () => {
    const sendWith = (known: LaunchOffer) => {
      const draft = withLaunchOffer(latest.current.stored, known);
      if (currentStepId(draft) !== 'review' || !canContinue(draft, known)) return;
      latest.current.send(toProvisioningPayload(draft));
    };
    if (!refresh || !wantsLaunch(stored.launch)) return sendWith(offer);
    if (pending.current || !canContinue(withLaunchOffer(stored, offer), offer)) return;
    const own = {};
    pending.current = own;
    void refresh().then((answer) => {
      if (pending.current !== own) return;
      pending.current = null;
      sendWith(answer);
    });
  };
  return { submit, cancel };
}
