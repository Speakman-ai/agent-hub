import {
  SETUP_STATUS_REFRESH_MS,
  setupStatusSourceFrom,
  useProjectSetupStatus,
  type StartedSetupSession,
} from '@shared/hooks/useProjectSetupStatus';
import {
  SETUP_ITEM_STATE_LABELS,
  SETUP_STATUS_COPY,
  setupCheckedText,
  setupRunDetail,
  type SetupItemState,
} from '@shared/utils/setupStatus';
import { useVisibleIntervalRefresh } from '../hooks/useVisibleIntervalRefresh';
import { api } from '../utils/api';

const source = setupStatusSourceFrom(api);

const BUTTON =
  'rounded-lg px-3 py-1.5 text-xs text-white transition-colors disabled:cursor-not-allowed disabled:opacity-50';
const STATE_STYLE: Record<SetupItemState, string> = {
  ready: 'bg-emerald-900/60 text-emerald-300',
  missing: 'bg-amber-900/60 text-amber-300',
  failing: 'bg-red-900/60 text-red-300',
  unknown: 'bg-sky-900/60 text-sky-300',
  not_needed: 'bg-gray-700 text-gray-300',
};

/**
 * What a project created with the self-running option has set up and what is
 * missing. Renders nothing for any other project.
 */
export default function ProjectSetupStatus({
  project,
  revision,
  onSessionStarted,
}: {
  project: { id: string; autonomy?: unknown };
  /** The project list. A new one means something changed on the server. */
  revision?: unknown;
  onSessionStarted?: (session: StartedSetupSession) => void;
}) {
  const s = useProjectSetupStatus(source, project, revision, onSessionStarted);
  useVisibleIntervalRefresh(s.reload, SETUP_STATUS_REFRESH_MS, { enabled: !!project.autonomy });
  if (!project.autonomy) return null;
  if (!s.items) {
    return s.failed ? (
      <p className="text-xs text-red-400" role="alert">
        {SETUP_STATUS_COPY.loadFailed}{' '}
        <button type="button" className="underline" onClick={() => void s.reload()}>
          Try again
        </button>
      </p>
    ) : (
      <p className="text-xs text-gray-500">Loading…</p>
    );
  }
  const startable = s.items.some((item) => item.start);
  return (
    <div className="space-y-3" data-testid="project-setup-status">
      {startable && !s.canStart && (
        <p className="text-xs text-amber-400" data-testid="setup-read-only">
          {SETUP_STATUS_COPY.readOnly}
        </p>
      )}
      {s.canStart && s.items.some((item) => item.start?.unattended) && (
        <p className="text-xs text-gray-500">{SETUP_STATUS_COPY.startUnattendedHint}</p>
      )}
      {s.problem && (
        <p className="text-xs text-red-400" role="alert" data-testid="setup-problem">
          Not started: {s.problem}
        </p>
      )}
      <ul className="divide-y divide-gray-800">
        {s.items.map((item) => {
          const detail = setupRunDetail(item);
          return (
            <li
              key={item.id}
              className="flex flex-wrap items-start justify-between gap-3 py-3"
              data-testid={`setup-item-${item.id}`}
            >
              <div className="min-w-0 flex-1 basis-64 space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-sm text-gray-200">{item.label}</span>
                  <span
                    className={`rounded px-1.5 py-0.5 text-xs ${STATE_STYLE[item.state]}`}
                    data-testid={`setup-state-${item.id}`}
                  >
                    {SETUP_ITEM_STATE_LABELS[item.state]}
                  </span>
                </div>
                <p className="break-words text-xs text-gray-400">{item.reason}</p>
                {detail && (
                  <p className="whitespace-pre-wrap break-words text-xs text-gray-500">{detail}</p>
                )}
                <p className="text-xs text-gray-500">{setupCheckedText(item)}</p>
              </div>
              {item.start && (
                <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    className={`${BUTTON} bg-blue-600 hover:bg-blue-500`}
                    disabled={s.locked}
                    aria-label={`${SETUP_STATUS_COPY.start}: ${item.label}`}
                    title={s.canStart ? undefined : SETUP_STATUS_COPY.readOnly}
                    onClick={() => void s.start(item, false)}
                    data-testid={`setup-start-${item.id}`}
                  >
                    {SETUP_STATUS_COPY.start}
                  </button>
                  {item.start.unattended && (
                    <button
                      type="button"
                      className={`${BUTTON} bg-gray-700 hover:bg-gray-600`}
                      disabled={s.locked}
                      aria-label={`${SETUP_STATUS_COPY.startUnattended}: ${item.label}`}
                      title={s.canStart ? undefined : SETUP_STATUS_COPY.readOnly}
                      onClick={() => void s.start(item, true)}
                      data-testid={`setup-start-unattended-${item.id}`}
                    >
                      {SETUP_STATUS_COPY.startUnattended}
                    </button>
                  )}
                </div>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}
