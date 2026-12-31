import { Pause } from 'lucide-react';
import type { AutonomyStatus } from '@shared/utils/projectAutonomySettings';
import { AUTONOMY_COPY, autonomyStatus } from '@shared/utils/projectAutonomySettings';
import {
  AUTONOMY_REFRESH_MS,
  autonomySourceFrom,
  useProjectAutonomy,
} from '@shared/hooks/useProjectAutonomy';
import { useVisibleIntervalRefresh } from '../hooks/useVisibleIntervalRefresh';
import { api } from '../utils/api';

const autonomySource = autonomySourceFrom(api);

/** The top bar's view of a self-running project. `status` is null for any other. */
export function useAutonomyStatus(
  project: { id: string; autonomy?: unknown } | null,
  revision: unknown,
  onChanged?: () => void,
) {
  const loaded = useProjectAutonomy(autonomySource, project, revision, onChanged);
  useVisibleIntervalRefresh(loaded.reload, AUTONOMY_REFRESH_MS, { enabled: !!project?.autonomy });
  return { ...loaded, status: autonomyStatus(loaded.state) };
}

type Loaded = ReturnType<typeof useAutonomyStatus> & { testIdPrefix?: string };

export function AutonomyPauseButton({
  status,
  state,
  busy,
  pause,
  showLabel = false,
  testIdPrefix = 'topbar-autonomy',
}: Loaded & { showLabel?: boolean }) {
  if (!status || status.kind === 'paused') return null;
  return (
    <button
      type="button"
      onClick={() => void pause()}
      disabled={busy || !state?.canChange}
      title={state?.canChange ? 'Pause automatic work in this project' : AUTONOMY_COPY.readOnly}
      aria-label="Pause automatic work"
      data-testid={`${testIdPrefix}-pause`}
      className="electron-no-drag inline-flex shrink-0 items-center gap-1 rounded p-1 text-xs text-gh-muted hover:bg-gh-overlay hover:text-gh-fg disabled:cursor-not-allowed disabled:opacity-50"
    >
      <Pause size={15} />
      <span className={showLabel ? undefined : 'hidden xl:inline'}>Pause</span>
    </button>
  );
}

const STRIP_BUTTON =
  'shrink-0 rounded border border-amber-500/50 px-2 py-0.5 text-amber-100 hover:bg-amber-500/20 disabled:cursor-not-allowed disabled:opacity-50';

/** Under the bar while automatic work is paused or stopped, or when a press failed. */
export function AutonomyStatusStrip({
  status,
  state,
  busy,
  problem,
  resume,
  takeOver,
  onOpenSettings,
  testIdPrefix = 'topbar-autonomy',
}: Loaded & { onOpenSettings?: () => void }) {
  const held: Exclude<AutonomyStatus, { kind: 'running' }> | null =
    status && status.kind !== 'running' ? status : null;
  if (!held && !(status && problem)) return null;
  return (
    <div
      role="status"
      data-testid={`${testIdPrefix}-status`}
      className="flex shrink-0 items-center gap-3 border-b border-amber-500/40 bg-amber-950/60 px-3 py-1 text-xs text-amber-200"
    >
      <span className="min-w-0 flex-1 break-words">
        {held?.text}
        {problem && <span className="block text-red-300">Not changed: {problem}</span>}
      </span>
      {held?.kind === 'paused' && (
        <button
          type="button"
          onClick={() => void resume()}
          disabled={busy || !state?.canChange}
          title={state?.canChange ? undefined : AUTONOMY_COPY.readOnly}
          data-testid={`${testIdPrefix}-resume`}
          className={STRIP_BUTTON}
        >
          Resume
        </button>
      )}
      {held && state?.ownerProblem && state.canTakeOver && (
        <button
          type="button"
          onClick={() => void takeOver()}
          disabled={busy}
          data-testid={`${testIdPrefix}-take-over`}
          className={STRIP_BUTTON}
        >
          {AUTONOMY_COPY.takeOver}
        </button>
      )}
      {held?.kind === 'stopped' && held.atCap && onOpenSettings && (
        <button
          type="button"
          onClick={onOpenSettings}
          data-testid={`${testIdPrefix}-caps`}
          className={STRIP_BUTTON}
        >
          {state?.canChange ? 'Change cap' : 'View caps'}
        </button>
      )}
    </div>
  );
}
