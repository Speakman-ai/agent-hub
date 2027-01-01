/** Requests that wait for a person, and those that ended without an answer getting through. */
import { START_EPIC_APPROVAL_ACTION } from '../agent-epic-start.js';
import {
  APP_ANNOUNCEMENT,
  CUSTOM_DOMAIN_CHANGE,
  PAYMENT_ACCOUNT_CHANGE,
  PLAN_CHANGE,
  PRODUCTION_DEPLOY,
  getAlwaysAskKind,
} from '../always-ask-kinds.js';
import { readProjectApprovals, type ApprovalRequest } from '../approvals-store.js';
import { registerReportSection, reportList } from '../operations-report-registry.js';
import { automaticWorkOwner } from '../project-autonomy.js';
import { SECURITY_FIX } from '../security-fix-event.js';
import type { Project } from '../types.js';
import { durationText, viewRoute, type ReportItem } from '../../shared/utils/operationsReport.js';

/** Their target names something of the Hub's. Any other can hold a customer's address. */
const NAMED_KINDS: readonly string[] = [
  PRODUCTION_DEPLOY,
  CUSTOM_DOMAIN_CHANGE,
  PAYMENT_ACCOUNT_CHANGE,
  PLAN_CHANGE,
  SECURITY_FIX,
];

export function approvalTitle({ askKind, action, target }: ApprovalRequest): string {
  if (askKind ? NAMED_KINDS.includes(askKind) : action === START_EPIC_APPROVAL_ACTION) {
    return `${action.charAt(0).toUpperCase()}${action.slice(1)} ${target}`;
  }
  return (askKind && getAlwaysAskKind(askKind)?.label) || 'An action of an agent';
}

function routeOf(project: Project, approval: ApprovalRequest): string {
  if (approval.sessionId && approval.agentId) {
    const params = { project: project.id, session: approval.sessionId, agent: approval.agentId };
    return `#/chat?${new URLSearchParams(params).toString()}`;
  }
  switch (approval.askKind) {
    case PRODUCTION_DEPLOY:
      return `#/deployments/${encodeURIComponent(project.id)}`;
    case CUSTOM_DOMAIN_CHANGE:
      return viewRoute(`project-settings:${project.id}:domain`);
    case PAYMENT_ACCOUNT_CHANGE:
    case PLAN_CHANGE:
      return viewRoute(`project-settings:${project.id}:billing`);
    case SECURITY_FIX:
      return `#/security/${encodeURIComponent(project.id)}`;
    case APP_ANNOUNCEMENT:
      return viewRoute(`project-settings:${project.id}:email`);
    default:
      return viewRoute(`kanban:${project.id}`);
  }
}

registerReportSection({
  key: 'approvals',
  title: 'Approvals',
  order: 60,
  read({ project, orgId, from, to, now }) {
    const { pending, unanswered, undelivered } = readProjectApprovals(orgId, project.id, from, to);
    const owner = automaticWorkOwner(project);
    const open = (list: ApprovalRequest[]): ReportItem[] =>
      list.map((approval) => ({
        title: approvalTitle(approval),
        detail: `Waiting for ${durationText(now - approval.requestedAt)}. Without an answer it is denied after a day.`,
        route: routeOf(project, approval),
      }));
    const ended = (approval: ApprovalRequest, detail: string): ReportItem => ({
      title: approvalTitle(approval),
      detail,
      at: new Date(approval.resolvedAt ?? approval.expiresAt).toISOString(),
    });
    // Only the person who was asked can answer.
    const ofOwner = pending.filter((a) => !owner || !a.userId || a.userId === owner);
    return {
      facts: [
        ...(unanswered.length > 0
          ? [`Requests denied after a day without an answer: ${unanswered.length}.`]
          : []),
        ...(undelivered.length > 0
          ? [`Answers of a person that could not be passed on: ${undelivered.length}.`]
          : []),
      ],
      figures: [
        {
          ...{ key: 'waiting', label: 'Waiting when this was made' },
          ...{ value: pending.length, unit: 'count' },
        },
        {
          ...{ key: 'unanswered', label: 'Denied after a day without an answer' },
          ...{ value: unanswered.length, unit: 'count' },
        },
        {
          ...{ key: 'undelivered', label: 'Answers that could not be passed on' },
          ...{ value: undelivered.length, unit: 'count' },
        },
      ],
      lists: [
        ...reportList('Waiting', open(pending)),
        ...reportList(
          'Denied after a day without an answer',
          unanswered.map((a) =>
            ended(a, `Asked ${durationText(a.resolvedAt! - a.requestedAt)} before.`),
          ),
        ),
        ...reportList(
          'Answers that could not be passed on',
          undelivered.map(({ approval, how }) => ended(approval, how)),
        ),
      ],
      waiting: open(ofOwner),
    };
  },
});
