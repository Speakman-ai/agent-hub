import { useCallback, useEffect, useRef, useState } from 'react';
import type { CardEscapedDefects, EscapedDefectLink } from '../utils/escapedDefects.js';

/** What choosing another cause needs to know of a card. */
export interface CauseCard {
  id: string;
  title: string;
  short_id?: number | null;
}

export interface EscapedDefectsApi {
  getCardEscapedDefects: (projectId: string, cardId: string) => Promise<CardEscapedDefects>;
  confirmEscapedDefect: (
    projectId: string,
    cardId: string,
    linkId: string,
  ) => Promise<EscapedDefectLink>;
  changeEscapedDefectCause: (
    projectId: string,
    cardId: string,
    linkId: string,
    causeCardId: string,
  ) => Promise<EscapedDefectLink>;
  removeEscapedDefect: (
    projectId: string,
    cardId: string,
    linkId: string,
  ) => Promise<EscapedDefectLink>;
  addProposedDefectCase: (
    projectId: string,
    cardId: string,
    linkId: string,
  ) => Promise<CardEscapedDefects>;
  dismissProposedDefectCase: (
    projectId: string,
    cardId: string,
    linkId: string,
  ) => Promise<CardEscapedDefects>;
  getBoardCards: (projectId: string) => Promise<unknown>;
}

const MAX_CHOICES = 20;

const messageOf = (err: unknown): string =>
  (err as Error | undefined)?.message?.replace(/^\d{3}: /, '') || 'That did not work. Try again.';

/** Cards to choose from, by title or "#12". */
export function causeChoices(
  cards: readonly CauseCard[],
  query: string,
  excluded: ReadonlySet<string>,
): CauseCard[] {
  const q = query.trim().toLowerCase();
  return cards
    .filter((card) => !excluded.has(card.id))
    .filter((card) => !q || card.title.toLowerCase().includes(q) || `#${card.short_id ?? ''}` === q)
    .slice(0, MAX_CHOICES);
}

/**
 * The escaped defects of one card and what a person can do about them.
 * `subscribe` calls back when they may have changed, and must keep its identity.
 */
export function useEscapedDefects(
  { projectId, cardId }: { projectId: string; cardId: string },
  {
    api,
    subscribe,
  }: {
    api: EscapedDefectsApi;
    subscribe: (projectId: string, changed: () => void) => () => void;
  },
) {
  const [links, setLinks] = useState<CardEscapedDefects | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  /** The link whose cause is being changed. */
  const [choosing, setChoosing] = useState<string | null>(null);
  const [cards, setCards] = useState<CauseCard[] | null>(null);
  const reads = useRef(0);

  const load = useCallback(async () => {
    const mine = ++reads.current;
    try {
      const next = await api.getCardEscapedDefects(projectId, cardId);
      if (mine === reads.current) setLinks(next);
    } catch {
      // A Hub without escaped defects answers 404: the card then has no such section.
    }
  }, [api, projectId, cardId]);

  useEffect(() => {
    void load();
    return subscribe(projectId, () => void load());
  }, [load, subscribe, projectId]);

  const change = async (send: () => Promise<unknown>): Promise<void> => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await send();
      setChoosing(null);
      await load();
    } catch (err: unknown) {
      setError(messageOf(err));
    } finally {
      setBusy(false);
    }
  };

  const loadCards = async (): Promise<CauseCard[]> => {
    const all = ((await api.getBoardCards(projectId)) as CauseCard[] | null) ?? [];
    setCards(all);
    return all;
  };

  return {
    links,
    error,
    busy,
    choosing,
    cards,
    confirm: (link: EscapedDefectLink) =>
      change(() => api.confirmEscapedDefect(projectId, cardId, link.id)),
    remove: (link: EscapedDefectLink) =>
      change(() => api.removeEscapedDefect(projectId, cardId, link.id)),
    addProposed: (linkId: string) =>
      change(() => api.addProposedDefectCase(projectId, cardId, linkId)),
    dismissProposed: (linkId: string) =>
      change(() => api.dismissProposedDefectCase(projectId, cardId, linkId)),
    startChoosing: (link: EscapedDefectLink) => {
      setError(null);
      setChoosing(link.id);
      loadCards().catch((err: unknown) => setError(messageOf(err)));
    },
    stopChoosing: () => setChoosing(null),
    chooseCause: (link: EscapedDefectLink, causeCardId: string) =>
      change(() => api.changeEscapedDefectCause(projectId, cardId, link.id, causeCardId)),
    /** The whole card, which the board page may not have loaded. */
    findCard: async (id: string): Promise<CauseCard | undefined> => {
      try {
        return (await loadCards()).find((card) => card.id === id);
      } catch (err: unknown) {
        setError(messageOf(err));
        return undefined;
      }
    },
  };
}
