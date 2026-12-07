/**
 * The `devtools` tool's control, evaluate, interception and emulation ops
 * (shared/utils/devtoolsControl.ts): the site policy decides here, before
 * the op reaches Electron, through the same `DevtoolsSitePolicy` the read
 * ops use, so a desktop-run session asks its Hub and a local one the local
 * profile.
 *
 * Per op, by its kind (`DEVTOOLS_CONTROL_OP_KINDS`):
 * - Loopback pages are open for every op.
 * - `navigate`: the destination is judged; a blocked site is refused, an
 *   unreadable policy refuses every site off loopback. back and forward
 *   have no destination before they run.
 * - `read`: the tab's site; refused when blocked.
 * - `input`: the tab's site; refused when blocked, an approval on an `ask` site.
 * - `evaluate`, `write_storage`, `intercept`: the tab's site; an approval
 *   on every site the human has not allowed. `evaluate` in a frame is judged
 *   by that frame's own site instead (resolved first through `frames`), and
 *   the browser runs it only while the frame still shows that site.
 * - `none`: no check (tab switching, the agent's own state).
 *
 * Every op that ran is checked again on the page it left the tab on: if a
 * click or navigation landed on a refused site, its title and content are
 * not shown and the rest of the batch stops.
 *
 * The audit log gets the op, origin, kind and outcome; typed text, cookie
 * values and scripts only as a length and a short hash.
 */
import { createHash } from 'crypto';
import { logBrowserToolAudit, redactUrlForBrowserAudit } from '../browser-tool-audit.js';
import {
  NO_SITE_POLICY,
  authorizeWithGate,
  classifyDevtoolsOrigin,
  type DevtoolsSiteCheck,
} from './devtools-site-policy.js';
import type { BrowserGateResult } from '../browser-domain-policy.js';
import {
  DEBUG_BROWSER_SURFACE,
  errorMarkdown,
  finish,
  originOf,
  refusalMarkdown,
  siteRefusal,
  tabLabel,
  tabRefusal,
  type DevtoolsStepDeps,
  type DevtoolsStepOutcome,
  type DevtoolsSurface,
  type SiteRefusal,
} from './devtools-react.js';
import {
  controlBadgeText,
  emulationText,
  throttleText,
  describeInterceptRule,
  devtoolsApprovalAction,
  devtoolsControlOpKind,
  type DevtoolsControlAction,
  type DevtoolsControlData,
  type DevtoolsControlStatus,
  type DevtoolsDialogInfo,
  type DevtoolsFrameInfo,
} from '../../shared/utils/devtoolsControl.js';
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

/** What the audit log records of an op's arguments: never typed text, values or scripts. */
export function controlAuditArgs(a: DevtoolsControlAction): string {
  switch (a.op) {
    case 'type':
      return `chars=${a.text.length} sha=${hash(a.text)}${a.submit ? ' submit' : ''}`;
    case 'evaluate':
      return `chars=${a.expression.length} sha=${hash(a.expression)}${a.frame ? ' frame' : ''}`;
    case 'set_cookie':
      return `cookie=${a.name} value_chars=${a.value.length}${a.domain ? ` domain=${a.domain}` : ''}`;
    case 'delete_cookie':
      return `cookie=${a.name}${a.domain ? ` domain=${a.domain}` : ''}`;
    case 'set_storage':
      return `${a.kind} key_sha=${hash(a.key)} value_chars=${a.value.length}`;
    case 'remove_storage':
      return `${a.kind} key_sha=${hash(a.key)}`;
    case 'clear_storage':
      return a.kinds.join(',');
    case 'intercept':
      return `${a.rule.action} url_sha=${hash(a.rule.url)}${a.rule.body !== undefined ? ` body_chars=${a.rule.body.length}` : ''}`;
    case 'intercept_remove':
      return `id=${a.id}`;
    case 'upload':
      return `files=${a.files.length}`;
    case 'press':
      return `keys=${a.keys.length}`;
    case 'throttle':
      return `network=${a.network === undefined ? '-' : (a.network?.preset ?? (a.network ? 'custom' : 'off'))} cpu=${a.cpuRate === undefined ? '-' : (a.cpuRate ?? 'off')}`;
    case 'emulate':
      return Object.keys(a)
        .filter((k) => k !== 'op' && k !== 'tab')
        .join(',');
    default:
      return '';
  }
}

/** What the approval card says the op does. Scripts show their start, typed text only its length. */
export function controlDescription(
  a: DevtoolsControlAction,
  site: string,
  embeddedIn?: string,
  place = DEBUG_BROWSER_SURFACE.place,
): string {
  const on = embeddedIn
    ? `in a frame of ${site} embedded in ${embeddedIn} in ${place}`
    : `on ${site} in ${place}`;
  switch (a.op) {
    case 'click':
      return `Click ${JSON.stringify(cut(a.target, 80))} ${on}`;
    case 'hover':
      return `Move the pointer over ${JSON.stringify(cut(a.target, 80))} ${on}`;
    case 'type':
      return `Type ${a.text.length} character(s)${a.target ? ` into ${JSON.stringify(cut(a.target, 80))}` : ''}${a.submit ? ' and press Enter' : ''} ${on}`;
    case 'select':
      return `Choose ${a.values.map((v) => JSON.stringify(cut(v, 40))).join(', ')} in ${JSON.stringify(cut(a.target, 80))} ${on}`;
    case 'press':
      return `Press ${a.keyNames.slice(0, 10).join(', ')} ${on}`;
    case 'upload':
      return `Upload ${a.files.map((f) => JSON.stringify(cut(f, 80))).join(', ')} from the session worktree ${on}`;
    case 'dialog':
      return `${a.accept ? 'Accept' : 'Dismiss'} a page dialog ${on}`;
    case 'evaluate':
      return `Run this script ${on}${a.frame && !embeddedIn ? ` (frame ${JSON.stringify(cut(a.frame, 60))})` : ''}: ${cut(a.expression, 300)}`;
    case 'set_cookie':
      return `Set cookie ${a.name} ${on}`;
    case 'delete_cookie':
      return `Delete cookie ${a.name} ${on}`;
    case 'set_storage':
      return `Write ${a.kind}Storage key ${JSON.stringify(cut(a.key, 60))} ${on}`;
    case 'remove_storage':
      return `Remove ${a.kind}Storage key ${JSON.stringify(cut(a.key, 60))} ${on}`;
    case 'clear_storage':
      return `Clear ${a.kinds.join(', ')} ${on}`;
    case 'intercept':
      return `Intercept requests (${cut(describeInterceptRule(a.rule), 200)}) made by the page ${on}, and by its embedded frames and workers whatever their own site`;
    default:
      return `${a.op} ${on}`;
  }
}

function statusLines(s: DevtoolsControlStatus): string[] {
  const lines: string[] = [];
  lines.push(
    s.rules.length ? `Interception rules (${s.rules.length}):` : 'Interception rules: none.',
  );
  for (const r of s.rules) lines.push(`  ${describeInterceptRule(r)} · ${r.hits} hit(s)`);
  if (s.rules.length && s.reach) {
    lines.push(
      `Rules reach the page, ${s.reach.frames} out-of-process iframe(s), ${s.reach.workers} worker(s) and ${s.reach.serviceWorkers} service worker(s) attached now.`,
    );
  }
  if (s.serviceWorkerBypass) lines.push('Page requests skip the service worker (bypass on).');
  lines.push(`Emulation: ${emulationText(s.emulation)}.`);
  lines.push(`Throttling: ${throttleText(s.throttle)}.`);
  if (s.dialog) lines.push(`Open dialog: ${s.dialog.type} "${cut(s.dialog.message, 200)}".`);
  const badge = controlBadgeText(s);
  if (badge)
    lines.push(`The Browser view shows "${badge}" with a Reset button the human can press.`);
  return lines;
}

/** The observation lines of a control op that ran. */
export function formatControlData(
  tab: DevtoolsTabInfo | null,
  d: DevtoolsControlData,
  surface: DevtoolsSurface = DEBUG_BROWSER_SURFACE,
): string[] {
  const lines = [`## ${surface.title}: ${d.op}${tabLabel(tab)}`, '', d.summary];
  for (const h of d.dialogsHandled ?? []) {
    lines.push(
      `Answered a ${h.type} dialog ("${cut(h.message, 160)}"): ${h.accepted ? 'accepted' : 'dismissed'}.`,
    );
  }
  if (d.page) {
    const where = redactUrlForBrowserAudit(d.page.url) ?? (d.page.url || 'blank');
    lines.push(
      `Page now: ${where} · ${JSON.stringify(cut(d.page.title, 100))}${d.page.navigated ? ' · navigated' : ''}${d.page.loading ? ' · still loading' : ''}`,
    );
  }
  if (d.dialog) {
    lines.push(
      `A ${d.dialog.type} dialog is open: "${cut(d.dialog.message, 300)}". The page waits for it: answer with {"op":"dialog","accept":true} or false${d.dialog.type === 'prompt' ? ' (and "promptText")' : ''}.`,
    );
  }
  if (d.value) {
    const v = d.value;
    lines.push(
      '',
      `Result (${v.type}, ${v.chars} chars${v.truncated ? `; cut, pass a larger "maxBytes" to read more` : ''}):`,
      '```text',
      v.text,
      '```',
    );
  }
  if (d.exception) {
    const x = d.exception;
    lines.push(
      '',
      `The script threw${x.line !== null ? ` at line ${x.line}${x.column !== null ? `:${x.column}` : ''}` : ''}: ${x.message}`,
    );
    if (x.stack) lines.push('```text', x.stack, '```');
  }
  if (d.frames) {
    lines.push('');
    for (const f of d.frames) {
      lines.push(
        `- ${f.id}${f.parentId ? ` (in ${f.parentId})` : ' (page)'} · ${f.origin ?? 'no site'}${f.outOfProcess ? ' · out of process' : ''} · ${redactUrlForBrowserAudit(f.url) ?? (f.url || 'blank')}${f.name ? ` · name ${JSON.stringify(cut(f.name, 60))}` : ''}`,
      );
    }
    lines.push('', 'Run script in one with {"op":"evaluate","frame":"<id>","expression":"…"}.');
  }
  if (d.status) lines.push('', ...statusLines(d.status));
  if (d.details?.length) lines.push('', ...d.details);
  return lines;
}

/**
 * Of a result on a page the agent may not read, what is the agent's own:
 * whitelisted, so a field added later stays out until someone decides it is safe.
 */
export function agentOwnedData(d: DevtoolsControlData): DevtoolsControlData {
  return {
    op: d.op,
    summary: d.summary,
    ...(d.details ? { details: d.details } : {}),
    ...(d.status
      ? {
          status: {
            rules: d.status.rules,
            emulation: d.status.emulation,
            throttle: d.status.throttle,
            humanReset: d.status.humanReset,
            serviceWorkerBypass: d.status.serviceWorkerBypass,
            dialog: null,
          },
        }
      : {}),
  };
}

/**
 * Dialogs judged by the site that raised them (their own URL, which can be a
 * frame of another site than the tab): one the agent may not read keeps its
 * type and site, not its text.
 */
export function judgeDialogs(
  d: DevtoolsControlData,
  policy: Parameters<typeof siteRefusal>[1],
): DevtoolsControlData {
  const judge = <T extends DevtoolsDialogInfo>(x: T): T => {
    const refusal =
      siteRefusal(x.url || 'about:blank', policy) ??
      (x.url ? null : { site: 'a page with no site', reason: 'unknown_origin' as const });
    if (!refusal) return x;
    const { defaultPrompt: _prompt, ...rest } = x;
    return {
      ...rest,
      message: `(text withheld: the dialog comes from ${refusal.site}, which the agent may not read)`,
      url: '',
    } as T;
  };
  return {
    ...d,
    ...(d.dialog ? { dialog: judge(d.dialog) } : {}),
    ...(d.dialogsHandled ? { dialogsHandled: d.dialogsHandled.map(judge) } : {}),
    ...(d.status?.dialog ? { status: { ...d.status, dialog: judge(d.status.dialog) } } : {}),
  };
}

/**
 * Frames judged by their own site: one the agent may not read keeps its id
 * and site, not its address or name.
 */
export function judgeFrames(
  d: DevtoolsControlData,
  policy: Parameters<typeof siteRefusal>[1],
): DevtoolsControlData {
  if (!d.frames) return d;
  return {
    ...d,
    frames: d.frames.map((f) => {
      const refusal = siteRefusal(f.origin ?? (f.url || 'about:blank'), policy);
      if (!refusal) return f;
      const { name: _name, ...rest } = f;
      return { ...rest, url: `(withheld: ${refusal.site}, which the agent may not read)` };
    }),
  };
}

/**
 * The check on the page an op left a tab on. A tab with no document at all
 * (no URL or about:blank, and no document origin from Chromium, as a new tab
 * the agent opened) holds nothing to read, so it is not refused; an
 * about:blank page another page wrote into has that page's origin and is
 * judged by it.
 */
export function landedRefusal(
  tab: DevtoolsTabInfo,
  policy: Parameters<typeof tabRefusal>[1],
): ReturnType<typeof tabRefusal> {
  const empty = (tab.url === '' || tab.url === 'about:blank') && !tab.documentOrigin;
  return empty ? null : tabRefusal(tab, policy);
}

/** The site an op is judged by: the tab's document origin, else its URL. */
function siteOf(tab: DevtoolsTabInfo): string {
  const origin = tabSiteOrigin(tab);
  return origin ? `${origin}/` : tab.url || 'about:blank';
}

function hostOf(url: string): string {
  try {
    return new URL(url).host || url;
  } catch {
    return url;
  }
}

export async function runDevtoolsControlStep(
  sessionId: string,
  action: DevtoolsControlAction,
  deps: DevtoolsStepDeps,
): Promise<DevtoolsStepOutcome> {
  const audit = deps.audit ?? logBrowserToolAudit;
  const surface = deps.surface ?? DEBUG_BROWSER_SURFACE;
  const tool = surface.tool;
  const op = action.op;
  const kind = devtoolsControlOpKind(op);
  const args = controlAuditArgs(action);
  const done = (
    out: DevtoolsStepOutcome,
    outcome: string,
    url: string | null,
  ): DevtoolsStepOutcome => {
    audit({
      chatSessionId: sessionId,
      op: `${tool}:${op}`,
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
        markdown: refusalMarkdown(op, what, refusal, surface),
        hostExit: 1,
        hostDetail:
          refusal.reason === 'blocked'
            ? 'blocked_domain'
            : refusal.reason === 'unknown_origin'
              ? 'unknown_origin'
              : 'hub_policy_unavailable',
        haltRemaining: `${tool} ${op} on ${refusal.site} was refused (${refusal.reason})`,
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
        markdown: errorMarkdown(op, r, surface),
        hostExit: r.code === 'no_window' ? 2 : 1,
        hostDetail: r.code,
      },
      r.code,
      at,
    );
  /**
   * The answer: the page the op left the tab on is checked again, since a
   * click or a navigation can land anywhere. A refused page shows only its host.
   */
  const answer = (r: DevtoolsResult, at: string | null, notice?: string) => {
    if (!r.ok) {
      // A failure is judged like a success: on a page the agent may not read,
      // its message (which can quote the page's URL or a dialog) is withheld.
      const refusedTab = r.tab ? landedRefusal(r.tab, policy) : null;
      if (refusedTab && r.tab) {
        return done(
          {
            markdown: refusalMarkdown(
              op,
              `The ${op} did not complete (${r.code}), and tab ${r.tab.id} is now on a page the agent may not read, so the error's details are not shown`,
              refusedTab,
              surface,
            ),
            hostExit: 1,
            hostDetail: r.code,
            haltRemaining: `${tool} ${op} failed on ${refusedTab.site} (${refusedTab.reason})`,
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
    const tab = r.tab;
    const landed = tab ? landedRefusal(tab, policy) : null;
    if (landed && tab && kind === 'none') {
      // Nothing on the page was read or changed: answer with the agent's own
      // state only (its rules, emulation, throttling and notes), nothing the
      // page produced (address, title, dialogs, values).
      const lines = formatControlData(null, agentOwnedData(r.data as DevtoolsControlData), surface);
      lines.push(
        '',
        `Tab ${tab.id} is on ${landed.site}, which the agent may not read (${landed.reason === 'blocked' ? "blocked by the human's browser profile policy" : landed.reason === 'unknown_origin' ? 'a page with no identifiable site' : 'the site policy could not be checked'}), so its address and title are not shown.`,
      );
      return done({ markdown: finish(lines.join('\n')), hostExit: 0, hostDetail: op }, 'ok', null);
    }
    if (landed && tab) {
      return done(
        {
          markdown: refusalMarkdown(
            op,
            `The ${op} ran, but tab ${tab.id} is now on a page the agent may not read, so what it shows is not reported`,
            landed,
            surface,
          ),
          hostExit: 1,
          hostDetail: landed.reason === 'blocked' ? 'blocked_domain' : landed.reason,
          haltRemaining: `${tool} ${op} landed on ${landed.site} (${landed.reason})`,
        },
        `landed_${landed.reason}`,
        tab.url,
      );
    }
    const lines = formatControlData(
      tab,
      judgeFrames(judgeDialogs(r.data as DevtoolsControlData, policy), policy),
      surface,
    );
    if (notice) lines.splice(3, 0, notice);
    lines.push(...surface.trailer(tab));
    const data = r.data as DevtoolsControlData;
    return done(
      {
        markdown: finish(lines.join('\n')),
        hostExit: 0,
        hostDetail: op,
        ...(data.dialog ? { dialogOpen: true } : {}),
      },
      'ok',
      tab?.url ?? at,
    );
  };

  // ---- ops on no tab, or on the agent's own state: no site is read or changed.
  if (op === 'new_tab') {
    if (action.url && action.url !== 'about:blank') {
      const refusal = destinationRefusal(action.url, policy);
      if (refusal) return refuse(refusal, `Opening ${hostOf(action.url)}`, action.url);
    }
    return answer(await drive(sessionId, action), action.url ?? null);
  }
  if (op === 'close_tab' && deps.humansOwnBrowser) {
    // Closing one of the human's tabs is judged by that tab's site, like input on it.
    const listed = await drive(sessionId, { op: 'tabs' });
    if (!listed.ok) return failed(listed, null);
    const tabs = listed.data.op === 'tabs' ? listed.data.tabs : [];
    const target =
      action.tab !== undefined ? tabs.find((t) => t.id === action.tab) : tabs.find((t) => t.active);
    if (!target) {
      return failed(
        {
          ok: false,
          op,
          code: 'no_tab',
          error:
            action.tab !== undefined
              ? `No tab ${action.tab}. List them with {"op":"tabs"}.`
              : 'There is no tab to close.',
        },
        null,
      );
    }
    const refusal = tabRefusal(target, policy);
    if (refusal) return refuse(refusal, `Closing tab ${target.id}`, target.url);
    const check: DevtoolsSiteCheck = {
      kind: 'input',
      action: 'devtools_close_tab',
      url: siteOf(target),
      description: `Close tab ${target.id} (${hostOf(target.url)}) in ${surface.place}`,
    };
    const verdict = deps.sitePolicy
      ? await deps.sitePolicy.authorize(check)
      : await authorizeWithGate(undefined, check);
    if (!verdict.proceed) return refused(verdict, target.url);
    if (deps.sitePolicy) {
      policy = await deps.sitePolicy.snapshot();
      const after = tabRefusal(target, policy);
      if (after) return refuse(after, `Closing tab ${target.id}`, target.url);
    }
    // Pinned to the site that was checked: the browser keeps a tab that moved since.
    return answer(
      await drive(
        sessionId,
        { op: 'close_tab', tab: target.id },
        { expectOrigin: tabSiteOrigin(target) },
      ),
      target.url,
      verdict.notice,
    );
  }
  if (op === 'switch_tab' || op === 'close_tab') {
    return answer(await drive(sessionId, action), null);
  }

  // ---- everything else acts on one tab: find it to judge its site.
  const listed = await drive(sessionId, { op: 'tabs' });
  if (!listed.ok) return failed(listed, null);
  const tabs = listed.data.op === 'tabs' ? listed.data.tabs : [];
  const target =
    action.tab !== undefined ? tabs.find((t) => t.id === action.tab) : tabs.find((t) => t.active);
  if (!target) {
    const error =
      action.tab !== undefined
        ? `No tab ${action.tab}. Open tabs: ${tabs.map((t) => t.id).join(', ') || 'none'}. List them with {"op":"tabs"}.`
        : surface === DEBUG_BROWSER_SURFACE
          ? 'The Browser view has no open tab. Open one with {"op":"new_tab","url":"…"}.'
          : `No tab is open in ${surface.place}. Open one with {"tool":"${tool}","op":"new_tab","url":"…"}.`;
    return failed({ ok: false, op, code: 'no_tab', error }, null);
  }
  const pinned = { ...action, tab: target.id } as DevtoolsControlAction;
  const url = target.url;

  if (kind === 'none') return answer(await drive(sessionId, pinned), url);

  if (op === 'navigate' || op === 'back' || op === 'forward' || op === 'reload') {
    /**
     * Where the op will load a page, judged before it is loaded: blocked
     * refused, and with `humansOwnBrowser` an ask site (or a require rule)
     * approved first. Returns the approval's notice, or the refusal.
     */
    const clearDestination = async (
      dest: string,
      what: string,
    ): Promise<{ notice?: string } | { out: DevtoolsStepOutcome }> => {
      const refusal = destinationRefusal(dest, policy);
      if (refusal) return { out: refuse(refusal, what, dest) };
      if (!deps.humansOwnBrowser) return {};
      // `input` is gated: an approval on ask sites and require rules, none elsewhere.
      const check: DevtoolsSiteCheck = {
        kind: 'input',
        action: 'devtools_navigate',
        url: dest,
        description: `${what} in ${surface.place}`,
      };
      const verdict = deps.sitePolicy
        ? await deps.sitePolicy.authorize(check)
        : await authorizeWithGate(undefined, check);
      if (!verdict.proceed) return { out: refused(verdict, dest) };
      if (deps.sitePolicy) {
        // Rules may have changed while the human decided.
        policy = await deps.sitePolicy.snapshot();
        const after = destinationRefusal(dest, policy);
        if (after) return { out: refuse(after, what, dest) };
      }
      return verdict.notice ? { notice: verdict.notice } : {};
    };
    if (op === 'navigate') {
      let notice: string | undefined;
      if (action.url !== 'about:blank') {
        const cleared = await clearDestination(action.url, `Load ${hostOf(action.url)}`);
        if ('out' in cleared) return cleared.out;
        notice = cleared.notice;
      }
      return answer(await drive(sessionId, pinned), action.url, notice);
    }
    if (!deps.humansOwnBrowser) {
      // Leaving a page is always allowed, even a refused one; where it lands is checked after.
      // A reload stays on the tab's own site, judged below like any op on it.
      if (op !== 'reload') return answer(await drive(sessionId, pinned), url);
    } else if (op === 'reload') {
      // Reloading loads the tab's own site again, signed in as the human.
      const cleared = await clearDestination(siteOf(target), `Reload ${hostOf(url)}`);
      if ('out' in cleared) return cleared.out;
      return answer(
        await drive(sessionId, pinned, { expectOrigin: tabSiteOrigin(target) }),
        url,
        cleared.notice,
      );
    } else {
      // A history step: ask the browser where it goes, judge that, then take
      // the step only while it still goes there.
      const peek = await drive(sessionId, { ...pinned, peek: true } as DevtoolsControlAction);
      if (!peek.ok) return answer(peek, url);
      const dest = peek.data.op === op ? (peek.data as DevtoolsControlData).page?.url : undefined;
      if (!dest) {
        return failed(
          { ok: false, op, code: 'failed', error: `The browser did not say where ${op} goes.` },
          url,
        );
      }
      const cleared = await clearDestination(dest, `Go ${op} to ${hostOf(dest)}`);
      if ('out' in cleared) return cleared.out;
      return answer(
        await drive(sessionId, { ...pinned, expectUrl: dest } as DevtoolsControlAction),
        dest,
        cleared.notice,
      );
    }
  }

  // The tab's own site: a refused site refuses every op on it.
  const origin = tabSiteOrigin(target);
  const tabNow = () => tabRefusal(target, policy);
  {
    const refusal = tabNow();
    if (refusal) return refuse(refusal, `Tab ${target.id}`, url);
  }
  // Script in a frame is judged by the frame's own site: find it first.
  let frame: DevtoolsFrameInfo | null = null;
  if (action.op === 'evaluate' && action.frame) {
    const found = await drive(
      sessionId,
      { op: 'frames', tab: target.id, frame: action.frame },
      { expectOrigin: origin },
    );
    if (!found.ok) return answer(found, url);
    frame = (found.data.op === 'frames' && found.data.frames?.[0]) || null;
    if (!frame) {
      return failed(
        {
          ok: false,
          op,
          code: 'no_match',
          error: `No frame matches ${JSON.stringify(action.frame)}.`,
        },
        url,
      );
    }
  }
  const frameNow = () =>
    frame ? siteRefusal(frame.origin ?? (frame.url || 'about:blank'), policy) : null;
  {
    const refusal = frameNow();
    if (refusal) return refuse(refusal, `A frame of tab ${target.id}`, url);
  }
  let notice: string | undefined;
  if (kind !== 'read' && kind !== 'navigate') {
    const site = origin ?? (url || 'a blank page');
    const check: DevtoolsSiteCheck = {
      kind: kind as DevtoolsActionKind,
      action: devtoolsApprovalAction(kind),
      url: frame ? `${frame.origin ?? frame.url}/` : siteOf(target),
      description: frame
        ? controlDescription(action, frame.origin ?? frame.url, site, surface.place)
        : controlDescription(action, site, undefined, surface.place),
    };
    const verdict = deps.sitePolicy
      ? await deps.sitePolicy.authorize(check)
      : await authorizeWithGate(undefined, check);
    if (!verdict.proceed) return refused(verdict, url);
    notice = verdict.notice;
    if (deps.sitePolicy && classifyDevtoolsOrigin(check.url) !== 'loopback') {
      // Rules may have changed while the human decided.
      policy = await deps.sitePolicy.snapshot();
      const after = tabNow();
      if (after) return refuse(after, `Tab ${target.id}`, url);
      const afterFrame = frameNow();
      if (afterFrame) return refuse(afterFrame, `A frame of tab ${target.id}`, url);
    }
  }
  // Pinned to the site that was checked: Electron refuses when the tab, or
  // the frame the script runs in, moved.
  const run =
    frame && pinned.op === 'evaluate'
      ? ({ ...pinned, frame: frame.id, frameOrigin: frame.origin } as DevtoolsControlAction)
      : pinned;
  const r = await drive(sessionId, run, { expectOrigin: origin });
  return answer(r, url, notice);
}

/** Whether a destination may be loaded: loopback always; elsewhere not when blocked or unverifiable. */
export function destinationRefusal(
  url: string,
  policy: Parameters<typeof siteRefusal>[1],
): SiteRefusal | null {
  return siteRefusal(url, policy);
}
