/**
 * Links a production defect to the merged card that probably caused it.
 *
 * A defect is a filed signal card, a rollback a person or the deploy health watch
 * started, or a revert. The places that see one report it (`escaped-defect-events.ts`),
 * and {@link startEscapedDefectLinks} listens in the live Hub only. The suspects are
 * the cards merged in the 14 days before the defect was first seen:
 *
 *   - revert: the card of the reverted pull request;
 *   - rollback: the cards of the releases it took back (`escaped-defect-releases.ts`);
 *   - signal: by release, file and feature (`escaped-defect-match.ts`, which also
 *     says what each confidence means).
 *
 * Without a match there is no link. A defect is matched once: a link a person
 * removed or replaced stays that way.
 *
 * Every link also tells the next QA draft for the feature what escaped, and how
 * sure the link is. When the cause had approved acceptance cases, one more case is
 * proposed on the card of the defect: in its draft, or waiting for a person to add it
 * when the list there was already decided.
 */
import { randomUUID } from 'crypto';
import { existsSync } from 'fs';
import { resolveDefaultBranchHistory } from '../agent-quality-stats.js';
import {
  AcceptanceCaseError,
  addProposedCaseToList,
  cardAcceptanceCaseState,
  getAcceptanceCases,
  proposeAcceptanceCase,
  proposedCaseComment,
  type AcceptanceCaseInput,
} from '../card-acceptance-cases.js';
import { currentDbHandle, withDbHandle, type DbHandle } from '../db.js';
import { healthCheckRolledBackBy } from '../deploy/deploy-health-store.js';
import { runInOrg } from '../org-context.js';
import { currentOrg, findOrgProject, orgBroadcast, stayInOrg } from '../org-work.js';
import { featuresForPath, loadFeatureMap, type FeatureMap } from '../feature-map.js';
import { deleteEscapedDefectMiss, saveEscapedDefectMiss } from '../finalize/qa-escaped-defects.js';
import type {
  DeploymentRow,
  KanbanBoardRow,
  KanbanCardCommentRow,
  KanbanCardRow,
  Project,
  RouteDeps,
} from '../types.js';
import { ACCEPTANCE_CASE_LIMITS } from '../../shared/utils/acceptanceCases.js';
import { AUTO_ROLLBACK_TRIGGER } from '../../shared/utils/deployHealth.js';
import { deploymentReleaseLabel } from '../../shared/utils/deploymentReleaseLabel.js';
import {
  ESCAPED_DEFECT_CONFIDENCE_LABELS,
  type CardEscapedDefects,
  type EscapedDefectConfidence,
  type EscapedDefectKind,
  type EscapedDefectLink,
  type EscapedDefectMatch,
} from '../../shared/utils/escapedDefects.js';
import { SIGNAL_SOURCE_LABELS } from '../../shared/utils/signals.js';
import {
  findReverts,
  isChangeOfCommit,
  mergedChanges,
  withChangedFiles,
  type ChangeWithFiles,
  type MergedChange,
  type RevertedCommit,
} from './escaped-defect-changes.js';
import {
  emitEscapedDefect,
  onDefectReport,
  type DefectReport,
  type EscapedDefectEvent,
} from './escaped-defect-events.js';
import {
  confidenceFor,
  featuresOfHints,
  matchSignal,
  ROLLBACK_LIMITS,
  type DefectHints,
} from './escaped-defect-match.js';
import { cardsBlamedBefore, cardsOfRelease, cardsRolledBack } from './escaped-defect-releases.js';
import {
  cardEscapedDefects,
  getLink,
  insertLink,
  linkRow,
  linksOfDefect,
  updateLink,
  type EscapedDefectRow,
} from './escaped-defect-store.js';
import { nameCard, oneLine, type SignalEvidence } from './signal-card-body.js';
import type { SignalRow } from './signal-store.js';

export {
  cardEscapedDefects,
  listEscapedDefects,
  pageEscapedDefects,
} from './escaped-defect-store.js';
export { onEscapedDefect, type EscapedDefectEvent } from './escaped-defect-events.js';

/** A change merged longer than this before a defect was first seen is not its cause. */
export const ESCAPED_DEFECT_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;
export const ESCAPED_DEFECT_SWEEP_CRON = '*/15 * * * *';
/** Files kept of a change, for matching later QA drafts. */
const MAX_FILES = 300;
const MAX_STEPS = 10;

type Deps = Pick<RouteDeps, 'broadcast' | 'findProject'>;

/** What the proposed case is written from. Every value is redacted and one line. */
interface DefectEvidence extends DefectHints {
  environment?: string;
  release?: string;
  reproSteps?: string[];
  /** Who started a rollback: a person, or the deploy health watch. */
  rollback?: 'manual' | 'automatic';
}

interface Defect {
  projectId: string;
  kind: EscapedDefectKind;
  id: string;
  title: string;
  seenAt: number;
  cardId: string | null;
  evidence: DefectEvidence;
}

interface Suspect {
  change: ChangeWithFiles;
  matchedBy: EscapedDefectMatch;
  confidence: EscapedDefectConfidence;
}

/** Fixed when the defect is reported: the active organization can change while git answers. */
interface Context {
  org: DbHandle;
  project: Project;
  broadcast: Deps['broadcast'];
}

const sqlMs = (time: string): number => Date.parse(`${time.replace(' ', 'T')}Z`);

function evidenceOf(evidence: SignalEvidence): DefectEvidence {
  const text = (value: unknown, max = 300) => oneLine(value, max) || undefined;
  const steps = (Array.isArray(evidence.reproSteps) ? evidence.reproSteps : [])
    .slice(0, MAX_STEPS)
    .flatMap((step) => text(step) ?? []);
  return {
    environment: text(evidence.environment),
    release: text(evidence.release),
    route: text(evidence.route),
    path: text(evidence.path),
    feature: text(evidence.feature),
    ...(steps.length > 0 && { reproSteps: steps }),
  };
}

const featureMapOf = async (project: Project): Promise<FeatureMap | null> =>
  project.cwd && existsSync(project.cwd) ? (await loadFeatureMap(project.cwd)).map : null;

/** The changes merged in the window before the defect, without the card of the defect itself. */
const suspectsOf = ({ org }: Context, defect: Defect): MergedChange[] =>
  mergedChanges(
    org,
    defect.projectId,
    defect.seenAt - ESCAPED_DEFECT_WINDOW_MS,
    defect.seenAt,
  ).filter((change) => change.cardId !== defect.cardId);

const isLinked = ({ org }: Context, defect: Pick<Defect, 'projectId' | 'kind' | 'id'>): boolean =>
  linksOfDefect(org.db, defect).length > 0;

// ── What each report leads to ─────────────────────────────────────────────

async function linkSignal(
  ctx: Context,
  report: Extract<DefectReport, { kind: 'signal_card' }>,
): Promise<void> {
  const row = ctx.org.db.prepare('SELECT * FROM signal_cards WHERE id = ?').get(report.signalId) as
    | SignalRow
    | undefined;
  if (!row?.card_id) return;
  const defect: Defect = {
    projectId: row.project_id,
    kind: 'signal_card',
    id: row.id,
    title: row.title,
    // A problem that came back is a new defect, from the day it came back.
    seenAt: report.cameBack ? row.last_seen_at : row.first_seen_at,
    cardId: row.card_id,
    evidence: evidenceOf(report.evidence),
  };
  if (isLinked(ctx, defect)) return;
  const [changes, featureMap] = await Promise.all([
    withChangedFiles(ctx.org, ctx.project, suspectsOf(ctx, defect)),
    featureMapOf(ctx.project),
  ]);
  const matches = matchSignal({
    changes,
    featureMap,
    hints: defect.evidence,
    releaseCards: cardsOfRelease(ctx.org, defect.projectId, defect.evidence, defect.seenAt),
  });
  store(ctx, defect, matches, featureMap);
}

async function linkRollback(ctx: Context, deploymentId: string): Promise<void> {
  const rollback = ctx.org.db
    .prepare('SELECT * FROM deployments WHERE id = ?')
    .get(deploymentId) as DeploymentRow | undefined;
  const undone = rollback && cardsRolledBack(ctx.org, rollback);
  if (!undone) return;
  const automatic = rollback.trigger === AUTO_ROLLBACK_TRIGGER;
  const release = deploymentReleaseLabel(undone.from).label;
  const defect: Defect = {
    projectId: rollback.project_id,
    kind: 'rollback',
    id: rollback.id,
    title: oneLine(
      `${automatic ? 'Automatic rollback' : 'Rollback'} of ${rollback.environment} from ${release} to ${deploymentReleaseLabel(undone.to).label}`,
      300,
    ),
    // Stored in whole seconds: a merge in the same second still counts.
    seenAt: sqlMs(rollback.created_at) + 999,
    // The health watch files the card of the failed release before it goes back.
    cardId: withDbHandle(ctx.org, () => healthCheckRolledBackBy(rollback.id))?.card_id ?? null,
    evidence: {
      environment: oneLine(rollback.environment, 100),
      release: oneLine(release, 100),
      rollback: automatic ? 'automatic' : 'manual',
    },
  };
  if (isLinked(ctx, defect)) return;
  const confidence = confidenceFor(undone.cards.size, ROLLBACK_LIMITS);
  const before = cardsBlamedBefore(ctx.org, rollback, undone.from);
  const shipped = suspectsOf(ctx, defect).filter(
    ({ cardId }) => undone.cards.has(cardId) && !before.has(cardId),
  );
  const [changes, featureMap] = await Promise.all([
    withChangedFiles(ctx.org, ctx.project, shipped),
    featureMapOf(ctx.project),
  ]);
  store(
    ctx,
    defect,
    changes.map((change) => ({ change, matchedBy: 'rollback', confidence })),
    featureMap,
  );
}

/** One revert commit, which can undo several changes. */
async function linkRevert(
  ctx: Context,
  revert: { sha: string; seenAt: number; prNumber: number | null; targets: RevertedCommit[] },
): Promise<void> {
  const projectId = ctx.project.id;
  const id = { projectId, kind: 'revert' as const, id: revert.sha };
  const from = revert.seenAt - ESCAPED_DEFECT_WINDOW_MS;
  // To the end: the merge of the revert itself can be recorded long after its commit.
  const changes = mergedChanges(ctx.org, projectId, from, Number.MAX_SAFE_INTEGER);
  const own = changes.find((change) =>
    isChangeOfCommit(change, { sha: revert.sha, prNumber: revert.prNumber }),
  );
  const links = linksOfDefect(ctx.org.db, id);
  if (links.length > 0) {
    if (own) nameFix(ctx, links, own.cardId);
    return;
  }
  const undone = changes.filter(
    (change) =>
      change.mergedAt <= revert.seenAt && revert.targets.some((t) => isChangeOfCommit(change, t)),
  );
  if (undone.length === 0) return;
  const titles = undone.map(
    (change) => (ctx.org.stmts.getKanbanCard.get(change.cardId) as KanbanCardRow).title,
  );
  const defect: Defect = {
    ...id,
    title: oneLine(`Revert of ${titles.join(', ')}`, 300),
    seenAt: revert.seenAt,
    cardId: own && undone.every((c) => c.cardId !== own.cardId) ? own.cardId : null,
    evidence: {},
  };
  const [withFiles, featureMap] = await Promise.all([
    withChangedFiles(ctx.org, ctx.project, undone),
    featureMapOf(ctx.project),
  ]);
  store(
    ctx,
    defect,
    withFiles.map((change) => ({ change, matchedBy: 'revert', confidence: 'certain' })),
    featureMap,
  );
}

/**
 * The links of a revert that was found before its own merge was recorded get its card.
 * A case that was kept as a comment on the cause moves there, unless a person dealt
 * with it: the comment is gone, or the card of the fix has the case.
 */
function nameFix(
  { org, project, broadcast }: Context,
  links: readonly EscapedDefectRow[],
  fixId: string,
): void {
  if (links.some((l) => l.defect_card_id !== null || l.cause_card_id === fixId)) return;
  withDbHandle(org, () =>
    org.db
      .transaction(() => {
        for (const { id } of links) updateLink(org.db, id, { defect_card_id: fixId });
        const kept = links.find((l) => l.proposed_as === 'comment' && l.state !== 'removed');
        if (!kept) return;
        const proposed = JSON.parse(kept.proposed_case!) as ProposedCase;
        const text = proposedCaseComment(proposed, NO_FIX_CARD);
        const comment = (
          org.stmts.getKanbanCardComments.all(kept.cause_card_id) as KanbanCardCommentRow[]
        ).find((c) => c.content === text);
        const { cases } = getAcceptanceCases({ projectId: project.id, cardId: fixId });
        if (!comment || cases.some((c) => c.title === proposed.title)) return;
        org.stmts.deleteKanbanCardComment.run(comment.id);
        placeCase(org, broadcast, kept, proposed, fixId);
      })
      .immediate(),
  );
  broadcast({ type: 'kanban_update', projectId: project.id });
}

/** The reverts a merge brought in, or without a commit all of the last 14 days. */
async function linkReverts(ctx: Context, mergedSha?: string): Promise<void> {
  const history = await resolveDefaultBranchHistory(ctx.project);
  if (!history) return;
  const reverts = await findReverts(
    history,
    mergedSha ? { mergedSha } : { sinceMs: Date.now() - ESCAPED_DEFECT_WINDOW_MS },
  );
  for (const sha of new Set(reverts.map((revert) => revert.integrationSha))) {
    const group = reverts.filter((revert) => revert.integrationSha === sha);
    await linkRevert(ctx, {
      sha,
      // A commit time is in whole seconds, and can be before the merge was recorded.
      seenAt: mergedSha ? Date.now() : group[0]!.at * 1000 + 999,
      prNumber: group[0]!.revertPrNumber,
      targets: group.flatMap((revert) => revert.targets),
    });
  }
}

async function handle(ctx: Context, report: DefectReport): Promise<void> {
  switch (report.kind) {
    case 'signal_card':
      return linkSignal(ctx, report);
    case 'rollback':
      return linkRollback(ctx, report.deploymentId);
    case 'merge':
      return linkReverts(ctx, report.mergedSha);
    case 'revert': {
      const mergedSha = ctx.org.db
        .prepare('SELECT merged_sha FROM pull_requests WHERE project_id = ? AND number = ?')
        .pluck()
        .get(report.projectId, report.prNumber) as string | null | undefined;
      if (!mergedSha) return;
      return linkRevert(ctx, {
        sha: report.revertSha,
        seenAt: Date.now(),
        prNumber: null,
        targets: [{ sha: mergedSha, prNumber: report.prNumber }],
      });
    }
  }
}

// ── Storing a link and what follows from it ───────────────────────────────

function causeColumns(
  defect: Pick<Defect, 'evidence'>,
  change: ChangeWithFiles,
  featureMap: FeatureMap | null,
) {
  const files = change.files?.slice(0, MAX_FILES) ?? null;
  // The feature that broke, else every feature the change touched.
  const broken = featuresOfHints(featureMap, defect.evidence, files ?? []);
  const touched = featureMap ? (files ?? []).flatMap((f) => featuresForPath(featureMap, f)) : [];
  const features = broken.length > 0 ? broken : touched;
  return {
    cause_card_id: change.cardId,
    cause_pr_url: change.prUrl || null,
    cause_run_id: change.runId,
    cause_session_id: change.sessionId,
    cause_agent_id: change.agentId,
    cause_merged_at: change.mergedAt,
    cause_files: files && JSON.stringify(files),
    cause_features: JSON.stringify([...new Set(features.map((f) => f.id))]),
  };
}

function store(
  ctx: Context,
  defect: Defect,
  suspects: readonly Suspect[],
  featureMap: FeatureMap | null,
): void {
  if (suspects.length === 0) return;
  // The newest merge of a card stands for it: `suspects` are newest first.
  const byCard = new Map<string, Suspect>();
  for (const s of suspects) if (!byCard.has(s.change.cardId)) byCard.set(s.change.cardId, s);
  const { org, project, broadcast } = ctx;
  const created = withDbHandle(org, () =>
    org.db
      .transaction(() => {
        if (isLinked(ctx, defect)) return [];
        return [...byCard.values()].map(({ change, matchedBy, confidence }) => {
          const row: EscapedDefectRow = {
            id: randomUUID(),
            project_id: defect.projectId,
            defect_kind: defect.kind,
            defect_id: defect.id,
            defect_card_id: defect.cardId,
            defect_title: defect.title,
            defect_seen_at: defect.seenAt,
            evidence: JSON.stringify(defect.evidence),
            ...causeColumns(defect, change, featureMap),
            matched_by: matchedBy,
            confidence,
            state: 'unconfirmed',
            decided_by_user_id: null,
            decided_at: null,
            proposed_case: null,
            proposed_as: null,
            created_at: Date.now(),
          };
          insertLink(org.db, row);
          return row.id;
        });
      })
      .immediate(),
  );
  for (const id of created) applyLink(org, broadcast, id, featureMap);
  if (created.length > 0) broadcast({ type: 'kanban_update', projectId: project.id });
  for (const id of created) {
    emitEscapedDefect({ type: 'created', link: withDbHandle(org, () => getLink(org.db, id)) });
  }
}

/** Brings the QA memory and the proposed case in line with a link. The link stays if this fails. */
function applyLink(
  org: DbHandle,
  broadcast: Deps['broadcast'],
  linkId: string,
  featureMap: FeatureMap | null,
): void {
  try {
    withDbHandle(org, () => {
      const row = linkRow(org.db, linkId)!;
      rememberForQa(org, row);
      if (row.state !== 'removed') proposeCase(org, broadcast, row, featureMap);
    });
  } catch (err) {
    console.error(`[escaped-defects] what follows from link ${linkId} failed:`, err);
  }
}

function rememberForQa(org: DbHandle, row: EscapedDefectRow): void {
  if (row.state === 'removed') {
    deleteEscapedDefectMiss(org.db, row.id);
    return;
  }
  const cause = org.stmts.getKanbanCard.get(row.cause_card_id) as KanbanCardRow | undefined;
  const { release, environment, route, path } = JSON.parse(row.evidence) as DefectEvidence;
  const where = [
    environment && `environment ${environment}`,
    release && `release ${release}`,
    route && `route ${route}`,
    path && `file ${path}`,
  ].filter(Boolean);
  saveEscapedDefectMiss(org.db, {
    linkId: row.id,
    projectId: row.project_id,
    note: [
      `"${row.defect_title}", first seen ${new Date(row.defect_seen_at).toISOString().slice(0, 10)}`,
      ...(where.length > 0 ? [` (${where.join(', ')})`] : []),
      ...(cause ? [`. Traced to the merged change "${oneLine(cause.title, 200)}"`] : []),
      `. ${row.state === 'confirmed' ? 'A person confirmed this' : ESCAPED_DEFECT_CONFIDENCE_LABELS[row.confidence]}`,
      '.',
    ].join(''),
    featureIds: JSON.parse(row.cause_features) as string[],
    files: JSON.parse(row.cause_files ?? '[]') as string[],
    userId: row.decided_by_user_id,
  });
}

/** Whether the card has approved cases now, or Finalize QA ran cases approved for it. */
function hadApprovedCases(org: DbHandle, cardId: string): boolean {
  if (cardAcceptanceCaseState(cardId) === 'approved') return true;
  return Boolean(
    org.db
      .prepare(
        `SELECT 1 FROM finalize_qa_plans f JOIN qa_plans p ON p.id = f.plan_id
          WHERE f.source = 'card_plan' AND p.card_id = ? LIMIT 1`,
      )
      .get(cardId),
  );
}

/** One case per defect, however many cards it is linked to. */
function proposeCase(
  org: DbHandle,
  broadcast: Deps['broadcast'],
  row: EscapedDefectRow,
  featureMap: FeatureMap | null,
): void {
  const defect = { projectId: row.project_id, kind: row.defect_kind, id: row.defect_id };
  if (linksOfDefect(org.db, defect).some((link) => link.proposed_as)) return;
  if (!hadApprovedCases(org, row.cause_card_id)) return;
  const cause = org.stmts.getKanbanCard.get(row.cause_card_id) as KanbanCardRow | undefined;
  if (!cause) return;
  placeCase(org, broadcast, row, proposedCase(row, cause, featureMap), row.defect_card_id);
}

type ProposedCase = Omit<AcceptanceCaseInput, 'id'>;

const NO_FIX_CARD =
  'No card stands for the fix yet, so it is kept here, on the card the defect was traced to.';

/** In the draft of the card of the fix, else as a comment: there, or on the cause without one. */
function placeCase(
  org: DbHandle,
  broadcast: Deps['broadcast'],
  row: EscapedDefectRow,
  proposed: ProposedCase,
  fixId: string | null,
): void {
  const fix = fixId ? (org.stmts.getKanbanCard.get(fixId) as KanbanCardRow | undefined) : undefined;
  if (
    fix &&
    proposeAcceptanceCase(
      { broadcast },
      { projectId: row.project_id, cardId: fix.id },
      proposed,
      row.id,
    )
  ) {
    updateLink(org.db, row.id, { proposed_case: JSON.stringify(proposed), proposed_as: 'case' });
    return;
  }
  const why = fix
    ? 'The acceptance cases of this card were already decided, so they were not changed. A person can add this one under "Suspected cause" on this card.'
    : NO_FIX_CARD;
  org.stmts.createKanbanCardComment.run(
    randomUUID(),
    fix?.id ?? row.cause_card_id,
    'Agent Hub',
    proposedCaseComment(proposed, why),
  );
  updateLink(org.db, row.id, {
    proposed_case: JSON.stringify(proposed),
    proposed_as: fix ? 'pending' : 'comment',
  });
}

/** The title of the defect. That of a signal card starts with its source, which is no part of the problem. */
function problemOf(row: EscapedDefectRow): string {
  if (row.defect_kind !== 'signal_card') return row.defect_title;
  const label = Object.values(SIGNAL_SOURCE_LABELS).find((l) =>
    row.defect_title.startsWith(`${l}: `),
  );
  return label ? row.defect_title.slice(label.length + 2) : row.defect_title;
}

/** A template, filled from the fields of the evidence. Text from production is only quoted. */
function proposedCase(
  row: EscapedDefectRow,
  cause: KanbanCardRow,
  featureMap: FeatureMap | null,
): ProposedCase {
  const evidence = JSON.parse(row.evidence) as DefectEvidence;
  const features = JSON.parse(row.cause_features) as string[];
  const feature = featureMap?.features.find((f) => f.id === features[0]) ?? null;
  const quote = (text: string) => `"${text.replace(/"/g, "'")}"`;
  const steps = [
    ...(feature
      ? [`Open ${feature.name}${feature.route ? ` (${feature.route})` : ''}.`]
      : evidence.route
        ? [`Open the page the problem was seen on: ${quote(evidence.route)}.`]
        : []),
    ...(evidence.reproSteps?.length
      ? evidence.reproSteps.map((step) => `The report says: ${quote(step)}`)
      : [
          `Use what ${nameCard({ id: cause.id, title: cause.title, shortId: cause.short_id })} changed.`,
        ]),
  ];
  const title = problemOf(row);
  return {
    title: `Does not happen again: ${title}`.slice(0, ACCEPTANCE_CASE_LIMITS.title),
    steps: steps
      .map((step, i) => `${i + 1}. ${step}`)
      .join('\n')
      .slice(0, ACCEPTANCE_CASE_LIMITS.steps),
    expected: `It works, and the problem found in production does not occur: ${quote(title)}`,
    featureId: feature?.id ?? null,
    covers: 'A defect that got past QA. Proposed by Agent Hub.',
  };
}

// ── What a person decides ─────────────────────────────────────────────────

export class EscapedDefectError extends Error {
  constructor(
    readonly status: 400 | 404 | 409,
    message: string,
  ) {
    super(message);
  }
}

interface Decision {
  projectId: string;
  /** The card the link is shown on: that of the defect or of the cause. */
  cardId: string;
  linkId: string;
  userId: string | null;
}

function decidedLink(org: DbHandle, { projectId, cardId, linkId }: Decision): EscapedDefectRow {
  const row = linkRow(org.db, linkId);
  if (
    row?.project_id !== projectId ||
    (row.defect_card_id !== cardId && row.cause_card_id !== cardId)
  ) {
    throw new EscapedDefectError(404, 'This card has no such link');
  }
  return row;
}

const decided = (state: 'confirmed' | 'removed', userId: string | null) => ({
  state,
  decided_by_user_id: userId,
  decided_at: Date.now(),
});

/** Agree with a link. Brings a removed one back. */
export async function confirmEscapedDefect(
  deps: Deps,
  decision: Decision,
): Promise<EscapedDefectLink> {
  const org = currentDbHandle();
  const row = decidedLink(org, decision);
  return stayInOrg(() =>
    settle(deps, org, row, () => {
      updateLink(org.db, row.id, decided('confirmed', decision.userId));
      return { id: row.id, type: 'confirmed' };
    }),
  );
}

/** Say that the card did not cause the defect. The link is kept as removed. */
export function removeEscapedDefect(deps: Deps, decision: Decision): EscapedDefectLink {
  const org = currentDbHandle();
  const row = decidedLink(org, decision);
  updateLink(org.db, row.id, decided('removed', decision.userId));
  applyLink(org, deps.broadcast, row.id, null);
  deps.broadcast({ type: 'kanban_update', projectId: row.project_id });
  return getLink(org.db, row.id);
}

/** What a person does with a case that waits on the card of the defect. */
export function settleProposedCase(
  deps: Deps,
  decision: Decision,
  choice: 'add' | 'dismiss',
): CardEscapedDefects {
  const org = currentDbHandle();
  const { projectId, cardId } = decision;
  org.db
    .transaction(() => {
      const row = decidedLink(org, decision);
      if (row.defect_card_id !== cardId || row.proposed_as !== 'pending') {
        throw new EscapedDefectError(404, 'No proposed case waits on this card');
      }
      if (choice === 'add') {
        const proposed = JSON.parse(row.proposed_case!) as ProposedCase;
        try {
          addProposedCaseToList(deps, { projectId, cardId }, proposed, row.id);
        } catch (e) {
          if (e instanceof AcceptanceCaseError) throw new EscapedDefectError(409, e.message);
          throw e;
        }
      }
      updateLink(org.db, row.id, { proposed_as: choice === 'add' ? 'case' : 'dismissed' });
    })
    .immediate();
  deps.broadcast({ type: 'kanban_update', projectId });
  return cardEscapedDefects(projectId, cardId);
}

/** Name another card as the cause. The old link is kept as removed. */
export async function changeEscapedDefectCause(
  deps: Deps,
  decision: Decision & { causeCardId: string },
): Promise<EscapedDefectLink> {
  return stayInOrg(() => changeCause(deps, decision));
}

async function changeCause(
  deps: Deps,
  decision: Decision & { causeCardId: string },
): Promise<EscapedDefectLink> {
  const org = currentDbHandle();
  const { projectId, causeCardId, userId } = decision;
  const row = decidedLink(org, decision);
  if (row.cause_card_id === causeCardId) return confirmEscapedDefect(deps, decision);
  const cause = org.stmts.getKanbanCard.get(causeCardId) as KanbanCardRow | undefined;
  const board = cause && (org.stmts.getKanbanBoardById.get(cause.board_id) as KanbanBoardRow);
  if (board?.project_id !== projectId) {
    throw new EscapedDefectError(400, 'The cause must be a card of this project');
  }
  if (causeCardId === row.defect_card_id) {
    throw new EscapedDefectError(400, 'A card cannot be the cause of its own defect');
  }
  const project = deps.findProject(projectId)!;
  // A person knows better than the 14 days, so the newest merge before the defect counts.
  const merge = mergedChanges(org, projectId, 0, row.defect_seen_at).find(
    (change) => change.cardId === causeCardId,
  );
  const [[change], featureMap] = await Promise.all([
    withChangedFiles(org, project, merge ? [merge] : []),
    featureMapOf(project),
  ]);
  const agentId = cause!.session_id
    ? (org.db
        .prepare('SELECT agent_id FROM sessions WHERE id = ?')
        .pluck()
        .get(cause!.session_id) as string | undefined)
    : undefined;
  const columns = change
    ? causeColumns({ evidence: JSON.parse(row.evidence) as DefectEvidence }, change, featureMap)
    : {
        cause_card_id: causeCardId,
        cause_pr_url: cause!.pr_url,
        cause_run_id: null,
        cause_session_id: cause!.session_id,
        cause_agent_id: agentId ?? null,
        cause_merged_at: null,
        cause_files: null,
        cause_features: '[]',
      };
  return settle(deps, org, row, () => {
    const now = decided('confirmed', userId);
    updateLink(org.db, row.id, { ...now, state: 'removed' });
    const known = linksOfDefect(org.db, {
      projectId,
      kind: row.defect_kind,
      id: row.defect_id,
    }).find((link) => link.cause_card_id === causeCardId);
    const person = { ...columns, ...now, matched_by: 'person', confidence: 'certain' } as const;
    if (known) {
      updateLink(org.db, known.id, now);
      return { id: known.id, type: 'confirmed' };
    }
    const id = randomUUID();
    insertLink(org.db, {
      ...row,
      ...person,
      id,
      proposed_case: null,
      proposed_as: null,
      created_at: Date.now(),
    });
    return { id, type: 'created' };
  });
}

async function settle(
  deps: Deps,
  org: DbHandle,
  before: EscapedDefectRow,
  write: () => { id: string; type: EscapedDefectEvent['type'] },
): Promise<EscapedDefectLink> {
  const { id, type } = org.db.transaction(write).immediate();
  const project = findOrgProject(before.project_id);
  const featureMap = project ? await featureMapOf(project) : null;
  if (id !== before.id) applyLink(org, deps.broadcast, before.id, null);
  applyLink(org, deps.broadcast, id, featureMap);
  deps.broadcast({ type: 'kanban_update', projectId: before.project_id });
  const link = withDbHandle(org, () => getLink(org.db, id));
  emitEscapedDefect({ type, link });
  return link;
}

// ── Listening ─────────────────────────────────────────────────────────────

/**
 * Starts linking the defects that are reported, one after the other. `settled`
 * resolves once those reported so far are dealt with. `sweep` looks for reverts
 * nobody reported, such as one merged on GitHub, in projects whose default branch
 * moved since the last time.
 */
export function startEscapedDefectLinks(deps: Deps & Pick<RouteDeps, 'getProjects'>): {
  stop: () => void;
  settled: () => Promise<void>;
  sweep: () => Promise<void>;
} {
  let work = Promise.resolve();
  const heads = new Map<string, string>();
  const enqueue = (project: Project, what: string, run: (ctx: Context) => Promise<void>): void => {
    const home = currentOrg();
    const ctx: Context = {
      ...{ org: home.handle, project },
      broadcast: orgBroadcast(deps.broadcast),
    };
    work = work
      .then(() => runInOrg(home, () => run(ctx)))
      .catch((err: unknown) => {
        console.error(`[escaped-defects] ${project.id}: ${what} was not linked:`, err);
      });
  };
  const stop = onDefectReport((report) => {
    // The health watch rolls back in organizations that are not the active one.
    const project = findOrgProject(report.projectId);
    if (project) enqueue(project, report.kind, (ctx) => handle(ctx, report));
  });
  const sweep = (): Promise<void> => {
    for (const project of deps.getProjects()) {
      enqueue(project, 'the default branch', async (ctx) => {
        const history = await resolveDefaultBranchHistory(project);
        if (!history || heads.get(project.id) === history.headSha) return;
        await linkReverts(ctx);
        heads.set(project.id, history.headSha);
      });
    }
    return work;
  };
  return { stop, settled: () => work, sweep };
}
