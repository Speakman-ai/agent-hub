import { useEffect, useRef, useState } from 'react';
import { GitBranch, GitMerge } from 'lucide-react';
import { parseLocalShipUrl } from '@shared/utils/localShipRef';
import { api } from '../../utils/api';

/**
 * A `local-branch:<base>...<head>` reference rendered as `base <- head`
 * text. It names branches in the project folder and has no page to open.
 */
export function LocalBranchRefLabel({
  url,
  className = '',
  testId = 'local-branch-ref',
}: {
  url: string | null | undefined;
  className?: string;
  testId?: string;
}) {
  const ref = parseLocalShipUrl(url);
  if (!ref) return null;
  return (
    <span
      data-testid={testId}
      title={`Branch ${ref.headBranch} in the project folder, to merge into ${ref.baseBranch}`}
      className={`inline-flex min-w-0 items-center gap-1 font-mono text-[11px] text-slate-300 ${className}`}
    >
      <GitBranch size={12} className="shrink-0 text-slate-500" />
      <span className="truncate">
        {ref.baseBranch} &lt;- {ref.headBranch}
      </span>
    </span>
  );
}

/**
 * Merge button for a card or Finalize run shipped to a local branch. The
 * server merges head into base in the project folder and moves the card to
 * Done; a refusal (base checked out, branch gone) is shown as returned.
 */
export function LocalBranchMergeButton(props: {
  projectId: string | null | undefined;
  url: string | null | undefined;
  target: { cardId: string } | { runId: string } | null;
  onMerged?: () => void;
}) {
  const { projectId, url, target } = props;
  if (!parseLocalShipUrl(url) || !projectId || !target) return null;
  // State belongs to one target: a different card, run or reference gets a
  // fresh button instead of the last one's "Merged" or error.
  const identity = `${projectId}\n${url}\n${'cardId' in target ? `card:${target.cardId}` : `run:${target.runId}`}`;
  return (
    <MergeButtonForTarget
      key={identity}
      projectId={projectId}
      target={target}
      onMerged={props.onMerged}
    />
  );
}

function MergeButtonForTarget({
  projectId,
  target,
  onMerged,
}: {
  projectId: string;
  target: { cardId: string } | { runId: string };
  onMerged?: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [merged, setMerged] = useState(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const merge = async () => {
    setBusy(true);
    setError(null);
    try {
      await api.mergeLocalBranch(projectId, target);
      if (!mounted.current) return;
      setMerged(true);
      onMerged?.();
    } catch (err) {
      if (!mounted.current) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  return (
    <span className="inline-flex flex-col items-start gap-1">
      <button
        type="button"
        data-testid="local-branch-merge"
        disabled={busy || merged}
        onClick={merge}
        className="inline-flex items-center gap-1 rounded bg-emerald-700/70 px-2 py-0.5 text-xs font-medium text-emerald-50 hover:bg-emerald-600 disabled:opacity-50"
      >
        <GitMerge size={12} />
        {merged ? 'Merged' : busy ? 'Merging...' : 'Merge'}
      </button>
      {error ? (
        <span data-testid="local-branch-merge-error" className="text-[11px] text-red-300">
          {error}
        </span>
      ) : null}
    </span>
  );
}
