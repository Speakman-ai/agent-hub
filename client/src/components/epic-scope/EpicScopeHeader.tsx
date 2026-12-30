import { Laptop, MessagesSquare, PauseCircle, WifiOff } from 'lucide-react';
import { epicManagerWaitLabel } from '@shared/utils/desktopRunSession';
import { epicRunTargetLabel, epicRunTargetWait } from '@shared/utils/epicRunTarget';
import { epicStartedByLabel } from '@shared/utils/epicStartedBy';
import { countDoneTickets, columnNameById, specProgress } from '../../utils/epicScopeStats';
import EpicWorkingBadge from './EpicWorkingBadge';

/** Epic banner with ticket + spec progress — top of the epic page. */
export default function EpicScopeHeader({
  epic,
  phases,
  tickets,
  columns,
  specItems = [],
  compact = false,
  onOpenManager,
  onPausePlanning,
  pausingPlanning = false,
}: any) {
  if (!epic) return null;

  const colMap = columnNameById(columns);
  const done = countDoneTickets(tickets, colMap);
  const total = tickets.length;
  const ticketProgress = total > 0 ? Math.round((done / total) * 100) : 0;
  const spec = specProgress(specItems);
  const managerWait = epicManagerWaitLabel(epic);
  const runsOn = epicRunTargetLabel(epic);
  const startedBy = epicStartedByLabel(epic);
  const dispatchWait = epicRunTargetWait(epic);

  return (
    <div
      className={`rounded-xl border border-white/[0.08] bg-gradient-to-br from-white/[0.03] to-transparent ${
        compact ? 'p-3' : 'p-5'
      }`}
      data-testid="epic-scope-header"
    >
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2 mb-1.5">
            <span
              className="text-[10px] font-bold uppercase tracking-wider px-1.5 py-0.5 rounded"
              style={{
                color: epic.color || '#818cf8',
                backgroundColor: `${epic.color || '#6366f1'}22`,
              }}
            >
              Epic
            </span>
            <h2
              className={`font-semibold text-gray-100 truncate ${compact ? 'text-sm' : 'text-lg'}`}
            >
              {epic.name}
            </h2>
            <EpicWorkingBadge epic={epic} cards={tickets} />
          </div>
          {onOpenManager ? (
            <button
              type="button"
              onClick={onOpenManager}
              data-testid="epic-open-manager"
              title="The Orchestrate chat that starts a worker session for each ready ticket"
              className="mb-1.5 inline-flex items-center gap-1 text-[11px] font-medium text-indigo-300 hover:text-indigo-200 bg-indigo-500/10 hover:bg-indigo-500/15 px-2 py-1 rounded-md transition-colors"
            >
              <MessagesSquare size={12} />
              Open manager
            </button>
          ) : null}
          {onPausePlanning && epic.manager_state === 'orchestrating' ? (
            <button
              type="button"
              onClick={onPausePlanning}
              disabled={pausingPlanning}
              data-testid="epic-pause-planning"
              title="Stop starting new tickets. The manager and workers already running keep going."
              className="mb-1.5 ml-1.5 inline-flex items-center gap-1 text-[11px] font-medium text-amber-300 hover:text-amber-200 bg-amber-500/10 hover:bg-amber-500/15 px-2 py-1 rounded-md transition-colors disabled:opacity-50"
            >
              <PauseCircle size={12} />
              {pausingPlanning ? 'Pausing…' : 'Pause (Planning)'}
            </button>
          ) : null}
          {startedBy ? (
            <p data-testid="epic-started-by" className="mb-1.5 text-[11px] text-gray-400">
              {startedBy}
            </p>
          ) : null}
          {managerWait ? (
            <p
              data-testid="epic-manager-waiting"
              className="mb-1.5 flex items-center gap-1.5 text-[11px] text-amber-300"
            >
              <WifiOff size={12} />
              {managerWait}
            </p>
          ) : null}
          {runsOn ? (
            <p
              data-testid="epic-runs-on"
              className="mb-1.5 flex items-center gap-1.5 text-[11px] text-gray-400"
            >
              <Laptop size={12} />
              {runsOn}
            </p>
          ) : null}
          {dispatchWait ? (
            <p
              data-testid="epic-dispatch-waiting"
              className="mb-1.5 flex items-center gap-1.5 text-[11px] text-amber-300"
            >
              <WifiOff size={12} />
              {dispatchWait}
            </p>
          ) : null}
          {epic.description ? (
            <p
              className={`text-gray-500 leading-snug max-w-3xl ${compact ? 'text-xs line-clamp-2' : 'text-sm'}`}
            >
              {epic.description}
            </p>
          ) : null}
        </div>
        <div className="flex flex-wrap gap-4 shrink-0 text-right">
          <div>
            <p className="text-[10px] uppercase tracking-wider text-gray-600 mb-0.5">Spec</p>
            <p className="text-sm text-gray-200 font-medium">
              {spec.chosen}/{spec.total || '—'}
              <span className="text-gray-500 font-normal text-xs ml-1">locked</span>
            </p>
          </div>
          <div>
            <p className="text-[10px] uppercase tracking-wider text-gray-600 mb-0.5">Tickets</p>
            <p className="text-sm text-gray-200 font-medium">
              {done}/{total}
            </p>
          </div>
          <div>
            <p className="text-[10px] uppercase tracking-wider text-gray-600 mb-0.5">Phases</p>
            <p className="text-sm text-gray-200 font-medium">{phases.length}</p>
          </div>
        </div>
      </div>

      <div className={`grid gap-3 ${compact ? 'mt-3' : 'mt-4 sm:grid-cols-2'}`}>
        <div>
          <div className="flex items-center justify-between text-[10px] text-gray-500 mb-1">
            <span>Spec decisions</span>
            <span>{spec.pct}%</span>
          </div>
          <div className="h-1.5 rounded-full bg-white/[0.06] overflow-hidden">
            <div
              className="h-full rounded-full bg-gradient-to-r from-violet-600 to-violet-400 transition-all"
              style={{ width: `${spec.pct}%` }}
            />
          </div>
        </div>
        {!compact && (
          <div>
            <div className="flex items-center justify-between text-[10px] text-gray-500 mb-1">
              <span>Implementation tickets</span>
              <span>{ticketProgress}%</span>
            </div>
            <div className="h-1.5 rounded-full bg-white/[0.06] overflow-hidden">
              <div
                className="h-full rounded-full bg-gradient-to-r from-emerald-600 to-emerald-400 transition-all"
                style={{ width: `${ticketProgress}%` }}
              />
            </div>
          </div>
        )}
      </div>

      {!compact && spec.total > 0 && !spec.readyForImplementation && (
        <p className="text-[11px] text-amber-400/80 mt-3">
          Lock all open spec decisions (write them yourself or use Decide for me) before autonomous
          implementation runs.
        </p>
      )}
    </div>
  );
}
