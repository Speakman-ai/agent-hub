/**
 * QA finding cards: when a run finishes, every fail / needs_change result gets
 * a `qa-finding` kanban card on the plan's epic. With the plan's auto-fix on,
 * the card is assigned to the project's main dev agent through the normal
 * card-assign path so a fix session starts; with it off the card waits in To
 * Do for a person to assign.
 *
 * One card per failing case per iteration. A case that still fails on a later
 * run, while the card filed for it earlier is not Done, gets a comment on that
 * card instead of a duplicate. A Done card means the fix landed and did not
 * hold, so the case gets a fresh card.
 *
 * Release-sweep plans are generated per deploy, so their cards are matched by
 * feature id and environment across every sweep plan of the project instead
 * of by case: a feature that still fails on the next deploy comments on the
 * open card from the earlier sweep.
 */
import { v4 as uuidv4 } from 'uuid';
import { qaCaseScreenLabel } from '../shared/utils/qaScreenSize.js';
import { getDb, getStmts } from './db.js';
import { getOrCreateBoard, linkCardToEpic } from './routes/board.js';
import { isColumnDone } from './kanban-blockers.js';
import { pickMainDevAgent } from './routing.js';
import { assignKanbanCard, type AssignCardDeps } from './kanban-assign.js';
import { getSessionOwner } from './session-ownership.js';
import { parseQaArtifactIds, qaScreenshotsBySession, type QaScreenshot } from './qa-results.js';
import { requestReflectionForQaFindings } from './reflector.js';
import type {
  KanbanCardRow,
  KanbanColumnRow,
  Project,
  QaCaseRow,
  QaPlanRow,
  QaResultRow,
  QaRunRow,
  QaVerdict,
} from './types.js';

export const QA_FINDING_LABEL = 'qa-finding';
const QA_FINDING_AUTHOR = 'QA';

/** Verdicts that get a finding card. */
export const isQaFindingVerdict = (verdict: QaVerdict): boolean =>
  verdict === 'fail' || verdict === 'needs_change';

const isFinding = (r: Pick<QaResultRow, 'verdict'>) => isQaFindingVerdict(r.verdict);

const VERDICT_TEXT = { fail: 'fail', needs_change: 'needs change' } as const;

function screenshotLines(
  run: Pick<QaRunRow, 'session_id'>,
  result: Pick<QaResultRow, 'screenshot_artifact_ids'>,
  screenshots: Map<string, QaScreenshot>,
): string[] {
  const ids = parseQaArtifactIds(result.screenshot_artifact_ids);
  if (!run.session_id || ids.length === 0) return ['_No screenshots attached._'];
  return ids.map((id) => {
    const name = screenshots.get(id)?.filename ?? id;
    const path = `/api/sessions/${encodeURIComponent(run.session_id!)}/artifacts/${encodeURIComponent(id)}/content`;
    return `- [${name}](${path})`;
  });
}

/** Title and markdown body for a new finding card. Pure. */
export function buildQaFindingCard(args: {
  plan: Pick<QaPlanRow, 'id' | 'project_id' | 'title' | 'target_url'> &
    Partial<Pick<QaPlanRow, 'kind' | 'deploy_environment'>>;
  run: Pick<QaRunRow, 'id' | 'iteration' | 'session_id'>;
  qaCase: Pick<QaCaseRow, 'title' | 'steps' | 'expected' | 'version'> &
    Partial<Pick<QaCaseRow, 'feature_id' | 'screen_size'>>;
  result: Pick<QaResultRow, 'verdict' | 'actual' | 'notes' | 'screenshot_artifact_ids'>;
  screenshots: Map<string, QaScreenshot>;
}): { title: string; description: string } {
  const { plan, run, qaCase, result, screenshots } = args;
  const verdict = VERDICT_TEXT[result.verdict as keyof typeof VERDICT_TEXT] ?? result.verdict;
  const planPath = `/api/projects/${encodeURIComponent(plan.project_id)}/qa/plans/${encodeURIComponent(plan.id)}`;
  const sweep = plan.kind === 'release_sweep';
  const screen = qaCaseScreenLabel(qaCase.screen_size);
  const lines = [
    sweep
      ? `Feature **${qaCase.title}**${qaCase.feature_id ? ` (\`${qaCase.feature_id}\`)` : ''} got verdict **${verdict}** in the release sweep after a deploy to **${plan.deploy_environment ?? 'unknown'}**.`
      : `QA case **${qaCase.title}** got verdict **${verdict}** in run #${run.iteration} of the QA plan **${plan.title}**.`,
    '',
    `Target: ${plan.target_url}`,
    ...(screen ? [`Screen: ${screen}`] : []),
    '',
    '## Steps',
    qaCase.steps.trim() || '_No steps recorded._',
    '',
    '## Expected',
    qaCase.expected.trim() || '_No expected result recorded._',
    '',
    '## Actual',
    result.actual.trim() || '_No actual result recorded._',
  ];
  if (result.notes.trim()) lines.push('', '## Notes', result.notes.trim());
  lines.push(
    '',
    '## Screenshots',
    ...screenshotLines(run, result, screenshots),
    '',
    '## QA plan',
    `Plan \`${plan.id}\` (case version ${qaCase.version}, run \`${run.id}\`): [${plan.title}](${planPath}). Open it from the project's QA page.`,
    '',
    sweep
      ? 'Fix the behavior so the expected result holds. The next release sweep of this environment checks the feature again and comments here if it still fails.'
      : 'Fix the behavior so the expected result holds. The QA agent reruns the case once the fix reaches the target.',
  );
  const title =
    sweep && plan.deploy_environment
      ? `QA: ${qaCase.title} (${plan.deploy_environment})`
      : `QA: ${qaCase.title}`;
  return { title: title.slice(0, 200), description: lines.join('\n') };
}

/** Comment posted on an open finding card when its case fails again. Pure. */
export function buildQaFindingRepeatComment(args: {
  run: Pick<QaRunRow, 'id' | 'iteration' | 'session_id'>;
  result: Pick<QaResultRow, 'verdict' | 'actual' | 'notes' | 'screenshot_artifact_ids'>;
  screenshots: Map<string, QaScreenshot>;
  /** Set for release sweeps: the environment the new deploy went to. */
  sweepEnvironment?: string | null;
}): string {
  const { run, result, screenshots } = args;
  const verdict = VERDICT_TEXT[result.verdict as keyof typeof VERDICT_TEXT] ?? result.verdict;
  const lines = [
    args.sweepEnvironment !== undefined
      ? `Still failing in the release sweep after the latest deploy to ${args.sweepEnvironment ?? 'unknown'} (verdict: ${verdict}).`
      : `Still failing in QA run #${run.iteration} (verdict: ${verdict}).`,
    '',
    `**Actual:** ${result.actual.trim() || '_not recorded_'}`,
  ];
  if (result.notes.trim()) lines.push('', `**Notes:** ${result.notes.trim()}`);
  lines.push('', '**Screenshots:**', ...screenshotLines(run, result, screenshots));
  return lines.join('\n');
}

const OVERRIDE_VERDICT_TEXT: Record<QaVerdict, string> = {
  pass: 'pass',
  fail: 'fail',
  needs_change: 'needs change',
  blocked: 'blocked',
};

/** Comment for a finding card whose result a person overrode. Pure. */
export function buildQaOverrideComment(args: {
  caseTitle: string;
  iteration: number;
  from: QaVerdict;
  to: QaVerdict;
}): string {
  const { caseTitle, iteration, from, to } = args;
  const line = `A person changed the verdict for **${caseTitle}** in QA run #${iteration} from **${OVERRIDE_VERDICT_TEXT[from]}** to **${OVERRIDE_VERDICT_TEXT[to]}**.`;
  return isQaFindingVerdict(to)
    ? line
    : `${line} QA no longer counts this case as failing; close this card if no fix is needed.`;
}

/** Note an override on the result's finding card and refresh the board. */
export function noteQaVerdictOverride(
  broadcast: AssignCardDeps['broadcast'],
  projectId: string,
  cardId: string,
  args: Parameters<typeof buildQaOverrideComment>[0],
): void {
  getStmts().createKanbanCardComment.run(
    uuidv4(),
    cardId,
    QA_FINDING_AUTHOR,
    buildQaOverrideComment(args),
  );
  broadcast({ type: 'kanban_update', projectId });
}

/**
 * The open finding card filed for this case by an earlier run of the same
 * plan, if any. Cards that were deleted, moved off the project board, or
 * reached Done do not count.
 */
function openFindingCardForCase(
  plan: QaPlanRow,
  qaCase: QaCaseRow,
  excludeRunId: string,
): KanbanCardRow | null {
  const rows =
    plan.kind === 'release_sweep' && qaCase.feature_id
      ? (getDb()
          .prepare(
            `SELECT res.finding_card_id AS card_id FROM qa_results res
               JOIN qa_cases qc ON qc.id = res.case_id
               JOIN qa_runs r ON r.id = res.run_id
               JOIN qa_plans p ON p.id = r.plan_id
              WHERE p.project_id = ? AND p.kind = 'release_sweep'
                AND p.deploy_environment IS ? AND qc.feature_id = ?
                AND res.run_id != ? AND res.finding_card_id IS NOT NULL
              ORDER BY res.created_at DESC`,
          )
          .all(plan.project_id, plan.deploy_environment, qaCase.feature_id, excludeRunId) as Array<{
          card_id: string;
        }>)
      : (getDb()
          .prepare(
            `SELECT res.finding_card_id AS card_id FROM qa_results res
               JOIN qa_runs r ON r.id = res.run_id
              WHERE r.plan_id = ? AND res.case_id = ? AND res.run_id != ?
                AND res.finding_card_id IS NOT NULL
              ORDER BY r.iteration DESC`,
          )
          .all(plan.id, qaCase.id, excludeRunId) as Array<{ card_id: string }>);
  return firstOpenCard(plan.project_id, rows);
}

/** The first card in `rows` still open on the project's board. */
function firstOpenCard(projectId: string, rows: Array<{ card_id: string }>): KanbanCardRow | null {
  const s = getStmts();
  const board = s.getKanbanBoard.get(projectId) as { id: string } | undefined;
  for (const { card_id } of rows) {
    const card = s.getKanbanCard.get(card_id) as KanbanCardRow | undefined;
    if (!card || !board || card.board_id !== board.id) continue;
    const column = s.getKanbanColumn.get(card.column_id) as KanbanColumnRow | undefined;
    if (column && !isColumnDone(column.name)) return card;
  }
  return null;
}

export type QaFindingOutcome =
  | { caseId: string; action: 'filed'; cardId: string; sessionId: string | null; error?: string }
  | { caseId: string; action: 'commented'; cardId: string };

/**
 * File or update finding cards for a finished run. Results that already carry
 * a finding card are skipped, so calling this twice for a run is harmless.
 * Card writes are synchronous; assignment (which spawns the fix session) runs
 * after, only when the plan has auto-fix on, and a failed assignment leaves
 * the card in To Do with a comment.
 */
export async function fileQaFindingCards(
  deps: AssignCardDeps,
  runId: string,
): Promise<QaFindingOutcome[]> {
  const s = getStmts();
  const run = s.getQaRun.get(runId);
  if (!run || (run.status !== 'passed' && run.status !== 'failed')) return [];
  // Finalize sends these failures back to the session that made the change.
  if (run.finalize_environment_id) return [];
  const plan = s.getQaPlan.get(run.plan_id);
  if (!plan || plan.kind === 'finalize' || plan.kind === 'readiness') return [];
  const project = deps.findProject(plan.project_id);
  if (!project) return [];

  const findings = s.listQaResultsByRun.all(run.id).filter((r) => isFinding(r));
  if (findings.length === 0) return [];
  const cases = new Map(s.listQaCasesByPlan.all(plan.id).map((c) => [c.id, c]));
  const screenshots = qaScreenshotsBySession(
    run.session_id,
    findings.flatMap((r) => parseQaArtifactIds(r.screenshot_artifact_ids)),
  );
  const ownerUserId =
    (run.session_id ? getSessionOwner(run.session_id) : null) ?? run.started_by ?? plan.created_by;

  const claimResult = getDb().prepare(
    `UPDATE qa_results SET finding_card_id = ?, updated_at = datetime('now')
      WHERE id = ? AND finding_card_id IS NULL`,
  );

  const outcomes: QaFindingOutcome[] = [];
  const toAssign: Array<{ caseId: string; card: KanbanCardRow }> = [];

  getDb().transaction(() => {
    for (const result of findings) {
      if (result.finding_card_id) continue;
      const qaCase = cases.get(result.case_id);
      if (!qaCase) continue;

      const open = openFindingCardForCase(plan, qaCase, run.id);
      if (open) {
        if (claimResult.run(open.id, result.id).changes === 0) continue;
        s.createKanbanCardComment.run(
          uuidv4(),
          open.id,
          QA_FINDING_AUTHOR,
          buildQaFindingRepeatComment({
            run,
            result,
            screenshots,
            ...(plan.kind === 'release_sweep' ? { sweepEnvironment: plan.deploy_environment } : {}),
          }),
        );
        outcomes.push({ caseId: result.case_id, action: 'commented', cardId: open.id });
        continue;
      }

      const { board, columns } = getOrCreateBoard(s, plan.project_id);
      const todo =
        columns.find((c) => c.name.toLowerCase() === 'to do') ??
        [...columns].sort((a, b) => a.position - b.position)[0];
      if (!todo) {
        console.warn(`[qa] board for ${plan.project_id} has no columns; finding card not filed`);
        continue;
      }
      const siblings = s.getKanbanCardsByColumn.all(todo.id) as KanbanCardRow[];
      const position = siblings.length > 0 ? Math.max(...siblings.map((c) => c.position)) + 1 : 0;
      const { title, description } = buildQaFindingCard({
        plan,
        run,
        qaCase,
        result,
        screenshots,
      });
      const cardId = uuidv4();
      s.createKanbanCard.run(
        cardId,
        todo.id,
        board.id,
        title,
        description,
        'high',
        null,
        QA_FINDING_LABEL,
        null,
        null,
        ownerUserId,
        null,
        position,
      );
      if (plan.epic_id) {
        linkCardToEpic(s, { cardId, boardId: board.id, epicId: plan.epic_id });
      }
      claimResult.run(cardId, result.id);
      toAssign.push({ caseId: result.case_id, card: s.getKanbanCard.get(cardId) as KanbanCardRow });
    }
  })();

  if (outcomes.length > 0 || toAssign.length > 0) {
    deps.broadcast({ type: 'kanban_update', projectId: plan.project_id });
  }

  if (toAssign.length > 0) {
    requestReflectionForQaFindings({
      projectId: plan.project_id,
      qaRunId: run.id,
      workSessionId: qaWorkSessionId(run, plan),
      findings: toAssign.map(({ card }) => `- ${card.title}`),
    });
  }

  if (plan.auto_fix !== 1) {
    for (const { caseId, card } of toAssign) {
      outcomes.push({ caseId, action: 'filed', cardId: card.id, sessionId: null });
    }
    return outcomes;
  }
  const devAgent = pickMainDevAgent(project as Project);
  for (const { caseId, card } of toAssign) {
    const outcome = await assignFinding(deps, {
      card,
      projectId: plan.project_id,
      agentId: devAgent?.id ?? null,
      ownerUserId,
    });
    outcomes.push({ caseId, action: 'filed', cardId: card.id, ...outcome });
  }
  return outcomes;
}

/**
 * The session whose work a QA run tested: the session whose preview it drove,
 * else the session linked to the plan's card. Never the QA session itself.
 */
export function qaWorkSessionId(
  run: Pick<QaRunRow, 'preview_session_id' | 'session_id'>,
  plan: Pick<QaPlanRow, 'card_id'>,
): string | null {
  let sessionId = run.preview_session_id;
  if (!sessionId && plan.card_id) {
    const card = getStmts().getKanbanCard.get(plan.card_id) as KanbanCardRow | undefined;
    sessionId = card?.session_id ?? null;
  }
  return sessionId && sessionId !== run.session_id ? sessionId : null;
}

async function assignFinding(
  deps: AssignCardDeps,
  args: {
    card: KanbanCardRow;
    projectId: string;
    agentId: string | null;
    ownerUserId: string | null;
  },
): Promise<{ sessionId: string | null; error?: string }> {
  const note = (error: string) => {
    getStmts().createKanbanCardComment.run(
      uuidv4(),
      args.card.id,
      QA_FINDING_AUTHOR,
      `Could not start a fix session: ${error}. Assign this card to start one.`,
    );
    deps.broadcast({ type: 'kanban_update', projectId: args.projectId });
    return { sessionId: null, error };
  };
  if (!args.agentId) return note('this project has no dev agent');
  try {
    const result = await assignKanbanCard(deps, {
      card: args.card,
      projectId: args.projectId,
      agentId: args.agentId,
      ownerUserId: args.ownerUserId,
    });
    if (result.ok) return { sessionId: result.sessionId };
    const body = result.body as { message?: unknown; error?: unknown };
    return note(String(body.message ?? body.error ?? `assign failed (${result.status})`));
  } catch (err) {
    console.error('[qa] finding card assign failed:', err);
    return note(err instanceof Error ? err.message : String(err));
  }
}
