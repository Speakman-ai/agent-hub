/**
 * When the outreach agent of a self-running project writes, and what the API shows of it.
 * How a person can follow and check it is in `docs/deployment/outreach.md`.
 *
 * {@link createOutreach} looks at every self-running project every few seconds. All it knows
 * is stored, so an epic that shipped while the Hub was down is acted on too. Each look first
 * moves the drafts (`outreach-send.ts`), which needs no agent, and then the run:
 *
 *   drafting ─ the session hands in drafts, pages or a reason (`outreach-drafting.ts`) ─▶ done
 *            ├ only a reason to write nothing ─▶ nothing
 *            └ nothing at all after {@link OUTREACH_MAX_ATTEMPTS} attempts ─▶ failed
 *
 * A pause, a spend cap and a missing owner hold it through the gate every automatic work asks.
 */
import { randomUUID } from 'crypto';
import { getApprovalRequest } from './approvals-store.js';
import { currentDbHandle, getDb, getStmts } from './db.js';
import { resolveAgentSpawnEngineAndModel } from './effective-model.js';
import { epicProgress } from './launch-run-epic.js';
import { LaunchInterrupted, assertLaunchIsHere, startOutside } from './launch-run-org.js';
import { getLaunchRun } from './launch-run-store.js';
import { listUserIdsBySourceKey } from './notifications-store.js';
import { stayInOrg } from './org-work.js';
import { outreachOwner, unaskedLapse } from './outreach-account.js';
import { OUTREACH_ENGINE, ensureOutreachAgent, findOutreachAgent } from './outreach-agent.js';
import { asksBefore } from './outreach-ask.js';
import { MAX_DRAFTS_PER_RUN, MAX_DRAFTS_PER_WEEK } from './outreach-drafting.js';
import {
  claimShippedEpics,
  countDrafts,
  countPages,
  countRefusals,
  forgetShippedEpic,
  formOf,
  getOutreachRun,
  insertOutreachRun,
  listDrafts,
  listOutreachRuns,
  noteShippedEpic,
  openDrafts,
  openOutreachRun,
  outreachRunIn,
  outreachSince,
  patchOutreachRun,
  rulesOf,
  sentToday,
  shippedEpics,
  targetOf,
} from './outreach-drafts-store.js';
import { attentionOf, outreachCounts } from './outreach-attention.js';
import { broughtByLinks, outreachInputs, outreachSources } from './outreach-inputs.js';
import { outreachPlatform } from './outreach-platform.js';
import { buildOutreachPrompt } from './outreach-prompt.js';
import {
  BY_SETTING,
  fingerprintOf,
  fullTextOf,
  lapseIn,
  moveDrafts,
  readReplies,
  sendRefusal,
  sendsFromOf,
} from './outreach-send.js';
import type { OutreachDraftRow, OutreachRunRow } from './outreach-schema.js';
import { wakeOutreach } from './outreach-wake.js';
import { automaticWorkRefusal, automaticWorkStop } from './project-autonomy.js';
import type { AgentSeedDeps } from './provisioning/lead-dev-agent.js';
import { setSessionOwner } from './session-ownership.js';
import {
  forgetPlanningIdle,
  planningTurnEnd,
  readPlanningEnd,
  sendPlanningPrompt,
  type PlanningEnd,
  type PlanningTurn,
  type PlanningWatchDeps,
} from './unattended-epic-plan.js';
import type { Agent, KanbanBoardRow, KanbanEpicRow, Project, RouteDeps } from './types.js';
import type { ProjectAcquisitionWire } from '../shared/utils/projectAcquisition.js';
import { maskAddress } from '../shared/utils/productionEmail.js';
import {
  OUTREACH_EVENT,
  OUTREACH_HOLDS,
  OUTREACH_KIND_LABELS,
  OUTREACH_KIND_NOTES,
  OUTREACH_SENDABLE,
  OUTREACH_STATE_LABELS,
  outreachSettings,
  type OutreachDraftWire,
  type OutreachHold,
  type OutreachOnApproval,
  type OutreachWire,
} from '../shared/utils/outreach.js';

export const OUTREACH_TICK_MS = 15_000;
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const MAX_GAP_MS = 4 * OUTREACH_TICK_MS;
export const OUTREACH_MAX_ATTEMPTS = 3;
const RETRY_MS = MINUTE;
const RUN_LIMIT_MS = 60 * MINUTE;
/** The manager of a complete epic may still file follow-up tickets in it. */
export const SHIPPED_SETTLE_MS = MINUTE;
/** Open drafts from which on it writes no more, also where they go out by themselves. */
export const MAX_WAITING = 30;

export type OutreachDeps = PlanningWatchDeps &
  AgentSeedDeps &
  Pick<RouteDeps, 'config' | 'handleChat' | 'broadcast' | 'findProject' | 'getProjects'> & {
    notify: (event: Record<string, unknown>) => Promise<{ settled: string[] }>;
    projectViewers: (projectId: string) => string[];
    now: () => number;
  };

const settingsOf = (project: Project) => outreachSettings(project.autonomy?.outreach);
const slotOf = (project: Project): string => `${currentDbHandle().db.name}:${project.id}`;

export const outreachEvent = (projectId: string) => ({ type: OUTREACH_EVENT, projectId });

// --- When it runs -----------------------------------------------------------

/** Every epic counts, whoever started it: people hear of what the app can do. */
function noteShipped(project: Project, now: number, first: boolean): void {
  const stmts = getStmts();
  const board = stmts.getKanbanBoard.get(project.id) as KanbanBoardRow | undefined;
  if (!board) return;
  const known = new Set(shippedEpics(project.id).map((e) => e.epic_id));
  for (const epic of stmts.getKanbanEpics.all(board.id) as KanbanEpicRow[]) {
    const progress = epicProgress(epic.id);
    const shipped = !!progress && progress.open.length === 0 && progress.done > 0;
    if (!shipped) {
      if (known.has(epic.id)) forgetShippedEpic(epic.id);
    } else if (!progress.running && !known.has(epic.id)) {
      noteShippedEpic(project.id, epic.id, now, first ? 'before' : null);
    }
  }
}

const settled = (projectId: string, now: number): boolean => {
  const waiting = shippedEpics(projectId).filter((e) => !e.run_id);
  return waiting.length > 0 && waiting.every((e) => now - e.completed_at >= SHIPPED_SETTLE_MS);
};

function scheduledAt(project: Project, runs: readonly OutreachRunRow[], since: number) {
  const { everyDays } = settingsOf(project);
  if (everyDays === 0) return null;
  const last = Math.max(
    since,
    getLaunchRun(project.id)?.ended_at ?? 0,
    ...runs.map((r) => r.ended_at ?? r.created_at),
  );
  return last + everyDays * DAY;
}

function engineFits(config: RouteDeps['config'], project: Project): boolean {
  const agent = findOutreachAgent(project);
  if (!agent) return true;
  const { engine } = resolveAgentSpawnEngineAndModel(config, agent, outreachOwner(project));
  return engine === OUTREACH_ENGINE;
}

/** Why no run may write now, whether or not one is due. */
function runHold(config: RouteDeps['config'], project: Project, now: number): OutreachHold | null {
  const launch = getLaunchRun(project.id);
  if (launch && launch.state !== 'done') return 'launch';
  if (outreachPlatform.ownHosts(project.id).length === 0) return 'no_address';
  if (!engineFits(config, project)) return 'engine';
  if (openDrafts(project.id).length >= MAX_WAITING) return 'too_many_waiting';
  if (countDrafts(project.id, { since: now - 7 * DAY }) >= MAX_DRAFTS_PER_WEEK) return 'week_limit';
  return null;
}

/** A turn of a session is over and no further one is scheduled. */
export function endOutreachTurn(turn: PlanningTurn): void {
  const run = outreachRunIn(turn.sessionId);
  const ended = run && planningTurnEnd(turn);
  if (!ended) return;
  patchOutreachRun(run.id, { ended_json: JSON.stringify(ended) });
  wakeOutreach();
}

// --- The runner -------------------------------------------------------------

export function createOutreach(deps: OutreachDeps): { tick: () => Promise<void> } {
  const lastLook = new Map<string, { at: number; sessionId: string | null }>();

  function countTime(project: Project, run: OutreachRunRow): OutreachRunRow {
    const key = `${slotOf(project)}:${run.id}`;
    if (automaticWorkStop(project)) {
      lastLook.delete(key);
      return run;
    }
    const at = deps.now();
    const last = lastLook.get(key);
    lastLook.set(key, { at, sessionId: run.session_id });
    const gap = last && last.sessionId === run.session_id ? at - last.at : 0;
    if (gap <= 0 || gap > MAX_GAP_MS) return run;
    patchOutreachRun(run.id, { active_ms: run.active_ms + gap });
    return { ...run, active_ms: run.active_ms + gap };
  }

  /** Seeds the agent of a project that was launched before there was one. */
  function agentOf(project: Project): Agent | null {
    const known = project.agents.length;
    const agent = ensureOutreachAgent(project, deps);
    if (project.agents.length > known) {
      deps.broadcast({ type: 'projects_updated', reason: 'outreach-agent-created' });
    }
    return agent;
  }

  function attemptFailed(project: Project, run: OutreachRunRow, problem: string): void {
    const attempts = run.attempts + 1;
    const now = deps.now();
    const why = problem.trim().slice(0, 2000);
    console.warn(`[outreach] ${project.id}: run failed (${attempts}): ${why}`);
    const over = attempts >= OUTREACH_MAX_ATTEMPTS;
    patchOutreachRun(run.id, {
      ...{ attempts, problem: why, active_ms: 0, ended_json: null },
      ...(over
        ? {
            ...{ state: 'failed' as const, ended_at: now },
            notice: JSON.stringify({
              key: `outreach:${run.id}:failed`,
              title: `The outreach agent of ${project.name} wrote no drafts`,
              body: `It tried ${attempts} times. ${why.slice(0, 600)} It runs again when its schedule is up or an epic ships.`,
            }),
          }
        : { session_id: null, retry_at: now + attempts * RETRY_MS }),
    });
  }

  async function startDrafting(project: Project, run: OutreachRunRow): Promise<void> {
    const stmts = getStmts();
    const agent = agentOf(project);
    if (!agent) return;
    const inputs = await outreachInputs(project, deps.now());
    assertLaunchIsHere({ deps, project });
    const current = getOutreachRun(run.id);
    if (current?.state !== 'drafting' || current.session_id) return;
    if (automaticWorkRefusal(project, 'outreach', 'draft')) return;
    const owner = outreachOwner(project);
    const { engine, model } = resolveAgentSpawnEngineAndModel(deps.config, agent, owner);
    if (engine !== OUTREACH_ENGINE) return;
    const sessionId = randomUUID();
    const name = `[Outreach] ${project.name || project.id}: drafts`.slice(0, 100);
    stmts.createSession.run(sessionId, agent.id, name, engine, model, 0, 0, 1);
    setSessionOwner(sessionId, owner);
    stmts.updateSessionMode.run('consult', sessionId);
    patchOutreachRun(run.id, {
      ...{ session_id: sessionId, ended_json: null, active_ms: 0, nothing_reason: null },
    });
    const week = MAX_DRAFTS_PER_WEEK - countDrafts(project.id, { since: deps.now() - 7 * DAY });
    const content = buildOutreachPrompt({
      ...{ project, inputs, lastProblem: run.problem },
      hosts: outreachPlatform.ownHosts(project.id),
      maxDrafts: Math.min(MAX_DRAFTS_PER_RUN - countDrafts(project.id, { runId: run.id }), week),
      announcements: outreachPlatform.announcementProblem(project) === null,
    });
    deps.broadcast(outreachEvent(project.id));
    startOutside(() =>
      sendPlanningPrompt(deps, {
        ...{ agentId: agent.id, sessionId, content },
        failed: (error) => endOutreachTurn({ sessionId, asked: [], willResume: false, error }),
      }),
    );
  }

  /** The turn is over: whatever it handed in is stored by now. */
  function judge(project: Project, run: OutreachRunRow, ended: PlanningEnd): void {
    forgetPlanningIdle(ended.sessionId);
    const made = countDrafts(project.id, { runId: run.id }) + countPages(run.id);
    if (made > 0 || run.nothing_reason) {
      patchOutreachRun(run.id, {
        ...{ state: made > 0 ? 'done' : 'nothing', ended_at: deps.now(), problem: null },
      });
    } else if (!ended.asked && automaticWorkStop(project)) {
      // Cut off by a pause or a cap, which is no fault of the run.
      patchOutreachRun(run.id, { session_id: null, ended_json: null, active_ms: 0 });
    } else {
      const problem = ended.asked
        ? `It asked a person: ${ended.asked}`
        : (ended.error ?? 'It handed in no draft and no reason.');
      attemptFailed(project, run, problem);
    }
    deps.broadcast(outreachEvent(project.id));
  }

  async function draft(project: Project, seen: OutreachRunRow): Promise<void> {
    const run = countTime(project, seen);
    const now = deps.now();
    if (run.session_id) {
      const ended = readPlanningEnd(deps, {
        ...{ project, sessionId: run.session_id, activeMs: run.active_ms, now },
        stored: run.ended_json ? (JSON.parse(run.ended_json) as PlanningEnd) : undefined,
      });
      if (ended) return judge(project, run, ended);
      if (run.active_ms < RUN_LIMIT_MS) return;
      if (deps.isSessionBusy(run.session_id)) deps.handleCancel?.(run.session_id);
      const { session_id: sessionId } = run;
      return judge(project, run, { sessionId, asked: null, error: 'It took too long.' });
    }
    if (now < run.retry_at || runHold(deps.config, project, now)) return;
    if (automaticWorkRefusal(project, 'outreach', 'draft')) return;
    await startDrafting(project, run);
  }

  async function begin(project: Project, trigger: OutreachRunRow['trigger']): Promise<void> {
    if (automaticWorkRefusal(project, 'outreach', 'draft')) return;
    if (!agentOf(project)) return;
    // Known only now for a project that had no such agent.
    if (!engineFits(deps.config, project)) return;
    const run = getDb().transaction(() => {
      const made = insertOutreachRun({ project_id: project.id, trigger, created_at: deps.now() });
      claimShippedEpics(project.id, made.id);
      return made;
    })();
    await draft(project, run);
  }

  async function advance(project: Project): Promise<void> {
    const now = deps.now();
    const { since, first } = outreachSince(project.id, now);
    noteShipped(project, now, first);
    const run = openOutreachRun(project.id);
    if (run) return draft(project, run);
    if (runHold(deps.config, project, now)) return;
    if (settled(project.id, now)) return begin(project, 'epic_completed');
    const due = scheduledAt(project, listOutreachRuns(project.id), since);
    if (due !== null && due <= now) await begin(project, 'schedule');
  }

  /** Into the inbox of the person automatic work runs as. Tried until it is there. */
  async function tell(project: Project): Promise<void> {
    const run = listOutreachRuns(project.id, 5).find((r) => r.notice);
    if (!run) return;
    const { key, title, body } = JSON.parse(run.notice!) as Record<
      'key' | 'title' | 'body',
      string
    >;
    const owner = project.autonomy?.ownerUserId;
    const has = new Set(listUserIdsBySourceKey(key));
    const waiting = (owner ? [owner] : deps.projectViewers(project.id)).filter(
      (id) => !has.has(id),
    );
    if (waiting.length > 0) {
      const { settled: told } = await deps.notify({
        ...{ type: OUTREACH_EVENT, projectId: project.id, title, message: body },
        ...{ sourceKey: key, notifyUserIds: waiting },
      });
      if (!waiting.every((id) => told.includes(id))) return;
    }
    patchOutreachRun(run.id, { notice: null });
  }

  const working = new Set<string>();
  const again = new Set<string>();

  async function look(project: Project): Promise<void> {
    const key = slotOf(project);
    if (working.has(key)) return void again.add(key);
    working.add(key);
    try {
      do {
        again.delete(key);
        if (await moveDrafts(project, deps)) deps.broadcast(outreachEvent(project.id));
        assertLaunchIsHere({ deps, project });
        await readReplies(project, deps.now());
        assertLaunchIsHere({ deps, project });
        if (project.autonomy!.enabled) await advance(project);
        assertLaunchIsHere({ deps, project });
        await tell(project);
      } while (again.has(key));
    } catch (err) {
      if (!(err instanceof LaunchInterrupted)) console.error(`[outreach] ${project.id}:`, err);
    } finally {
      working.delete(key);
    }
  }

  return {
    /**
     * Look at every project that was created self-running. One with the option turned off
     * gets no runs, but what a person approves there still goes out. Never rejects.
     */
    async tick(): Promise<void> {
      const projects = deps.getProjects().filter((p) => p.autonomy);
      await Promise.all(projects.map((project) => stayInOrg(() => look(project))));
    },
  };
}

// --- What the API shows -----------------------------------------------------

const iso = (at: number | null): string | null => (at === null ? null : new Date(at).toISOString());

function onApproval(project: Project, row: OutreachDraftRow, now: number): OutreachOnApproval {
  if (row.state === 'unconfirmed') {
    return {
      ...{ action: 'none', code: null },
      text: 'Look whether it arrived, and mark it as sent if it did.',
    };
  }
  if (row.state !== 'drafted' && row.state !== 'declined') {
    return { action: 'none', text: 'Nothing is left to do.', code: null };
  }
  const refused = sendRefusal(project, row, now);
  if (refused) return { action: 'copy', text: refused.message, code: refused.code };
  const target = targetOf(row);
  switch (row.kind) {
    case 'message': {
      const { email } = outreachPlatform.mailbox(outreachOwner(project));
      return {
        ...{ action: 'send', code: null },
        text: `Agent Hub sends it from ${email} to ${target.name}, once.`,
      };
    }
    case 'directory':
      return {
        ...{ action: 'send', code: null },
        text: `Agent Hub fills in the form at ${target.url}.`,
      };
    default:
      return {
        ...{ action: 'send', code: null },
        text: 'Agent Hub mails it to everybody who agreed to news from the app.',
      };
  }
}

export function outreachDraftWire(
  project: Project,
  row: OutreachDraftRow,
  opts: { canDecide: boolean; sources: ProjectAcquisitionWire | null; now: number },
): OutreachDraftWire {
  const target = targetOf(row);
  const pending = row.approval_id ? getApprovalRequest(row.approval_id) : null;
  const open = row.state === 'drafted' || row.state === 'approved' || row.state === 'declined';
  const brought = broughtByLinks(row, opts.sources);
  return {
    ...{ id: row.id, kind: row.kind, state: row.state, revision: row.revision },
    stateLabel: OUTREACH_STATE_LABELS[row.state],
    target:
      target.address && !opts.canDecide
        ? { ...target, address: maskAddress(target.address) }
        : target,
    ...{ reason: row.reason, rules: rulesOf(row), subject: row.subject, text: row.body },
    ...{ fullText: fullTextOf(project, row), form: formOf(row), campaign: row.campaign },
    onApproval: onApproval(project, row, opts.now),
    ...{ detail: row.detail, lapse: lapseIn(row) },
    sendsFrom: sendsFromOf(project, row),
    fingerprint: fingerprintOf(project, row),
    recipients:
      row.kind === 'announcement' && open ? outreachPlatform.announcementRecipients(project) : null,
    approvalId: pending?.status === 'pending' ? pending.id : null,
    canDecide: opts.canDecide,
    attention: opts.canDecide ? attentionOf(project, row, opts.now) : null,
    result: {
      ...{ sentAt: iso(row.sent_at), messageId: row.message_id },
      ...{ announcementId: row.announcement_id, text: row.result, repliedAt: iso(row.replied_at) },
      ...{ url: row.sent_url, signUps: brought.signUps },
      // No visit found means none only where visits are counted.
      visits: brought.visits || (opts.sources?.countedUntil ? 0 : null),
    },
    withoutAsking: row.approved_by === BY_SETTING,
    ...{ createdAt: iso(row.created_at)!, decidedAt: iso(row.decided_at) },
  };
}

/** Null for a project created without the option. */
export function outreachWire(
  project: Project,
  opts: {
    config: RouteDeps['config'];
    canChange: boolean;
    canSendWithoutAsking: boolean;
    canDecide: (row: OutreachDraftRow) => boolean;
    now?: number;
  },
): OutreachWire | null {
  const { autonomy } = project;
  if (!autonomy) return null;
  const now = opts.now ?? Date.now();
  const settings = settingsOf(project);
  const mailbox = outreachPlatform.mailbox(outreachOwner(project));
  const sources = outreachSources(project, now);
  const runs = listOutreachRuns(project.id, 20);
  const open = openOutreachRun(project.id);
  const stop = automaticWorkStop(project);
  const hold = ((): OutreachWire['hold'] => {
    if (!autonomy.enabled || open?.session_id) return null;
    if (stop) return { code: 'project_held', text: stop.detail ?? OUTREACH_HOLDS.project_held };
    const code =
      runHold(opts.config, project, now) ??
      (open || shippedEpics(project.id).some((e) => !e.run_id) ? null : 'not_due');
    return code && { code, text: OUTREACH_HOLDS[code] };
  })();
  const since = getDb()
    .prepare('SELECT since FROM outreach_projects WHERE project_id = ?')
    .pluck()
    .get(project.id) as number | undefined;
  return {
    projectId: project.id,
    settings: {
      ...{ everyDays: settings.everyDays, senderName: settings.senderName },
      senderAddress: settings.senderAddress,
      kinds: OUTREACH_SENDABLE.map((kind) => ({
        ...{ kind, label: OUTREACH_KIND_LABELS[kind], note: OUTREACH_KIND_NOTES[kind] },
        sendWithoutAsking:
          !asksBefore(autonomy, kind) && (kind !== 'message' || unaskedLapse(project) === null),
        dailyLimit: settings.dailyLimits[kind],
        sentToday: sentToday(project.id, kind, now),
        lapsed: kind === 'message' ? unaskedLapse(project) : null,
      })),
    },
    ...{ canChange: opts.canChange, canSendWithoutAsking: opts.canSendWithoutAsking },
    gmail: {
      ...{ email: mailbox.email, problem: mailbox.problem, seesReplies: mailbox.seesReplies },
    },
    hold,
    nextRunAt:
      autonomy.enabled && !open && since !== undefined
        ? iso(scheduledAt(project, listOutreachRuns(project.id), since))
        : null,
    runs: runs.map((r) => ({
      ...{ id: r.id, trigger: r.trigger, state: r.state, sessionId: r.session_id },
      ...{ drafts: countDrafts(project.id, { runId: r.id }), refused: countRefusals(r.id) },
      reason: r.state === 'nothing' ? r.nothing_reason : r.problem,
      ...{ createdAt: iso(r.created_at)!, endedAt: iso(r.ended_at) },
    })),
    counts: outreachCounts(project, now, opts.canDecide),
    drafts: listDrafts(project.id).map((row) =>
      outreachDraftWire(project, row, { canDecide: opts.canDecide(row), sources, now }),
    ),
  };
}
