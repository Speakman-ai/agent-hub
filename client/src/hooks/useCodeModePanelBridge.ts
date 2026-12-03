import { useCallback, useEffect, useRef } from 'react';
import {
  formatSelectionForComposer,
  type CodeModePanelApi,
  type EditorSelectionForComposer,
  type FileRef,
} from '../utils/fileRef';

const INSERT_RETRY_MS = 50;
const INSERT_ATTEMPTS = 60;

/**
 * Calls `attempt` until it returns true: the composer may not be mounted yet
 * right after switching the panel to Chat. Calls `onGiveUp` when it never is.
 */
export function retryUntilReady(
  attempt: () => boolean,
  opts: { attempts?: number; delayMs?: number; onGiveUp?: () => void } = {},
): () => void {
  const attempts = opts.attempts ?? INSERT_ATTEMPTS;
  const delayMs = opts.delayMs ?? INSERT_RETRY_MS;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let cancelled = false;
  const run = (left: number) => {
    if (cancelled) return;
    if (attempt()) return;
    if (left <= 1) {
      opts.onGiveUp?.();
      return;
    }
    timer = setTimeout(() => run(left - 1), delayMs);
  };
  run(attempts);
  return () => {
    cancelled = true;
    if (timer) clearTimeout(timer);
  };
}

function isSelection(value: unknown): value is EditorSelectionForComposer {
  const v = value as Partial<EditorSelectionForComposer> | null;
  return (
    !!v &&
    typeof v.path === 'string' &&
    typeof v.text === 'string' &&
    typeof v.startLine === 'number' &&
    typeof v.endLine === 'number'
  );
}

/**
 * The Code mode panel's side of the editor bridge. File references clicked in
 * the panel open in the editor; selections sent from the editor land in the
 * composer on the Chat tab. With no `api` (a plain browser, the main window)
 * it does nothing and `openFile` is null.
 */
export function useCodeModePanelBridge(params: {
  api: CodeModePanelApi | null;
  showChat: () => void;
  /** Insert text into the composer; false when it is not mounted yet. */
  insertIntoComposer: (text: string) => boolean;
  notify: (message: string) => void;
}): { openFile: ((ref: FileRef) => void) | null } {
  const { api } = params;
  const latest = useRef(params);
  latest.current = params;

  useEffect(() => {
    if (!api) return undefined;
    const pending = new Set<() => void>();
    const off = api.onInsertIntoComposer((selection) => {
      if (!isSelection(selection)) return;
      latest.current.showChat();
      const text = formatSelectionForComposer({
        ...selection,
        languageId: typeof selection.languageId === 'string' ? selection.languageId : '',
      });
      const cancel = retryUntilReady(() => latest.current.insertIntoComposer(text), {
        onGiveUp: () =>
          latest.current.notify('The selection could not be added: the chat composer is not open.'),
      });
      pending.add(cancel);
    });
    return () => {
      off();
      for (const cancel of pending) cancel();
    };
  }, [api]);

  const openFile = useCallback(
    (ref: FileRef) => {
      if (!api) return;
      api
        .openFile(ref)
        .then((result) => {
          if (!result.ok) latest.current.notify(result.error);
        })
        .catch((err: unknown) => {
          latest.current.notify(err instanceof Error ? err.message : String(err));
        });
    },
    [api],
  );

  return { openFile: api ? openFile : null };
}
