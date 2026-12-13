/**
 * The subject scope of a proactive fact: the stable thing it is about, which
 * outlives one occurrence (a project, deploy environment, session, card,
 * sender, todo). "Don't message me about this again" stores this scope with
 * the offer kind, so later facts of the same kind and scope are never offered.
 *
 * Scopes are built only from the fact's typed ids and structured detail,
 * never from model output. The label is the readable name the settings list
 * and the hub prompt show, e.g. "Deploy failures on staging in Shop".
 */
import type {
  ProactiveOfferKind,
  ProactiveOfferTarget,
} from '../../shared/utils/serverAgentProactive.js';

export interface SubjectScope {
  /** `<field>:<value>`; equal scopes are the same subject. */
  scope: string;
  label: string;
}

/** The parts of a fact (or of a stored offer's fact) the scope reads. */
export interface ScopeSource {
  kind: ProactiveOfferKind;
  target: ProactiveOfferTarget;
  detail?: Record<string, unknown> | null;
  summary?: string | null;
}

const LABEL_NAME_MAX = 60;

/** Label text from fact data: one line, no backticks or quotes, clipped. */
function name(value: unknown): string {
  if (typeof value !== 'string') return '';
  const clean = value
    .replace(/[`"“”]/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
  return clean.length > LABEL_NAME_MAX ? `${clean.slice(0, LABEL_NAME_MAX - 1)}…` : clean;
}

/** The first double-quoted run in a fact summary (titles and names are quoted there). */
function quoted(summary: string | null | undefined): string {
  const m = /"([^"]+)"/.exec(summary ?? '');
  return m ? name(m[1]) : '';
}

/** `ana@example.com` from `Ana <ana@example.com>`, else the trimmed value. */
export function senderAddress(from: string): string {
  const angle = /<([^<>\s]+@[^<>\s]+)>/.exec(from);
  if (angle) return angle[1].toLowerCase();
  const bare = /[^\s<>"']+@[^\s<>"']+/.exec(from);
  return (bare ? bare[0] : from).trim().toLowerCase();
}

/** Recurring Google Calendar instances are `<baseId>_<instant>`. */
function baseEventId(id: string): string {
  const i = id.indexOf('_');
  return i > 0 ? id.slice(0, i) : id;
}

function str(v: unknown): string {
  return typeof v === 'string' ? v.trim() : '';
}

/** The fact's subject scope, or null when it carries nothing stable to scope to. */
export function subjectScopeOf(src: ScopeSource): SubjectScope | null {
  const t = src.target ?? {};
  const d = src.detail ?? {};
  const project = name(d.project) || t.projectId || '';
  const inProject = project ? ` in ${project}` : '';
  const title = quoted(src.summary);
  switch (src.kind) {
    case 'finalize_failed':
      return t.sessionId
        ? {
            scope: `session:${t.sessionId}`,
            label: `Failed Finalize runs on ${title ? `session '${title}'` : 'this session'}`,
          }
        : null;
    case 'ci_failed':
      return t.projectId
        ? { scope: `project:${t.projectId}`, label: `Failed CI${inProject}` }
        : null;
    case 'session_needs_input':
      return t.sessionId
        ? {
            scope: `session:${t.sessionId}`,
            label: `Session '${title || t.sessionId}' waiting on you`,
          }
        : null;
    case 'session_stuck':
      return t.sessionId
        ? { scope: `session:${t.sessionId}`, label: `Session '${title || t.sessionId}' stuck` }
        : null;
    case 'pr_review':
      return t.cardId
        ? { scope: `card:${t.cardId}`, label: `PR review for card '${title || t.cardId}'` }
        : null;
    case 'stale_card':
      return t.cardId
        ? { scope: `card:${t.cardId}`, label: `Card '${title || t.cardId}' sitting In Progress` }
        : null;
    case 'idle_epic':
      return t.epicId
        ? { scope: `epic:${t.epicId}`, label: `Idle epic '${title || t.epicId}'` }
        : null;
    case 'email_reply': {
      // `fromAddress` is taken from the full header; `from` (clipped for
      // display) and the summary are fallbacks for offers stored before it.
      const from =
        str(d.fromAddress) ||
        str(d.from) ||
        (/^Email from (.+?) "/.exec(src.summary ?? '')?.[1] ?? '').trim();
      if (!from) return null;
      const address = senderAddress(from);
      return { scope: `sender:${address}`, label: `Emails from ${name(address)}` };
    }
    case 'meeting_prep':
      return t.eventId
        ? {
            scope: `event:${t.accountId ?? ''}:${baseEventId(t.eventId)}`,
            label: `Prep for '${title || 'this meeting'}'`,
          }
        : null;
    case 'calendar_conflict': {
      if (!t.eventId || !t.secondEventId) return null;
      const pair = [
        `${t.accountId ?? ''}:${baseEventId(t.eventId)}`,
        `${t.secondAccountId ?? t.accountId ?? ''}:${baseEventId(t.secondEventId)}`,
      ].sort();
      return {
        scope: `events:${pair.join('|')}`,
        label: `Conflicts with '${title || 'this meeting'}'`,
      };
    }
    case 'infra_alert':
      return t.alertId
        ? { scope: `alert:${t.alertId}`, label: `Infra alert '${title || t.alertId}'${inProject}` }
        : null;
    case 'deploy_failed': {
      // Identity from the full environment name; display clipping is label-only.
      const env = str(d.environment);
      if (!t.projectId || !env) return null;
      return {
        scope: `deploy:${t.projectId}:${env}`,
        label: `Deploy failures on ${name(env)}${inProject}`,
      };
    }
    case 'aws_sso_expiring': {
      const url = str(d.startUrl);
      return url ? { scope: `sso:${url}`, label: `AWS sign-in expiry for ${name(url)}` } : null;
    }
    case 'todo_overdue':
      return t.todoId
        ? { scope: `todo:${t.todoId}`, label: `Overdue todo '${title || t.todoId}'` }
        : null;
    case 'follow_up':
      if (t.todoId)
        return { scope: `todo:${t.todoId}`, label: `Follow-ups on '${title || 'this todo'}'` };
      if (t.reminderId) {
        return {
          scope: `reminder:${t.reminderId}`,
          label: `Follow-ups on reminder '${title || t.reminderId}'`,
        };
      }
      return null;
    default:
      return null;
  }
}
