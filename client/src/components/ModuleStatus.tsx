import { Loader2 } from 'lucide-react';
import {
  MODULE_LOADING_LABELS,
  MODULE_UNFINISHED_LABELS,
  type ModuleKind,
} from '@shared/utils/unfinishedModule';

/** Stands where an interactive card will be while the agent is still writing it. */
export function ModuleLoading({ module }: { module: ModuleKind }) {
  return (
    <div
      role="status"
      data-testid="module-loading"
      className="max-w-xl rounded-lg border border-gray-800 bg-gray-900/40 px-4 py-3"
    >
      <div className="flex items-center gap-2 text-xs text-gray-400">
        <Loader2 size={14} className="animate-spin text-gray-500" aria-hidden />
        <span>{MODULE_LOADING_LABELS[module]}</span>
      </div>
      <div className="mt-3 space-y-2 animate-pulse" aria-hidden>
        <div className="h-2.5 w-3/4 rounded bg-gray-800" />
        <div className="h-2.5 w-1/2 rounded bg-gray-800" />
      </div>
    </div>
  );
}

/** Replaces the raw half of a card whose reply stopped before it was finished. */
export function ModuleUnfinished({ module }: { module: ModuleKind }) {
  return (
    <p data-testid="module-unfinished" className="text-xs italic text-gray-500">
      {MODULE_UNFINISHED_LABELS[module]}
    </p>
  );
}
