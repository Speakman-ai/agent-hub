/**
 * The `devtools` tool's JavaScript debugger ops (shared/utils/devtoolsDebugger.ts):
 * the site policy decides here, through the same `DevtoolsSitePolicy` the
 * other ops use, before the op reaches Electron.
 *
 * Per op, by `devtoolsDebuggerActionKind`:
 * - Loopback pages are open for every op.
 * - `pause` (breakpoints, pause on exceptions, pause now) and `evaluate`
 *   (evaluation in a frame, and breakpoints with a condition or log message,
 *   which run that expression in the page): an approval on every site the
 *   human has not allowed.
 * - `read_sensitive` (scope variables, which hold what the page has in
 *   memory): an approval on an `ask` site.
 * - `read` (stack, stepping, waiting for a pause): refused on a blocked site.
 * - `none` (resume, listing and removing breakpoints, status): never
 *   refused, so the agent can always let a page run; on a page the agent may
 *   not read, only its own state comes back.
 *
 * The audit log records op, origin, kind and outcome; expressions only as a
 * length and a short hash.
 */
import { createHash } from 'crypto';
import { logBrowserToolAudit } from '../browser-tool-audit.js';
import type { BrowserGateResult } from '../browser-domain-policy.js';
import {
  NO_SITE_POLICY,
  authorizeWithGate,
  classifyDevtoolsOrigin,
  type DevtoolsSiteCheck,
} from './devtools-site-policy.js';
import {
  errorMarkdown,
  finish,
  originOf,
  refusalMarkdown,
  tabLabel,
  tabRefusal,
  trailer,
  type DevtoolsStepDeps,
  type DevtoolsStepOutcome,
  type SiteRefusal,
} from './devtools-react.js';
import { landedRefusal } from './devtools-control-react.js';
import { devtoolsApprovalAction } from '../../shared/utils/devtoolsControl.js';
import {
  devtoolsDebuggerActionKind,
  formatDebuggerData,
  type DevtoolsDebuggerAction,
  type DevtoolsDebuggerData,
} from '../../shared/utils/devtoolsDebugger.js';
import {
  tabSiteOrigin,
  type DevtoolsActionKind,
  type DevtoolsResult,
  type DevtoolsTabInfo,
} from '../../shared/utils/devtoolsTool.js';

function hash(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 12);
}

function cut(text: string, max: number): string {
  const t = text.replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max)}…` : t;
}

/** What the audit log records of an op's arguments: never expressions. */
export function debuggerAuditArgs(a: DevtoolsDebuggerAction): string {
  switch (a.op) {
    case 'set_breakpoint':
      return [
        a.file ? `file_sha=${hash(a.file)}` : `url_sha=${hash(a.url ?? '')}`,
        `line=${a.line}`,
        a.condition ? `condition_chars=${a.condition.length} sha=${hash(a.condition)}` : null,
        a.log ? `log_chars=${a.log.length} sha=${hash(a.log)}` : null,
        a.keep ? 'keep' : null,
      ]
        .filter(Boolean)
        .join(' ');
    case 'evaluate_on_frame':
      return `frame=${a.frame} chars=${a.expression.length} sha=${hash(a.expression)}`;
    case 'scope':
      return `frame=${a.frame}${a.path ? ` path_depth=${a.path.length}` : ''}`;
    case 'pause_on_exceptions':
      return a.state;
    case 'remove_breakpoint':
      return `id=${a.id}`;
    default:
      return '';
  }
}

/** What the approval card says the op does. */
export function debuggerDescription(a: DevtoolsDebuggerAction, site: string): string {
  const on = `on ${site} in the debug browser`;
  switch (a.op) {
    case 'set_breakpoint': {
      const at = a.file ? `${a.file}:${a.line}` : `${cut(a.url ?? '', 120)}:${a.line}`;
      if (a.log) {
        return `Add a logpoint at ${at} ${on} that runs this in the page: ${cut(a.log, 200)}${a.condition ? ` (when ${cut(a.condition, 120)})` : ''}`;
      }
      return `Pause the page at a breakpoint at ${at} ${on}${a.condition ? `, when this expression is true: ${cut(a.condition, 200)}` : ''}`;
    }
    case 'pause_on_exceptions':
      return `Pause the page on ${a.state === 'uncaught' ? 'uncaught' : 'all'} exceptions ${on}`;
    case 'pause':
      return `Pause the page's JavaScript ${on}`;
    case 'evaluate_on_frame':
      return `Run this in the paused page ${on}: ${cut(a.expression, 300)}`;
    case 'scope':
      return `Read the variables of the paused page ${on}${a.pathText ? ` (${cut(a.pathText, 80)})` : ''}`;
    default:
      return `${a.op} ${on}`;
  }
}

/** Of a result on a page the agent may not read, what is the agent's own. */
export function debuggerAgentOwnedData(d: DevtoolsDebuggerData): DevtoolsDebuggerData {
  return {
    op: d.op,
    summary: d.summary,
    ...(d.settings ? { settings: d.settings } : {}),
    ...(d.breakpoints ? { breakpoints: d.breakpoints.map((b) => ({ ...b, locations: [] })) } : {}),
  };
}

/** The site an op is judged by: the tab's document origin, else its URL. */
function siteOf(tab: DevtoolsTabInfo): string {
  const origin = tabSiteOrigin(tab);
  return origin ? `${origin}/` : tab.url || 'about:blank';
}

export async function runDevtoolsDebuggerStep(
  sessionId: string,
  action: DevtoolsDebuggerAction,
  deps: DevtoolsStepDeps,
): Promise<DevtoolsStepOutcome> {
  const audit = deps.audit ?? logBrowserToolAudit;
  const op = action.op;
  const kind = devtoolsDebuggerActionKind(action);
  const args = debuggerAuditArgs(action);
  const done = (
    out: DevtoolsStepOutcome,
    outcome: string,
    url: string | null,
  ): DevtoolsStepOutcome => {
    audit({
      chatSessionId: sessionId,
      op: `devtools:${op}`,
      ok: out.hostExit === 0,
      hostExit: out.hostExit,
      detail: `kind=${kind} ${outcome}${args ? ` ${args}` : ''}`,
      ...(url ? { urlSnippet: originOf(url) ?? undefined } : {}),
    });
    return out;
  };
  const drive = deps.context!.drive;
  let policy = deps.sitePolicy ? await deps.sitePolicy.snapshot() : NO_SITE_POLICY;

  const refuse = (refusal: SiteRefusal, what: string, at: string | null) =>
    done(
      {
        markdown: refusalMarkdown(op, what, refusal),
        hostExit: 1,
        hostDetail:
          refusal.reason === 'blocked'
            ? 'blocked_domain'
            : refusal.reason === 'unknown_origin'
              ? 'unknown_origin'
              : 'hub_policy_unavailable',
        haltRemaining: `devtools ${op} on ${refusal.site} was refused (${refusal.reason})`,
      },
      refusal.reason,
      at,
    );
  const refused = (verdict: Extract<BrowserGateResult, { proceed: false }>, at: string) =>
    done(
      {
        markdown: verdict.markdown,
        hostExit: 1,
        hostDetail: verdict.hostDetail,
        haltRemaining: verdict.halt,
      },
      verdict.hostDetail,
      at,
    );
  const failed = (r: Extract<DevtoolsResult, { ok: false }>, at: string | null) =>
    done(
      {
        markdown: errorMarkdown(op, r),
        hostExit: r.code === 'no_window' ? 2 : 1,
        hostDetail: r.code,
      },
      r.code,
      at,
    );
  const answer = (r: DevtoolsResult, at: string | null, notice?: string) => {
    if (!r.ok) {
      const refusedTab = r.tab ? landedRefusal(r.tab, policy) : null;
      if (refusedTab && r.tab) {
        return done(
          {
            markdown: refusalMarkdown(
              op,
              `The ${op} did not complete (${r.code}), and tab ${r.tab.id} is on a page the agent may not read, so the error's details are not shown`,
              refusedTab,
            ),
            hostExit: 1,
            hostDetail: r.code,
          },
          `${r.code}_on_${refusedTab.reason}`,
          null,
        );
      }
      return failed(r, at);
    }
    if (r.data.op !== op) {
      return failed(
        { ok: false, op, code: 'failed', error: 'The browser answered a different op.' },
        at,
      );
    }
    const data = r.data as DevtoolsDebuggerData;
    const tab = r.tab;
    const landed = tab ? landedRefusal(tab, policy) : null;
    if (landed && tab) {
      // Only the agent's own state: no locations, frames, values or notes from the page.
      const lines = [
        `## Devtools: ${op}`,
        '',
        ...formatDebuggerData(debuggerAgentOwnedData(data)),
        '',
        `Tab ${tab.id} is on ${landed.site}, which the agent may not read, so where the page is paused and what it holds are not shown.`,
      ];
      return done(
        { markdown: finish(lines.join('\n')), hostExit: kind === 'none' ? 0 : 1, hostDetail: op },
        kind === 'none' ? 'ok' : `landed_${landed.reason}`,
        null,
      );
    }
    const lines = [`## Devtools: ${op}${tabLabel(tab)}`, '', ...formatDebuggerData(data)];
    if (notice) lines.splice(3, 0, notice);
    lines.push(...trailer(tab));
    return done(
      { markdown: finish(lines.join('\n')), hostExit: 0, hostDetail: op },
      'ok',
      tab?.url ?? at,
    );
  };

  const listed = await drive(sessionId, { op: 'tabs' });
  if (!listed.ok) return failed(listed, null);
  const tabs = listed.data.op === 'tabs' ? listed.data.tabs : [];
  const target =
    action.tab !== undefined ? tabs.find((t) => t.id === action.tab) : tabs.find((t) => t.active);
  if (!target) {
    const error =
      action.tab !== undefined
        ? `No tab ${action.tab}. Open tabs: ${tabs.map((t) => t.id).join(', ') || 'none'}. List them with {"op":"tabs"}.`
        : 'The Browser view has no open tab. Open one with {"op":"new_tab","url":"…"}.';
    return failed({ ok: false, op, code: 'no_tab', error }, null);
  }
  const pinned = { ...action, tab: target.id } as DevtoolsDebuggerAction;
  const url = target.url;

  // Letting a page run, and the agent's own breakpoint list, never wait on policy.
  if (kind === 'none') return answer(await drive(sessionId, pinned), url);

  const origin = tabSiteOrigin(target);
  const tabNow = () => tabRefusal(target, policy);
  {
    const refusal = tabNow();
    if (refusal) return refuse(refusal, `Tab ${target.id}`, url);
  }
  let notice: string | undefined;
  if (kind !== 'read') {
    const check: DevtoolsSiteCheck = {
      kind: kind as DevtoolsActionKind,
      action: devtoolsApprovalAction(kind as DevtoolsActionKind),
      url: siteOf(target),
      description: debuggerDescription(action, origin ?? (url || 'a blank page')),
    };
    const verdict = deps.sitePolicy
      ? await deps.sitePolicy.authorize(check)
      : await authorizeWithGate(undefined, check);
    if (!verdict.proceed) return refused(verdict, url);
    notice = verdict.notice;
    if (deps.sitePolicy && classifyDevtoolsOrigin(check.url) !== 'loopback') {
      policy = await deps.sitePolicy.snapshot();
      const after = tabNow();
      if (after) return refuse(after, `Tab ${target.id}`, url);
    }
  }
  return answer(await drive(sessionId, pinned, { expectOrigin: origin }), url, notice);
}
