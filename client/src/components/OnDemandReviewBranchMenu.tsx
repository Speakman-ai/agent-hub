import { workbenchOverlay } from './codeview/workbenchOverlay';
import { useEffect, useRef, useState } from 'react';
import { GitBranch, Loader2 } from 'lucide-react';
import {
  reviewBranchNameProblem,
  reviewBranchWhere,
  type OnDemandReviewBranches,
  type ReviewBranchOption,
} from '@shared/utils/onDemandReview';
import { api } from '../utils/api';

const SEARCH_DELAY_MS = 200;

function where(b: ReviewBranchOption): string {
  return reviewBranchWhere(b);
}

/**
 * The branch menu beside Review: the repository's branches as the machine
 * with the code lists them, searchable, the default marked and the
 * remembered and recent choices first. Picking one starts a review against
 * it; Use project default starts one against the default and forgets the
 * remembered branch. A typed name that is not listed can still be reviewed
 * against; the Hub refuses it when it does not exist.
 */
export default function OnDemandReviewBranchMenu({
  sessionId,
  baseChoice,
  onPick,
  onClose,
}: {
  sessionId: string;
  baseChoice: string | null;
  /** A branch name, or null for the project default. */
  onPick: (baseBranch: string | null) => void;
  onClose: () => void;
}) {
  const [query, setQuery] = useState('');
  const [data, setData] = useState<OnDemandReviewBranches | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [typedProblem, setTypedProblem] = useState<string | null>(null);
  const box = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const ctrl = new AbortController();
    setLoading(true);
    const load = () => {
      api
        .listOnDemandReviewBranches(sessionId, { query: query.trim(), signal: ctrl.signal })
        .then(
          (res) => {
            setData(res);
            setError(null);
          },
          (err: unknown) => {
            if (ctrl.signal.aborted) return;
            setError(err instanceof Error ? err.message : String(err));
          },
        )
        .finally(() => {
          if (!ctrl.signal.aborted) setLoading(false);
        });
    };
    // Typing waits a moment before asking; opening the menu asks at once.
    const timer = query ? setTimeout(load, SEARCH_DELAY_MS) : null;
    if (!query) load();
    return () => {
      if (timer) clearTimeout(timer);
      ctrl.abort();
    };
  }, [sessionId, query]);

  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      if (box.current && !box.current.contains(e.target as Node)) onClose();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [onClose]);

  const branches = data?.branches ?? [];
  const typed = query.trim();
  const listed = branches.some((b) => b.name === typed);

  const pickTyped = () => {
    if (!typed) return;
    const problem = reviewBranchNameProblem(typed);
    if (problem) {
      setTypedProblem(problem);
      return;
    }
    onPick(typed);
  };

  return (
    <div
      ref={box}
      className="absolute right-0 top-full z-50 mt-1 w-72 rounded-md border border-gray-700 bg-gray-900 p-2 text-[11px] text-gray-300 shadow-lg"
      data-testid="on-demand-review-branch-menu"
      {...workbenchOverlay}
    >
      <input
        autoFocus
        value={query}
        onChange={(e) => {
          setQuery(e.target.value);
          setTypedProblem(null);
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            pickTyped();
          }
        }}
        placeholder="Search or type a branch"
        className="w-full rounded border border-gray-700 bg-gray-950 px-2 py-1 text-[11px] text-gray-200 outline-none focus:border-gray-500"
        data-testid="on-demand-review-branch-search"
        aria-label="Branch to review against"
      />
      {typedProblem && (
        <p className="mt-1 text-red-300" data-testid="on-demand-review-branch-problem">
          {typedProblem}
        </p>
      )}
      {baseChoice && (
        <button
          type="button"
          onClick={() => onPick(null)}
          className="mt-1 flex w-full items-center gap-1 rounded px-2 py-1 text-left text-sky-300 hover:bg-gray-800"
          data-testid="on-demand-review-use-default"
        >
          Use project default{data?.defaultBranch ? ` (${data.defaultBranch})` : ''}
        </button>
      )}
      {data && !data.supported && data.message && (
        <p className="mt-1 text-gray-500" data-testid="on-demand-review-branch-unsupported">
          {data.message}
        </p>
      )}
      {error && <p className="mt-1 text-red-300">{error}</p>}
      <ul className="mt-1 max-h-64 overflow-y-auto" role="listbox">
        {branches.map((b) => (
          <li key={b.name}>
            <button
              type="button"
              role="option"
              aria-selected={b.remembered}
              onClick={() => onPick(b.isDefault ? null : b.name)}
              className="flex w-full items-center gap-1.5 rounded px-2 py-1 text-left hover:bg-gray-800"
              data-testid="on-demand-review-branch"
              title={`Review against ${b.name}${where(b) ? ` (${where(b)})` : ''}`}
            >
              <GitBranch size={11} className="flex-shrink-0 text-gray-500" />
              <span className="min-w-0 flex-1 truncate text-gray-200">{b.name}</span>
              {b.isDefault && <span className="text-[10px] text-emerald-300">default</span>}
              {b.remembered && <span className="text-[10px] text-sky-300">last used</span>}
              {!b.remembered && b.recent && (
                <span className="text-[10px] text-gray-400">recent</span>
              )}
              <span className="text-[10px] text-gray-500">{where(b)}</span>
            </button>
          </li>
        ))}
      </ul>
      {loading && (
        <p className="mt-1 flex items-center gap-1 text-gray-500">
          <Loader2 size={11} className="animate-spin" /> Loading branches
        </p>
      )}
      {!loading && typed && !listed && (
        <button
          type="button"
          onClick={pickTyped}
          className="mt-1 w-full rounded px-2 py-1 text-left text-gray-300 hover:bg-gray-800"
          data-testid="on-demand-review-branch-typed"
        >
          Review against {typed}
        </button>
      )}
      {!loading && !typed && data?.supported && branches.length === 0 && (
        <p className="mt-1 text-gray-500">No branches found.</p>
      )}
    </div>
  );
}
