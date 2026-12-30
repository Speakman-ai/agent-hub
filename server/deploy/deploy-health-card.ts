/**
 * The card a failed health check files on the project's board: which checks
 * failed, which release range, which cards that range shipped, and the output of
 * the deploy.
 *
 * One card per environment and release range. The same release failing again
 * adds a comment to it, and brings it back when it was already Done.
 */
import { randomUUID } from 'crypto';
import { secondsText } from '../../shared/utils/deployHealth.js';
import { switchedBackSchemaNote } from '../../shared/utils/productionDeploy.js';
import { getDb, getStmts } from '../db.js';
import { isColumnDone } from '../kanban-blockers.js';
import { getOrCreateBoard } from '../routes/board.js';
import { serializeSourceMeta } from '../source-provenance.js';
import { getRelease } from '../preview/production-release-store.js';
import type { BroadcastFn, DeploymentRow, KanbanCardRow, KanbanColumnRow } from '../types.js';
import { patchHealthCheck, storedPolls, type DeploymentHealthRow } from './deploy-health-store.js';
import { getDeployment, resolveDeploymentReleaseCandidates } from './deployment-store.js';
import type { ReleaseRangeLinks } from './release-range.js';

export const DEPLOY_HEALTH_CARD_SOURCE = 'deploy_health';
export const DEPLOY_HEALTH_CARD_LABEL = 'deploy-health';
const COMMENT_AUTHOR = 'Agent Hub';
/** A first release can contain every card of the project. */
const MAX_LINKED_CARDS = 50;

export const shortRef = (ref: string) => (/^[0-9a-f]{40}$/i.test(ref) ? ref.slice(0, 12) : ref);

function rangeText(row: DeploymentHealthRow, deployment: DeploymentRow): string {
  return row.from_ref
    ? `\`${shortRef(row.from_ref)}..${shortRef(deployment.ref)}\``
    : `everything up to \`${shortRef(deployment.ref)}\`, because no release before it was verified`;
}

/** A log cannot end the code block it is in. */
const codeBlock = (text: string) => ['```', text.replaceAll('```', "'''"), '```'].join('\n');

function failingChecks(row: DeploymentHealthRow): string {
  const { everHealthy } = JSON.parse(row.progress) as { everHealthy: boolean };
  const wanted = `${row.expected_status}`;
  return [
    `${row.url} has to answer ${wanted} for ${secondsText(row.window_seconds)}.`,
    everHealthy
      ? `It answered ${wanted} at first and did not keep doing so.`
      : `It never answered ${wanted} within ${secondsText(row.start_timeout_seconds)}.`,
    '',
    codeBlock(
      storedPolls(row)
        .map((p) => `${p.at}  ${p.status ?? `no answer: ${p.error ?? 'unknown error'}`}`)
        .join('\n'),
    ),
  ].join('\n');
}

function whatHappens(row: DeploymentHealthRow): string {
  if (row.is_rollback) {
    return 'This deployment was itself a rollback, so it is not rolled back again. Automatic work is paused.';
  }
  const schema = switchedBackSchemaNote(getRelease(row.deployment_id)?.migration ?? 'none');
  return row.from_ref
    ? `Agent Hub goes back to \`${shortRef(row.from_ref)}\`, the last verified release. The result follows in a comment.${schema ? `\n\n${schema} Its next migration has to work from there.` : ''}`
    : 'No release in this environment was verified before, so there is nothing to go back to. Automatic work is paused.';
}

function shippedCards(row: DeploymentHealthRow, deployment: DeploymentRow): KanbanCardRow[] {
  const links = row.range_links ? (JSON.parse(row.range_links) as ReleaseRangeLinks) : null;
  const { candidates } = resolveDeploymentReleaseCandidates({
    projectId: row.project_id,
    refs: links?.refs ?? [deployment.ref],
    prUrls: links?.prUrls ?? [],
  });
  return candidates
    .slice(0, MAX_LINKED_CARDS)
    .map(({ cardId }) => cardId && (getStmts().getKanbanCard.get(cardId) as KanbanCardRow | null))
    .filter((card): card is KanbanCardRow => !!card);
}

const cardLink = (projectId: string, card: KanbanCardRow) =>
  `[#${card.short_id} ${card.title.replace(/([\\[\]])/g, '\\$1')}](/projects/${encodeURIComponent(projectId)}/board?card=${card.id})`;

/** Card comments are shown as plain text, without Markdown. */
export function commentOnHealthCard(cardId: string, text: string): void {
  if (!getStmts().getKanbanCard.get(cardId)) return;
  getStmts().createKanbanCardComment.run(randomUUID(), cardId, COMMENT_AUTHOR, text);
}

/** File the card, or add to the one this release already has. Stores its id on the check. */
export function fileHealthCard(
  row: DeploymentHealthRow,
  deps: { broadcast: BroadcastFn; projectName: string; createdBy: string | null },
): string {
  const stmts = getStmts();
  const deployment = getDeployment(row.deployment_id)!;
  const sourceId = `${row.environment}:${row.from_ref ?? ''}..${deployment.ref}`;
  const cardId = getDb().transaction((): string => {
    const { board, columns } = getOrCreateBoard(stmts, row.project_id, { includeCards: false });
    const toDo =
      columns.find((c) => c.name.toLowerCase() === 'to do') ??
      [...columns].sort((a, b) => a.position - b.position)[0];
    if (!toDo) throw new Error(`board for ${row.project_id} has no columns`);
    const siblings = stmts.getKanbanCardsByColumn.all(toDo.id) as KanbanCardRow[];
    const position = siblings.length > 0 ? Math.max(...siblings.map((c) => c.position)) + 1 : 0;

    const existing = getDb()
      .prepare(
        `SELECT * FROM kanban_cards WHERE board_id = ? AND source_type = ? AND source_id = ?
          ORDER BY rowid LIMIT 1`,
      )
      .get(board.id, DEPLOY_HEALTH_CARD_SOURCE, sourceId) as KanbanCardRow | undefined;
    if (existing) {
      const column = stmts.getKanbanColumn.get(existing.column_id) as KanbanColumnRow | undefined;
      if (isColumnDone(column?.name)) stmts.moveKanbanCard.run(toDo.id, position, existing.id);
      commentOnHealthCard(
        existing.id,
        [
          `The same release failed again (deployment ${row.deployment_id}).`,
          whatHappens(row).replaceAll('`', ''),
          failingChecks(row).replaceAll('```\n', '').replaceAll('\n```', ''),
        ].join('\n\n'),
      );
      patchHealthCheck(row.deployment_id, { card_id: existing.id });
      return existing.id;
    }

    const shipped = shippedCards(row, deployment);
    const id = randomUUID();
    const description = [
      `The deploy of ${deps.projectName} to ${row.environment} finished, and the app then failed its health check.`,
      '',
      whatHappens(row),
      '',
      '### Failing checks',
      '',
      failingChecks(row),
      '',
      '### Release range',
      '',
      `- ${rangeText(row, deployment)}`,
      `- Deployment: [${shortRef(deployment.ref)} to ${row.environment}](/projects/${encodeURIComponent(row.project_id)}/deployments) (\`${row.deployment_id}\`)`,
      '',
      '### Cards in this release',
      '',
      ...(shipped.length > 0
        ? shipped.map((card) => `- ${cardLink(row.project_id, card)}`)
        : ['No card could be matched to its commits.']),
      '',
      '### Deploy output',
      '',
      codeBlock(row.deploy_log ?? 'No output was kept.'),
      '',
      '### Acceptance criteria',
      '',
      '- [ ] The cause is found and fixed',
      `- [ ] A deploy to ${row.environment} with the fix is verified`,
    ].join('\n');
    stmts.createKanbanCard.run(
      ...[id, toDo.id, board.id],
      `Fix ${shortRef(deployment.ref)}: unhealthy after the deploy to ${row.environment}`,
      description,
      'urgent',
      null, // assignee
      DEPLOY_HEALTH_CARD_LABEL,
      null, // session_id
      null, // github_issue_url
      deps.createdBy,
      null, // assign_model
      position,
    );
    stmts.setKanbanCardProvenance.run(
      DEPLOY_HEALTH_CARD_SOURCE,
      sourceId,
      serializeSourceMeta({
        environment: row.environment,
        fromRef: row.from_ref,
        toRef: deployment.ref,
        deploymentId: row.deployment_id,
        cardIds: shipped.map((card) => card.id),
      }),
      id,
    );
    const filed = stmts.getKanbanCard.get(id) as KanbanCardRow;
    for (const card of shipped) {
      commentOnHealthCard(
        card.id,
        `A release with this card failed its health check in ${row.environment}. See #${filed.short_id} ${filed.title}.`,
      );
    }
    patchHealthCheck(row.deployment_id, { card_id: id });
    return id;
  })();
  deps.broadcast({ type: 'kanban_update', projectId: row.project_id });
  return cardId;
}
