/**
 * What is behind one figure of the pipeline metrics, for
 * GET /api/projects/:projectId/stats/pipeline/items: the changes that were not a first
 * pass, the cards with the most touches or the highest cost, or the escaped defects.
 *
 * Taken from the facts the figures are counted from (`pipeline-metrics.ts`), so that a
 * list always has as many entries as its figure says.
 */
import type Database from 'better-sqlite3';
import type {
  ChangeFacts,
  PipelineFacts,
  PipelineWindow,
  SessionSpend,
} from './pipeline-metrics.js';
import type { EscapedDefectLink } from '../shared/utils/escapedDefects.js';
import type {
  PipelineFigureKey,
  PipelineItem,
  PipelineItems,
} from '../shared/utils/pipelineMetrics.js';

export const PIPELINE_ITEMS_DEFAULT_LIMIT = 100;
export const PIPELINE_ITEMS_MAX_LIMIT = 200;

const STAGE = { review_first_pass: 'review', ci_first_pass: 'ci', qa_first_pass: 'qa' } as const;

interface Picked {
  change: ChangeFacts;
  runId: string | null;
  touches: PipelineItem['touches'];
  usd: number | null;
}

function cardUsd(
  sessionIds: readonly string[],
  spend: ReadonlyMap<string, SessionSpend>,
): number | null {
  const known = sessionIds.flatMap((id) => spend.get(id) ?? []);
  if (!known.some((s) => s.priced > 0)) return null;
  return known.reduce((sum, s) => sum + s.usd, 0);
}

function pick(
  facts: PipelineFacts,
  changes: readonly ChangeFacts[],
  figure: PipelineFigureKey,
): Picked[] {
  const newestFirst = [...changes].sort((a, b) => b.mergedAt - a.mergedAt);
  const picked = (change: ChangeFacts, runId: string | null): Picked => {
    const card = facts.cards.get(change.cardId)!;
    return {
      change,
      runId,
      touches: typeof card.touches === 'string' ? null : card.touches,
      usd: cardUsd(card.sessionIds, facts.spend),
    };
  };
  if (figure in STAGE) {
    const stage = STAGE[figure as keyof typeof STAGE];
    return newestFirst
      .filter((change) => change[stage] === 'later')
      .map((change) => picked(change, change.runIds[stage] ?? change.runIds.last));
  }
  const cards = new Map<string, Picked>();
  for (const change of newestFirst) {
    if (!cards.has(change.cardId)) cards.set(change.cardId, picked(change, change.runIds.last));
  }
  const sizeOf = ({ touches, usd }: Picked): number =>
    figure === 'human_touches' ? (touches ? touches.messages + touches.approvals : 0) : (usd ?? 0);
  return [...cards.values()]
    .filter((item) => sizeOf(item) > 0)
    .sort((a, b) => sizeOf(b) - sizeOf(a));
}

export interface PipelineItemsOptions {
  figure: PipelineFigureKey;
  window: Pick<PipelineWindow, 'since' | 'until'>;
  /** Only what this agent built. Null: only what an unknown agent built. */
  agentId?: string | null | undefined;
  limit: number;
  /** The links of the project; those that count are taken from the facts. */
  links: readonly EscapedDefectLink[];
}

export function pipelineItems(
  db: Database.Database,
  facts: PipelineFacts,
  { figure, window, agentId, limit, links }: PipelineItemsOptions,
): PipelineItems {
  const changes = facts.changes.filter((c) => agentId === undefined || c.agentId === agentId);
  const answer = {
    figure,
    window: {
      since: new Date(window.since).toISOString(),
      until: new Date(window.until).toISOString(),
    },
  };
  if (figure === 'escaped_defects') {
    const cardIds = new Set(changes.map((c) => c.cardId));
    const counted = facts.defects.filter(
      (d) => cardIds.has(d.cardId) && d.mergedAt >= window.since && d.mergedAt < window.until,
    );
    const shown = new Set([...new Set(counted.map((d) => d.defect))].slice(0, limit));
    const linkIds = new Set(counted.flatMap((d) => (shown.has(d.defect) ? [d.linkId] : [])));
    return {
      ...answer,
      total: new Set(counted.map((d) => d.defect)).size,
      items: [],
      defects: links.filter((link) => linkIds.has(link.id)),
    };
  }

  const all = pick(facts, changes, figure);
  const cardOf = db.prepare(
    `SELECT c.id, c.title, c.short_id, b.card_prefix FROM kanban_cards c
       JOIN kanban_boards b ON b.id = c.board_id WHERE c.id = ?`,
  );
  const sessionOfRun = db.prepare('SELECT session_id FROM finalize_runs WHERE id = ?').pluck();
  const sessionOf = db.prepare('SELECT id, agent_id FROM sessions WHERE id = ?');
  return {
    ...answer,
    total: all.length,
    items: all.slice(0, limit).flatMap(({ change, runId, touches, usd }) => {
      const card = cardOf.get(change.cardId) as PipelineItem['card'] | undefined;
      // Deleted while the facts were read.
      if (!card) return [];
      const sessionId = (runId && (sessionOfRun.get(runId) as string | null)) ?? change.sessionId;
      const session = sessionOf.get(sessionId) as PipelineItem['session'] | undefined;
      return [
        {
          card,
          agent_id: change.agentId,
          merged_at: new Date(change.mergedAt).toISOString(),
          pr_url: change.prUrl,
          pr_number: change.prNumber,
          run_id: runId,
          session: session ?? null,
          touches,
          cost_usd: usd,
        },
      ];
    }),
    defects: [],
  };
}
