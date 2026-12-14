import { useCallback, useRef, useState } from 'react';
import { workbenchOverlay } from '../codeview/workbenchOverlay';
import {
  FINALIZE_AUTOMATION_OPTIONS,
  parseFinalizeAutomation,
} from '../../utils/finalizeAutomation';

/**
 * The questions Finalize on Hub asks before moving a Local session: the
 * automation level the Hub finalizes at, then commit everything or name a
 * branch. An in-app dialog, since the desktop app has no `window.prompt`.
 */
export interface MoveToHubAsk {
  /** Resolves with the chosen level, or null on Cancel. */
  chooseLevel: (current: string) => Promise<string | null>;
  confirm: (message: string) => Promise<boolean>;
  prompt: (message: string, value: string) => Promise<string | null>;
}

export const MOVE_TO_HUB_LEVEL_MESSAGE =
  'Finalize moves this session to the Hub. How far should the Hub take it?';

type Pending =
  | { kind: 'level'; value: string; resolve: (v: string | null) => void }
  | { kind: 'confirm'; message: string; resolve: (ok: boolean) => void }
  | { kind: 'prompt'; message: string; value: string; resolve: (v: string | null) => void };

const SUBMIT_LABEL: Record<Pending['kind'], string> = {
  level: 'Move to Hub',
  confirm: 'Commit and move',
  prompt: 'Use this branch',
};

export function useMoveToHubAsk(): { ask: MoveToHubAsk; dialog: JSX.Element | null } {
  const [pending, setPending] = useState<Pending | null>(null);
  const [value, setValue] = useState('');
  const ref = useRef<Pending | null>(null);
  const open = (p: Pending) => {
    ref.current = p;
    setValue(p.kind === 'confirm' ? '' : p.value);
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
    chooseLevel: (current) =>
      new Promise((resolve) =>
        open({ kind: 'level', value: parseFinalizeAutomation(current), resolve }),
      ),
    confirm: (message) => new Promise((resolve) => open({ kind: 'confirm', message, resolve })),
    prompt: (message, initial) =>
      new Promise((resolve) => open({ kind: 'prompt', message, value: initial, resolve })),
  }).current;

  const cancelAnswer = pending?.kind === 'confirm' ? false : null;
  const dialog = pending ? (
    <div
      {...workbenchOverlay}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50"
      onKeyDown={(e) => {
        if (e.key === 'Escape') close(cancelAnswer);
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
        <p className="whitespace-pre-wrap break-words">
          {pending.kind === 'level' ? MOVE_TO_HUB_LEVEL_MESSAGE : pending.message}
        </p>
        {pending.kind === 'level' ? (
          <fieldset className="mt-3 flex flex-col gap-1" data-testid="move-to-hub-levels">
            <legend className="sr-only">Automation level</legend>
            {FINALIZE_AUTOMATION_OPTIONS.map((o) => (
              <label
                key={o.value}
                className={`flex cursor-pointer gap-2 rounded border px-2 py-1.5 ${
                  value === o.value
                    ? 'border-purple-600 bg-purple-950/40'
                    : 'border-gray-800 hover:bg-gray-800/60'
                }`}
              >
                <input
                  type="radio"
                  name="move-to-hub-level"
                  value={o.value}
                  checked={value === o.value}
                  onChange={() => setValue(o.value)}
                  data-testid={`move-to-hub-level-${o.value}`}
                  className="mt-0.5"
                />
                <span>
                  <span className="block font-medium text-gray-100">{o.label}</span>
                  <span className="block text-xs text-gray-400">{o.description}</span>
                </span>
              </label>
            ))}
          </fieldset>
        ) : null}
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
            onClick={() => close(cancelAnswer)}
          >
            Cancel
          </button>
          <button
            type="submit"
            autoFocus={pending.kind !== 'prompt'}
            data-testid="move-to-hub-ok"
            disabled={pending.kind !== 'confirm' && !value.trim()}
            className="rounded bg-purple-700 px-3 py-1 text-white hover:bg-purple-600 disabled:opacity-50"
          >
            {SUBMIT_LABEL[pending.kind]}
          </button>
        </div>
      </form>
    </div>
  ) : null;

  return { ask, dialog };
}
