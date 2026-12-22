/**
 * Broadcast that tells a schedule's owner a scheduled deploy did not run as
 * planned. `notification-fanout.ts` maps it to an inbox notification; a system
 * owned schedule notifies everyone who can view the project. `projectMissing`
 * sends it straight to the owner, since project access can't be checked then.
 */
import type { DeploymentEnvironmentScheduleRow } from '../types.js';

export const DEPLOY_SCHEDULE_NOTICE_EVENT = 'deploy_schedule_notice';

/**
 * `late`: started, but after its time. `missed`: never started and will not be.
 * `not_started`: the attempt ended before a deployment existed.
 */
export type DeployScheduleNoticeKind = 'late' | 'missed' | 'not_started';

export interface DeployScheduleNotice {
  kind: DeployScheduleNoticeKind;
  slotMs: number;
  message: string;
  deploymentId?: string;
}

/** Slot time in the schedule's own timezone, e.g. "Dec 21, 11:35 PM EST". */
export function formatSlot(slotMs: number, timezone: string | null): string {
  return new Intl.DateTimeFormat('en-US', {
    timeZone: timezone ?? undefined,
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    timeZoneName: 'short',
  }).format(slotMs);
}

export function deployScheduleNoticeEvent(
  schedule: DeploymentEnvironmentScheduleRow,
  notice: DeployScheduleNotice,
  projectMissing = false,
): Record<string, unknown> {
  return {
    type: DEPLOY_SCHEDULE_NOTICE_EVENT,
    projectId: schedule.project_id,
    scheduleId: schedule.id,
    environment: schedule.environment_name,
    ownerUserId: schedule.owner_user_id,
    projectMissing,
    ...notice,
  };
}
