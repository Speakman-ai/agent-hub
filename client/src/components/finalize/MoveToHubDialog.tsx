import { useCallback, useRef, useState } from 'react';
import { workbenchOverlay } from '../codeview/workbenchOverlay';

/**
 * The questions Finalize on Hub asks before moving a Local session: commit
 * everything, or name a branch. An in-app dialog, since the desktop app has
 * no `window.prompt`.
 */
export interface MoveToHubAsk {
  confirm: (message: string) => Promise<boolean>;
  prompt: (message: string, value: string) => Promise<string | null>;
}

type Pending =
  | { kind: 'confirm'; message: string; resolve: (ok: boolean) => void }
  | { kind: 'prompt'; message: string; value: string; resolve: (v: string | null) => void };

export function useMoveToHubAsk(): { ask: MoveToHubAsk; dialog: JSX.Element | null } {
  const [pending, setPending] = useState<Pending | null>(null);
  const [value, setValue] = useState('');
  const ref = useRef<Pending | null>(null);
  const open = (p: Pending) => {
    ref.current = p;
    setValue(p.kind === 'prompt' ? p.value : '');
    setPending(p);
  };
  const close = useCallback((answer: boolean | string | null) => {
    const p = ref.current;
    ref.current = null;
    setPending(null);
    if (!p) return;
    if (p.kind === 'confirm') p.resolve(answer === true);
    else p.resolve(typeof answer === 'string' && answer.trim() ? answer.trim() : null);
  }, []);
  const ask = useRef<MoveToHubAsk>({
    confirm: (message) => new Promise((resolve) => open({ kind: 'confirm', message, resolve })),
    prompt: (message, initial) =>
      new Promise((resolve) => open({ kind: 'prompt', message, value: initial, resolve })),
  }).current;

  const dialog = pending ? (
    <div
      {...workbenchOverlay}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50"
      onKeyDown={(e) => {
        if (e.key === 'Escape') close(pending.kind === 'confirm' ? false : null);
      }}
    >
      <form
        role="dialog"
        aria-modal="true"
        aria-label="Finalize on Hub"
        data-testid="move-to-hub-dialog"
        className="w-[28rem] max-w-[90vw] rounded-lg border border-gray-700 bg-gray-900 p-4 text-sm text-gray-200 shadow-xl"
        onSubmit={(e) => {
          e.preventDefault();
          close(pending.kind === 'confirm' ? true : value);
        }}
      >
        <p className="whitespace-pre-wrap break-words">{pending.message}</p>
        {pending.kind === 'prompt' ? (
          <input
            autoFocus
            aria-label="Branch name"
            data-testid="move-to-hub-branch"
            className="mt-3 w-full rounded border border-gray-700 bg-gray-950 px-2 py-1 font-mono text-xs"
            value={value}
            onChange={(e) => setValue(e.target.value)}
          />
        ) : null}
        <div className="mt-4 flex justify-end gap-2">
          <button
            type="button"
            data-testid="move-to-hub-cancel"
            className="rounded px-3 py-1 text-gray-300 hover:bg-gray-800"
            onClick={() => close(pending.kind === 'confirm' ? false : null)}
          >
            Cancel
          </button>
          <button
            type="submit"
            autoFocus={pending.kind === 'confirm'}
            data-testid="move-to-hub-ok"
            disabled={pending.kind === 'prompt' && !value.trim()}
            className="rounded bg-purple-700 px-3 py-1 text-white hover:bg-purple-600 disabled:opacity-50"
          >
            {pending.kind === 'confirm' ? 'Commit and move' : 'Use this branch'}
          </button>
        </div>
      </form>
    </div>
  ) : null;

  return { ask, dialog };
}
