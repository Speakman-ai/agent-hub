/**
 * A request to show one changed file, as the drawer's Changes list makes it.
 * The drawer reads the changes itself, so the file may be newer than the list
 * this screen holds. The request is only answered against a list that belongs
 * to its session and, when the file is missing, against a list loaded after it.
 */
export interface FocusRequest {
  sessionId: string;
  path: string;
  /** Load count when this request asked for a reload; null until it does. */
  reloadedFrom: number | null;
}

export interface ChangesListState {
  sessionId: string | null;
  /** The session the loaded list belongs to. */
  listSessionId: string | null;
  paths: string[];
  /** A load is in flight. */
  busy: boolean;
  /** Bumped by every completed load. */
  loadCount: number;
  error: unknown;
}

export type FocusStep =
  | { action: 'wait' }
  | { action: 'reload' }
  | { action: 'focus'; index: number }
  | { action: 'drop' };

export function focusStep(request: FocusRequest, list: ChangesListState): FocusStep {
  if (request.sessionId !== list.sessionId) return { action: 'drop' };
  if (list.busy || list.listSessionId !== list.sessionId) return { action: 'wait' };
  const index = list.paths.indexOf(request.path);
  if (index >= 0) return { action: 'focus', index };
  if (request.reloadedFrom === null) return { action: 'reload' };
  if (list.loadCount > request.reloadedFrom || list.error) return { action: 'drop' };
  return { action: 'wait' };
}
