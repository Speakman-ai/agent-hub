import { useSyncExternalStore } from 'react';
import { filterCardsByEpic } from './epics';

/**
 * The board's filters for one project, shared by the board screen and the
 * drawer's board panel so both read and change the same selection.
 */
export interface BoardFilters {
  epicId: string | null;
  query: string;
  labels: string[];
  userIds: string[];
}

/** What the board has loaded, so the drawer can offer it as filters. */
export interface BoardFilterOptions {
  labels: string[];
  users: { id: string; username: string }[];
}

export const EMPTY_BOARD_FILTERS: BoardFilters = {
  epicId: null,
  query: '',
  labels: [],
  userIds: [],
};
const EMPTY_OPTIONS: BoardFilterOptions = { labels: [], users: [] };

const filters = new Map<string, BoardFilters>();
const options = new Map<string, BoardFilterOptions>();
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((fn) => fn());
const subscribe = (fn: () => void) => {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
};

export function getBoardFilters(projectId: string | null | undefined): BoardFilters {
  return (projectId && filters.get(projectId)) || EMPTY_BOARD_FILTERS;
}

export function setBoardFilters(projectId: string, patch: Partial<BoardFilters>): void {
  filters.set(projectId, { ...getBoardFilters(projectId), ...patch });
  emit();
}

export function getBoardFilterOptions(projectId: string | null | undefined): BoardFilterOptions {
  return (projectId && options.get(projectId)) || EMPTY_OPTIONS;
}

export function setBoardFilterOptions(projectId: string, next: BoardFilterOptions): void {
  const prev = options.get(projectId);
  if (prev && JSON.stringify(prev) === JSON.stringify(next)) return;
  options.set(projectId, next);
  emit();
}

export function useBoardFilters(projectId: string | null | undefined): BoardFilters {
  return useSyncExternalStore(subscribe, () => getBoardFilters(projectId));
}

export function useBoardFilterOptions(projectId: string | null | undefined): BoardFilterOptions {
  return useSyncExternalStore(subscribe, () => getBoardFilterOptions(projectId));
}

export function resetBoardFilters(): void {
  filters.clear();
  options.clear();
  emit();
}

export function cardLabels(card: { labels?: string | string[] | null }): string[] {
  const raw = card.labels;
  const list = Array.isArray(raw) ? raw : String(raw || '').split(',');
  return list.map((label) => String(label).trim()).filter(Boolean);
}

export function distinctLabels(cards: { labels?: string | string[] | null }[]): string[] {
  const set = new Set<string>();
  for (const card of cards) for (const label of cardLabels(card)) set.add(label);
  return [...set].sort((a, b) => a.localeCompare(b));
}

export function boardFiltersActive(f: BoardFilters): boolean {
  return !!f.epicId || !!f.query.trim() || f.labels.length > 0 || f.userIds.length > 0;
}

/** Same matching as the web board: search text, epic, any selected label, any selected person. */
export function filterBoardCards(cards: any[], f: BoardFilters): any[] {
  const query = f.query.trim().toLowerCase();
  const labels = new Set(f.labels);
  const users = new Set(f.userIds);
  return filterCardsByEpic(cards, f.epicId).filter((card: any) => {
    if (
      query &&
      ![card.title, card.description, cardLabels(card).join(','), card.assignee].some((v) =>
        String(v || '')
          .toLowerCase()
          .includes(query),
      )
    )
      return false;
    if (labels.size > 0 && !cardLabels(card).some((label) => labels.has(label))) return false;
    if (users.size > 0 && !(card.assigned_user_id && users.has(card.assigned_user_id)))
      return false;
    return true;
  });
}
