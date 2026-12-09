import { useEffect, useRef, useState } from 'react';
import type { RuleMentionOption } from '../utils/ruleMentions';

/** A cached rules loader, from `createRuleMentionLoader` bound to the client's API. */
export type RuleMentionLoad = (
  projectId: string,
  sessionId: string | null,
) => Promise<RuleMentionOption[]>;

const NONE: RuleMentionOption[] = [];

/**
 * Rules the session composer can attach with `@`: committed ones (from the
 * session worktree when there is one) and the caller's personal ones.
 * Loaded when the session opens and again each time `openQuery` changes to
 * a new open `@` query (any id for it, such as its offset; null while none
 * is open), so rules added since, or a list that failed to load, show up.
 * The loader's short cache keeps that from refetching on every keystroke.
 */
export function useComposerRules(
  load: RuleMentionLoad,
  projectId: string | null | undefined,
  sessionId: string | null | undefined,
  openQuery: string | null = null,
): RuleMentionOption[] {
  const [state, setState] = useState<{ key: string; options: RuleMentionOption[] } | null>(null);
  const loadedKey = useRef<string | null>(null);
  const loadRef = useRef(load);
  loadRef.current = load;
  const key = projectId ? `${projectId}\n${sessionId ?? ''}` : null;
  useEffect(() => {
    if (!projectId || !key) return undefined;
    if (openQuery === null && loadedKey.current === key) return undefined;
    loadedKey.current = key;
    let live = true;
    void loadRef.current(projectId, sessionId ?? null).then((options) => {
      if (!live) return;
      setState((prev) =>
        prev && prev.key === key && JSON.stringify(prev.options) === JSON.stringify(options)
          ? prev
          : { key, options },
      );
    });
    return () => {
      live = false;
    };
  }, [key, projectId, sessionId, openQuery]);
  return state && state.key === key ? state.options : NONE;
}
