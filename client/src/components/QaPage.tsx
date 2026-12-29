import { useEffect, useRef, useState } from 'react';
import { ClipboardCheck, Film, Loader2, Search } from 'lucide-react';
import { useQaHistory, type QaHistoryMatch } from '@shared/hooks/useQaHistory';
import type { FinalizeQaSettings } from '@shared/utils/finalizeQa';
import {
  QA_HISTORY_DEFAULT_FILTER,
  QA_HISTORY_FILTERS,
  QA_HISTORY_FILTER_LABELS,
  QA_HISTORY_TEXT as TEXT,
  qaHistoryFacts,
  qaHistoryVideoText,
  type QaHistoryEntry,
  type QaHistoryFilter,
} from '@shared/utils/qaHistory';
import { QA_REPORT_DEFAULT_DAYS, QA_REPORT_TEXT, qaReportGroupLabel } from '@shared/utils/qaReport';
import { api } from '../utils/api';
import type { QaLinkTarget } from '../utils/navigation';
import { qaHistorySource } from '../utils/qaHistorySource';
import { formatDateTime, relativeTime } from '../utils/time';
import QaHistoryDetail, { QaEntryLinks, type QaHistoryLinks } from './QaHistoryDetail';
import QaReport from './QaReport';
import QaSetupSummary from './QaSetupSummary';
import { QA_TONE_TEXT, QaToneIcon } from './QaTone';

const SEARCH_DELAY_MS = 300;

export interface QaPageProps extends QaHistoryLinks {
  projectId: string;
  projectName?: string;
  /** The project's `finalizeQa` setting. */
  finalizeQa?: FinalizeQaSettings | null;
  /** Opens the settings of QA before push. */
  onOpenSetup: () => void;
  /** A result to open, from a `/projects/<id>/qa?plan=&run=` link. */
  link?: QaLinkTarget | null;
  onLinkConsumed?: () => void;
}

interface Opened {
  entryId: string;
  video: { runId: string; caseId: string | null } | null;
}

/** What Finalize QA tested in a project, and how well it works. */
export default function QaPage({ projectId, ...props }: QaPageProps) {
  // Nothing of one project may show under another.
  return <ProjectQa key={projectId} projectId={projectId} {...props} />;
}

function ProjectQa({
  projectId,
  projectName,
  finalizeQa,
  onOpenSetup,
  link = null,
  onLinkConsumed,
  ...links
}: QaPageProps) {
  const [opened, setOpened] = useState<Opened | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [filter, setFilter] = useState<QaHistoryFilter>(QA_HISTORY_DEFAULT_FILTER);
  const [days, setDays] = useState(QA_REPORT_DEFAULT_DAYS);
  /** The number of the report whose changes the list shows. */
  const [match, setMatch] = useState<QaHistoryMatch | null>(null);
  const listTop = useRef<HTMLDivElement>(null);
  const [typed, setTyped] = useState('');
  const [search, setSearch] = useState('');
  const latestLink = useRef(0);

  useEffect(() => {
    const timer = setTimeout(() => setSearch(typed.trim()), SEARCH_DELAY_MS);
    return () => clearTimeout(timer);
  }, [typed]);

  useEffect(() => {
    if (!link) return;
    const nth = ++latestLink.current;
    const { runId, caseId } = link;
    setOpened(null);
    setNotice(null);
    api
      .resolveQaHistoryLink(projectId, link)
      .then((target) => {
        if (nth !== latestLink.current) return;
        if (target.kind === 'entry') {
          setOpened({ entryId: target.id, video: runId ? { runId, caseId } : null });
        } else {
          setNotice(target.kind === 'removed_plan' ? TEXT.removedPlan : TEXT.linkNotFound);
        }
      })
      .catch(() => {
        if (nth === latestLink.current) setNotice(TEXT.loadFailed);
      });
    onLinkConsumed?.();
  }, [link, projectId, onLinkConsumed]);
  useEffect(
    () => () => {
      latestLink.current += 1;
    },
    [],
  );

  const show = (next: QaHistoryMatch | null) => {
    setMatch(next);
    setFilter(next ? 'all' : QA_HISTORY_DEFAULT_FILTER);
    if (!next) return;
    setTyped('');
    setSearch('');
    listTop.current?.scrollIntoView?.({ block: 'start', behavior: 'smooth' });
  };

  const open = (next: Opened) => {
    latestLink.current += 1;
    setNotice(null);
    setOpened(next);
  };

  if (opened) {
    return (
      <QaHistoryDetail
        key={`${opened.entryId} ${opened.video?.runId} ${opened.video?.caseId}`}
        projectId={projectId}
        entryId={opened.entryId}
        openVideo={opened.video}
        onBack={() => setOpened(null)}
        {...links}
      />
    );
  }

  return (
    <div className="flex flex-col gap-4 pb-6" data-testid="qa-page">
      <h1 className="flex items-center gap-3 text-lg font-semibold text-gray-100">
        <ClipboardCheck size={20} className="shrink-0 text-gray-400" aria-hidden />
        <span className="min-w-0 truncate">
          QA{projectName ? <span className="text-gray-500"> · {projectName}</span> : null}
        </span>
      </h1>
      <QaSetupSummary projectId={projectId} settings={finalizeQa} onOpenSettings={onOpenSetup} />
      {notice ? (
        <p
          role="status"
          data-testid="qa-link-notice"
          className="rounded-md border border-amber-800/50 bg-amber-950/20 px-3 py-2 text-sm text-amber-200"
        >
          {notice}
        </p>
      ) : null}
      <QaReport
        projectId={projectId}
        days={days}
        onDays={(next) => {
          setDays(next);
          if (match) setMatch({ ...match, days: next });
        }}
        onMatch={show}
        onOpenCatch={({ entryId, caseId, videoRunId }) =>
          open({ entryId, video: videoRunId ? { runId: videoRunId, caseId } : null })
        }
      />
      <div ref={listTop} className="flex flex-col gap-2 sm:flex-row">
        <label className="relative flex-1">
          <Search
            size={14}
            className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-gray-500"
            aria-hidden
          />
          <input
            type="search"
            value={typed}
            onChange={(e) => setTyped(e.target.value)}
            placeholder={TEXT.search}
            aria-label={TEXT.search}
            className="w-full rounded-md border border-gray-700 bg-gray-950 py-1.5 pl-8 pr-2 text-sm text-gray-100 focus:border-blue-500 focus:outline-none"
          />
        </label>
        <select
          value={filter}
          onChange={(e) => {
            setMatch(null);
            setFilter(e.target.value as QaHistoryFilter);
          }}
          aria-label={TEXT.filter}
          className="rounded-md border border-gray-700 bg-gray-950 px-2 py-1.5 text-sm text-gray-100 focus:border-blue-500 focus:outline-none"
        >
          {QA_HISTORY_FILTERS.map((value) => (
            <option key={value} value={value}>
              {QA_HISTORY_FILTER_LABELS[value]}
            </option>
          ))}
        </select>
      </div>
      {match ? (
        <p className="flex flex-wrap gap-x-3 text-xs text-gray-300" data-testid="qa-match">
          {qaReportGroupLabel(match.group, match.days)}
          <button
            type="button"
            className="text-blue-400 hover:text-blue-300"
            onClick={() => show(null)}
          >
            {QA_REPORT_TEXT.clear}
          </button>
        </p>
      ) : null}
      <History
        match={match}
        projectId={projectId}
        filter={filter}
        search={search}
        onOpen={(entryId) => open({ entryId, video: null })}
        {...links}
      />
    </div>
  );
}

function History({
  projectId,
  filter,
  search,
  match,
  onOpen,
  ...links
}: {
  projectId: string;
  filter: QaHistoryFilter;
  search: string;
  match: QaHistoryMatch | null;
  onOpen: (entryId: string) => void;
} & QaHistoryLinks) {
  const { page, failed, loadingMore, loadMore, refresh } = useQaHistory(
    qaHistorySource,
    projectId,
    { filter, search, match },
  );
  const row = (entry: QaHistoryEntry) => (
    <EntryRow key={entry.id} entry={entry} onOpen={onOpen} {...links} />
  );
  const error = failed ? (
    <p role="alert" className="text-sm text-red-300">
      {TEXT.loadFailed}{' '}
      <button type="button" className="text-blue-400 hover:text-blue-300" onClick={refresh}>
        {TEXT.retry}
      </button>
    </p>
  ) : null;
  if (!page) {
    return (
      error ?? <Loader2 size={16} className="animate-spin text-gray-500" aria-label="Loading" />
    );
  }
  const narrowed = search !== '' || filter !== QA_HISTORY_DEFAULT_FILTER;
  return (
    <>
      {error}
      {page.open.length > 0 ? (
        <section aria-label={TEXT.open} data-testid="qa-open">
          <h2 className="mb-1.5 text-xs font-medium text-gray-400">{TEXT.open}</h2>
          <ul className="divide-y divide-gray-800 rounded-lg border border-indigo-800/50">
            {page.open.map(row)}
          </ul>
        </section>
      ) : null}
      {page.entries.length > 0 ? (
        <ul
          className="divide-y divide-gray-800 rounded-lg border border-gray-800"
          data-testid="qa-results"
        >
          {page.entries.map(row)}
        </ul>
      ) : page.open.length === 0 ? (
        <p className="text-sm text-gray-500" data-testid="qa-empty">
          {narrowed ? TEXT.noMatch : TEXT.empty}
        </p>
      ) : null}
      {page.nextCursor !== null ? (
        <LoadMore key={page.nextCursor} busy={loadingMore} paused={failed} onLoad={loadMore} />
      ) : null}
    </>
  );
}

function EntryRow({
  entry,
  onOpen,
  ...links
}: { entry: QaHistoryEntry; onOpen: (entryId: string) => void } & QaHistoryLinks) {
  return (
    <li
      data-testid="qa-entry"
      data-result={entry.result}
      className="flex flex-col gap-1 px-3 py-2.5 md:flex-row md:items-center md:gap-4"
    >
      <div className="min-w-0 flex-1">
        <button
          type="button"
          onClick={() => onOpen(entry.id)}
          className="block max-w-full break-words text-left text-sm text-gray-100 hover:text-blue-300"
        >
          {entry.name}
        </button>
        <p className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-gray-400">
          <QaToneIcon tone={entry.tone} />
          <span className={QA_TONE_TEXT[entry.tone]}>{entry.headline}</span>
          {qaHistoryFacts(entry).map((text) => (
            <span key={text}>{text}</span>
          ))}
        </p>
        {entry.reason ? <p className="mt-0.5 text-xs text-gray-500">{entry.reason}</p> : null}
      </div>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-gray-500">
        <QaEntryLinks entry={entry} {...links} />
        {entry.videoMs !== null ? (
          <span className="inline-flex items-center gap-1 whitespace-nowrap">
            <Film size={12} aria-hidden />
            {qaHistoryVideoText(entry.videoMs)}
          </span>
        ) : null}
        <time
          dateTime={new Date(entry.at).toISOString()}
          title={formatDateTime(entry.at)}
          className="whitespace-nowrap"
        >
          {relativeTime(entry.at)}
        </time>
      </div>
    </li>
  );
}

/** Loads the next page when it comes near the screen, or is pressed. */
function LoadMore({
  busy,
  paused,
  onLoad,
}: {
  busy: boolean;
  /** The last try failed, so wait for a press. */
  paused: boolean;
  onLoad: () => void;
}) {
  const ref = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (busy || paused || !ref.current || typeof IntersectionObserver === 'undefined') {
      return undefined;
    }
    const observer = new IntersectionObserver(
      (hits) => {
        if (hits.some((h) => h.isIntersecting)) onLoad();
      },
      { rootMargin: '300px' },
    );
    observer.observe(ref.current);
    return () => observer.disconnect();
  }, [busy, paused, onLoad]);
  return (
    <button
      ref={ref}
      type="button"
      disabled={busy}
      onClick={onLoad}
      className="mx-auto inline-flex items-center gap-2 rounded-md px-3 py-1.5 text-xs text-gray-400 hover:bg-gray-800 hover:text-gray-200"
    >
      {busy ? <Loader2 size={12} className="animate-spin" aria-hidden /> : null}
      {TEXT.older}
    </button>
  );
}
