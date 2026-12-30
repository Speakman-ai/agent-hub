import { useState } from 'react';
import { Loader2, PauseCircle, Settings, Siren } from 'lucide-react';
import { useSignalList } from '@shared/hooks/useSignalList';
import { signalCardLabel } from '@shared/utils/logIssueSignal';
import {
  SIGNAL_LIST_COPY as COPY,
  signalListEmptyText,
  signalRowTitle,
  signalsAreOff,
} from '@shared/utils/signalListText';
import {
  SIGNAL_HELD_LABELS,
  SIGNAL_SOURCES,
  SIGNAL_SOURCE_LABELS,
  signalSourceOf,
  type SignalListItem,
  type SignalSettings,
  type SignalSource,
} from '@shared/utils/signals';
import { api } from '../utils/api';
import { subscribeToSignals } from '../utils/signalEvents';
import { formatDateTime, relativeTime } from '../utils/time';
import SignalSourceBadge from './SignalSourceBadge';

const FIELD = 'rounded-lg border border-gray-700 bg-gray-900 px-2 py-1 text-xs text-gray-200';

/** What the Hub noticed in production, and what it did with it. Give it a `key` per project. */
export default function SignalsPanel({
  projectId,
  project,
  onOpenSettings,
  onOpenCard,
  onOpenSession,
}: {
  projectId: string;
  project?: { signals?: SignalSettings | null } | null;
  onOpenSettings: () => void;
  onOpenCard: (cardId: string) => void;
  onOpenSession: (agentId: string, sessionId: string) => void;
}) {
  const [source, setSource] = useState<SignalSource | null>(null);
  const [held, setHeld] = useState<boolean | null>(null);
  const [openError, setOpenError] = useState<string | null>(null);
  const { list, error, loadingMore, loadMore, reload } = useSignalList(projectId, {
    ...{ source, held, api, subscribe: subscribeToSignals },
  });
  const filtered = source !== null || held !== null;

  const openSession = async (sessionId: string) => {
    setOpenError(null);
    try {
      const session = await api.getSession(sessionId);
      onOpenSession(session.agent_id as string, sessionId);
    } catch {
      setOpenError(COPY.sessionUnavailable);
    }
  };

  return (
    <div data-testid="signals-panel">
      <header className="mb-3 flex flex-wrap items-center gap-2">
        <Siren size={18} className="text-gray-400" />
        <div className="min-w-0 flex-1">
          <h2 className="text-lg font-semibold text-gray-100">{COPY.title}</h2>
          <p className="text-xs text-gray-500">{COPY.intro}</p>
        </div>
        <button
          type="button"
          onClick={onOpenSettings}
          className="inline-flex items-center gap-1.5 rounded-lg border border-gray-700 px-2.5 py-1 text-xs text-gray-300 hover:bg-gray-800"
        >
          <Settings size={13} /> {COPY.openSettings}
        </button>
      </header>
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <select
          aria-label={COPY.sourceFilter}
          value={source ?? ''}
          onChange={(e) => setSource(signalSourceOf(e.target.value))}
          className={FIELD}
        >
          <option value="">{COPY.allSources}</option>
          {SIGNAL_SOURCES.map((value) => (
            <option key={value} value={value}>
              {SIGNAL_SOURCE_LABELS[value]}
            </option>
          ))}
        </select>
        <select
          aria-label={COPY.heldFilter}
          value={held === null ? '' : String(held)}
          onChange={(e) => setHeld(e.target.value === '' ? null : e.target.value === 'true')}
          className={FIELD}
        >
          <option value="">{COPY.heldAny}</option>
          <option value="true">{COPY.heldOnly}</option>
          <option value="false">{COPY.notHeld}</option>
        </select>
        {list && (
          <span className="text-xs text-gray-500" data-testid="signals-total">
            {COPY.shown(list.signals.length, list.total)}
          </span>
        )}
      </div>
      {error && (
        <p role="alert" className="mb-2 text-xs text-red-400">
          {error}{' '}
          <button type="button" className="underline" onClick={() => void reload()}>
            Try again
          </button>
        </p>
      )}
      {openError && (
        <p role="alert" className="mb-2 text-xs text-red-400">
          {openError}
        </p>
      )}
      {!list && !error && <Loader2 size={16} className="animate-spin text-gray-500" />}
      {list?.signals.length === 0 && (
        <div
          className="rounded-xl border border-dashed border-gray-700 p-6 text-center text-sm text-gray-400"
          data-testid="signals-empty"
        >
          <p>{signalListEmptyText(project, filtered)}</p>
          {!filtered && signalsAreOff(project) && (
            <button
              type="button"
              onClick={onOpenSettings}
              className="mt-2 text-sky-300 hover:text-sky-200"
            >
              {COPY.turnOn}
            </button>
          )}
        </div>
      )}
      {!!list?.signals.length && (
        <ul className="divide-y divide-gray-800 rounded-xl border border-gray-800 bg-gray-900/40">
          {list.signals.map((signal) => (
            <SignalRow
              key={signal.id}
              signal={signal}
              onOpenCard={onOpenCard}
              onOpenSession={(id) => void openSession(id)}
            />
          ))}
        </ul>
      )}
      {list?.nextCursor && (
        <button
          type="button"
          disabled={loadingMore}
          onClick={() => void loadMore()}
          className="mt-3 rounded-lg border border-gray-700 px-3 py-1.5 text-xs text-gray-300 hover:bg-gray-800 disabled:opacity-50"
        >
          {loadingMore ? 'Loading…' : COPY.more}
        </button>
      )}
    </div>
  );
}

function SignalRow({
  signal,
  onOpenCard,
  onOpenSession,
}: {
  signal: SignalListItem;
  onOpenCard: (cardId: string) => void;
  onOpenSession: (sessionId: string) => void;
}) {
  const { cardId, sessionId, heldReason, heldDetail } = signal;
  return (
    <li className="space-y-1.5 p-3" data-testid="signal-row">
      <div className="flex flex-wrap items-center gap-2">
        <SignalSourceBadge source={signal.source} />
        <span className="min-w-0 flex-1 break-words text-sm text-gray-200">
          {signalRowTitle(signal)}
        </span>
        <span className="text-xs tabular-nums text-gray-400">{COPY.count(signal.count)}</span>
        <span className="text-xs text-gray-500" title={formatDateTime(signal.lastSeen)}>
          {COPY.lastSeen(relativeTime(signal.lastSeen))}
        </span>
      </div>
      <div className="flex flex-wrap items-center gap-3 text-xs">
        {cardId ? (
          <button
            type="button"
            title={signal.cardTitle ?? undefined}
            onClick={() => onOpenCard(cardId)}
            className="text-sky-300 hover:text-sky-200"
          >
            {signalCardLabel({ signalCard: signal })}
          </button>
        ) : (
          <span className="text-gray-500">{COPY.noCard}</span>
        )}
        {sessionId ? (
          <button
            type="button"
            onClick={() => onOpenSession(sessionId)}
            className="text-sky-300 hover:text-sky-200"
          >
            {COPY.openSession}
          </button>
        ) : (
          <span className="text-gray-500">{COPY.noSession}</span>
        )}
        {signal.resolvedAt && <span className="text-emerald-300">{COPY.resolved}</span>}
        {heldReason && (
          <span
            className="inline-flex items-center gap-1 rounded-md bg-amber-500/10 px-1.5 py-0.5 text-amber-300"
            data-testid="signal-held"
          >
            <PauseCircle size={12} className="flex-shrink-0" />
            {SIGNAL_HELD_LABELS[heldReason]}
          </span>
        )}
      </div>
      {heldReason && heldDetail && <p className="text-xs text-gray-400">{heldDetail}</p>}
    </li>
  );
}
