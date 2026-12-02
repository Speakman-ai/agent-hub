import type { CloudFinalizeAutomation } from './api';
import { parseFinalizeTimelineMetadata } from '@shared/utils/finalizeTimeline';
import { sessionWorksInPlace } from './sessionDerivedState';

export const CLOUD_FINALIZE_AUTOMATION_OPTIONS: Array<{
  value: CloudFinalizeAutomation;
  label: string;
  description: string;
}> = [
  { value: 'manual', label: 'Build', description: 'The cloud session waits for you to finalize.' },
  {
    value: 'review',
    label: 'Build and Review',
    description: 'Review and checks run in the cloud; you push.',
  },
  {
    value: 'push',
    label: 'Build and Push',
    description: 'Review, checks, then push and open a pull request. No merge.',
  },
  {
    value: 'merge',
    label: 'Auto Merge',
    description: 'Review, checks, push, and merge when everything passes.',
  },
];

export const DEFAULT_CLOUD_FINALIZE_AUTOMATION: CloudFinalizeAutomation = 'merge';

export const CLOUD_HANDOFF_LOCK_COPY =
  'Handed off to the cloud. Start a new local session for more work.';

export const CLOUD_HANDOFF_PENDING_COPY =
  'The branch was pushed but the cloud handoff is not confirmed yet. Click Finalize to finish it. Agent turns are paused until then.';

const STATUS_LABELS: Record<string, string> = {
  provisioning: 'Setting up the cloud session',
  finalize_started: 'Finalize started',
  queued: 'Queued',
  rebasing: 'Rebasing',
  reviewing: 'Reviewing',
  running: 'Running checks',
  dispatching: 'Fixing failures',
  pushing: 'Pushing',
  ready_to_push: 'Ready to push',
  pushed: 'Pushed',
  succeeded: 'Passed',
  failed: 'Failed',
  timed_out: 'Timed out',
  infra_error: 'Infrastructure error',
  cancelled: 'Cancelled',
  stalled_no_response: 'Stalled',
  disputed: 'Disputed',
};

export function cloudFinalizeStatusLabel(status: string | null | undefined): string {
  if (!status) return 'Waiting for the cloud session';
  return STATUS_LABELS[status] ?? status.replace(/_/g, ' ');
}

export type CloudStatusTone = 'pending' | 'good' | 'bad';

export function cloudFinalizeStatusTone(status: string | null | undefined): CloudStatusTone {
  if (status === 'pushed' || status === 'succeeded' || status === 'ready_to_push') return 'good';
  if (
    status === 'failed' ||
    status === 'timed_out' ||
    status === 'infra_error' ||
    status === 'cancelled' ||
    status === 'stalled_no_response' ||
    status === 'disputed'
  ) {
    return 'bad';
  }
  return 'pending';
}

/**
 * The cloud run stopped and waits for a person: a disputed review, a fix loop
 * nobody answered, or checks that passed and wait for someone to push.
 */
export function cloudFinalizeNeedsPerson(status: string | null | undefined): boolean {
  return status === 'disputed' || status === 'stalled_no_response' || status === 'ready_to_push';
}

/** The run ended without shipping. */
export function cloudFinalizeFailed(status: string | null | undefined): boolean {
  return cloudFinalizeStatusTone(status) === 'bad' && !cloudFinalizeNeedsPerson(status);
}

/** Headline for a failed handoff attempt. */
export function cloudFailureTitle(failure: {
  step: string | null;
  reason: string | null;
  code: string;
}): string {
  if (failure.code === 'head_mismatch') return 'The remote branch moved after your push';
  if (failure.step === 'push') {
    switch (failure.reason) {
      case 'diverged':
        return 'Push rejected: the remote branch has other commits';
      case 'auth':
        return 'Push refused: sign in again';
      case 'remote_missing':
        return 'Push failed: repository not found';
      case 'network':
        return 'Push failed: could not reach the remote';
      case 'timeout':
        return 'Push did not finish in time';
      default:
        return 'Push rejected';
    }
  }
  if (failure.code === 'signed_out') return 'Signed out of the remote Hub';
  if (failure.step === 'handoff') return 'Pushed, but the handoff did not go through';
  return 'Could not reach the remote Hub';
}

export const CLOUD_POLL_INITIAL_MS = 5_000;
export const CLOUD_POLL_MAX_MS = 60_000;

/** Next poll delay: grow while nothing changes, reset when the status moves. */
export function nextCloudPollDelay(prevDelay: number, statusChanged: boolean, failed = false) {
  if (statusChanged && !failed) return CLOUD_POLL_INITIAL_MS;
  return Math.min(Math.round(prevDelay * 1.5), CLOUD_POLL_MAX_MS);
}

export function shortSha(sha: string | null | undefined): string {
  return sha ? sha.slice(0, 10) : '';
}

/**
 * Where cloud Finalize shows up for a session. The card follows the stored
 * handoff, so it is offered for every in-place desktop session (it renders
 * nothing without one), including after the project is unlinked. Only
 * starting a new handoff needs the project's current remote link.
 */
export function cloudFinalizeSurfaces(
  session: any,
  project: any,
  isLocalDeployment: boolean,
): { card: boolean; finalizeButton: boolean } {
  const inPlace = !!session && sessionWorksInPlace(session, project, isLocalDeployment);
  // Handoff pushes to the Hub-hosted repo, so GitHub-linked projects get no button yet.
  const hubLinked = !!project?.remoteLink && project.remoteLink.source !== 'github';
  return { card: inPlace, finalizeButton: inPlace && hubLinked };
}

/**
 * Where the card's link goes: the cloud session, opened on the recorded
 * Finalize run (`run=` in the chat hash) when there is one.
 */
export function cloudRunUrl(handoff: {
  sessionUrl: string | null;
  finalizeRunId: string | null;
}): string | null {
  const { sessionUrl, finalizeRunId } = handoff;
  if (!sessionUrl) return null;
  if (!finalizeRunId) return sessionUrl;
  const run = `run=${encodeURIComponent(finalizeRunId)}`;
  const hashAt = sessionUrl.indexOf('#');
  if (hashAt < 0) return `${sessionUrl}#/chat?${run}`;
  return sessionUrl.slice(hashAt).includes('?') ? `${sessionUrl}&${run}` : `${sessionUrl}?${run}`;
}

/**
 * The last transcript message a Finalize run wrote (its terminal, summary or
 * latest round block), or null when the run left none in these messages.
 */
export function findFinalizeRunMessageId(
  messages: ReadonlyArray<{ id?: unknown; metadata?: unknown }>,
  runId: string,
): string | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const meta = parseFinalizeTimelineMetadata(messages[i]?.metadata);
    const id = meta ? (meta.runId ?? meta.run_id) : null;
    if (id === runId && messages[i].id != null) return String(messages[i].id);
  }
  return null;
}
