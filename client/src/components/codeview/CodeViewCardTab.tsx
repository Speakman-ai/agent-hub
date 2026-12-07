import { useEffect, useState } from 'react';
import { ExternalLink, Kanban } from 'lucide-react';
import { api } from '../../utils/api';
import { MarkdownContent } from '../MarkdownRenderer';
import { isOpenablePrUrl } from '../../utils/prLink';
import { LocalBranchRefLabel } from '../finalize/LocalBranchRef';

interface CardRow {
  id: string;
  title?: string | null;
  description?: string | null;
  priority?: string | null;
  pr_url?: string | null;
  labels?: string | null;
  short_id?: number | null;
}

type Loaded =
  | { state: 'loading' }
  | { state: 'none' }
  | { state: 'error'; message: string }
  | { state: 'card'; card: CardRow; columnName: string | null };

/**
 * The Card tab of the Code view's chat column: the session's card (or the
 * card the editor or a link asked for), readable in the narrow column, with
 * a way to open it on the board.
 */
export default function CodeViewCardTab({
  projectId,
  sessionId,
  cardId,
  refreshKey,
  onOpenOnBoard,
}: {
  projectId: string;
  sessionId: string;
  /** A card other than the session's; null shows the session's own. */
  cardId: string | null;
  refreshKey?: unknown;
  onOpenOnBoard: (cardId: string | null) => void;
}) {
  const [loaded, setLoaded] = useState<Loaded>({ state: 'loading' });

  useEffect(() => {
    let live = true;
    setLoaded((prev) => (prev.state === 'card' ? prev : { state: 'loading' }));
    (async () => {
      let id = cardId;
      let columnName: string | null = null;
      if (!id) {
        const summary = (await api.getSessionSummary(sessionId)) as {
          linkedCard?: { id?: string; columnName?: string | null } | null;
        } | null;
        id = summary?.linkedCard?.id ?? null;
        columnName = summary?.linkedCard?.columnName ?? null;
      }
      if (!id) return { state: 'none' } as Loaded;
      const cards = (await api.getBoardCards(projectId)) as CardRow[] | null;
      const card = Array.isArray(cards) ? cards.find((c) => c.id === id) : undefined;
      return card ? ({ state: 'card', card, columnName } as Loaded) : ({ state: 'none' } as Loaded);
    })()
      .then((next) => {
        if (live) setLoaded(next);
      })
      .catch((err: unknown) => {
        if (live) {
          setLoaded({
            state: 'error',
            message: err instanceof Error ? err.message : 'The card could not be loaded.',
          });
        }
      });
    return () => {
      live = false;
    };
  }, [projectId, sessionId, cardId, refreshKey]);

  if (loaded.state !== 'card') {
    return (
      <div
        className="code-pane-state flex-1"
        data-testid="code-view-card-empty"
        data-state={loaded.state}
        role={loaded.state === 'error' ? 'alert' : 'status'}
      >
        <p>
          {loaded.state === 'loading'
            ? 'Loading the card…'
            : loaded.state === 'error'
              ? loaded.message
              : 'This session is not linked to a card.'}
        </p>
        {loaded.state === 'none' && (
          <button
            type="button"
            onClick={() => onOpenOnBoard(null)}
            className="rounded-md border border-gh-border px-2.5 py-1 text-xs text-gh-fg hover:bg-gh-overlay"
          >
            Open the board
          </button>
        )}
      </div>
    );
  }

  const { card, columnName } = loaded;
  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto" data-testid="code-view-card">
      <div className="space-y-2 border-b border-gh-borderMuted px-4 py-3">
        <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-gh-muted">
          {card.short_id ? <span className="font-mono">#{card.short_id}</span> : null}
          {columnName ? (
            <span className="rounded border border-gh-border px-1.5 py-0.5">{columnName}</span>
          ) : null}
          {card.priority ? (
            <span className="rounded border border-gh-border px-1.5 py-0.5 capitalize">
              {card.priority}
            </span>
          ) : null}
        </div>
        <h2 className="text-sm font-medium text-gh-fg" data-testid="code-view-card-title">
          {card.title || 'Untitled card'}
        </h2>
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            onClick={() => onOpenOnBoard(card.id)}
            className="inline-flex items-center gap-1 rounded-md border border-gh-border px-2 py-0.5 text-xs text-gh-fg hover:bg-gh-overlay"
            data-testid="code-view-card-open-board"
          >
            <Kanban size={12} aria-hidden />
            Open on the board
          </button>
          {isOpenablePrUrl(card.pr_url) ? (
            <a
              href={card.pr_url}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1 rounded-md border border-gh-border px-2 py-0.5 text-xs text-gh-fg hover:bg-gh-overlay"
            >
              <ExternalLink size={12} aria-hidden />
              Pull request
            </a>
          ) : (
            <LocalBranchRefLabel url={card.pr_url} testId="code-view-card-local-branch" />
          )}
        </div>
      </div>
      <div className="min-w-0 px-4 py-3 text-sm text-gh-fg">
        {card.description?.trim() ? (
          <MarkdownContent content={card.description} />
        ) : (
          <p className="text-gh-muted">No description.</p>
        )}
      </div>
    </div>
  );
}
