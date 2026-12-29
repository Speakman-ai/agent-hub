import { useMemo } from 'react';
import { ArrowLeft, GitPullRequest, Loader2, MessageSquare } from 'lucide-react';
import { useQaHistoryDetail } from '@shared/hooks/useQaHistory';
import {
  QA_HISTORY_TEXT as TEXT,
  qaHistoryFacts,
  qaHistoryPullText,
  type QaHistoryEntry,
} from '@shared/utils/qaHistory';
import { api } from '../utils/api';
import { qaHistorySource } from '../utils/qaHistorySource';
import { formatDateTime } from '../utils/time';
import { FinalizeQaRound, type FinalizeQaEvidence } from './finalize/blocks/FinalizeQaRoundBlock';
import QaMissedMark from './QaMissedMark';
import { QA_TONE_TEXT, QaToneIcon } from './QaTone';

export interface QaHistoryLinks {
  onOpenSession?: (agentId: string, sessionId: string) => void;
  onOpenPull?: (prNumber: number) => void;
}

const link =
  'inline-flex items-center gap-1 whitespace-nowrap text-xs text-blue-400 hover:text-blue-300';

/** Links to the pull request and the session of a change, as far as they are there. */
export function QaEntryLinks({
  entry,
  onOpenSession,
  onOpenPull,
}: { entry: QaHistoryEntry } & QaHistoryLinks) {
  const { pullRequest } = entry;
  const session = onOpenSession ? entry.session : null;
  if (!pullRequest && !session) return null;
  const number = pullRequest?.number ?? null;
  const label = pullRequest && qaHistoryPullText(pullRequest);
  return (
    <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
      {pullRequest && number !== null && onOpenPull ? (
        <button type="button" className={link} onClick={() => onOpenPull(number)}>
          <GitPullRequest size={12} aria-hidden />
          {label}
        </button>
      ) : pullRequest ? (
        <a className={link} href={pullRequest.url} target="_blank" rel="noreferrer">
          <GitPullRequest size={12} aria-hidden />
          {label}
        </a>
      ) : null}
      {session ? (
        <button
          type="button"
          className={link}
          onClick={() => onOpenSession?.(session.agentId, session.id)}
        >
          <MessageSquare size={12} aria-hidden />
          {TEXT.session}
        </button>
      ) : null}
    </span>
  );
}

/** One QA result with every round of it, and whether QA missed something. */
export default function QaHistoryDetail({
  projectId,
  entryId,
  openVideo = null,
  onBack,
  ...links
}: {
  projectId: string;
  entryId: string;
  /** The video a link named, to open from the start. */
  openVideo?: { runId: string; caseId: string | null } | null;
  onBack: () => void;
} & QaHistoryLinks) {
  const { data, problem, refresh } = useQaHistoryDetail(qaHistorySource, projectId, entryId);
  const evidence = useMemo(
    (): FinalizeQaEvidence => ({
      key: entryId,
      readRound: (qaRunId, opts) => api.getQaRunEvidence(projectId, qaRunId, opts),
      readLog: (environmentId) => api.getQaRunEnvironmentLog(projectId, environmentId),
      readScreenshot: (qaRunId, artifactId) =>
        api.fetchQaRunScreenshot(projectId, qaRunId, artifactId),
    }),
    [projectId, entryId],
  );
  const entry = data?.entry;
  // A pass can be kept for later rounds, which then name the same QA run. The
  // oldest is the one that was tested; only it opens the player.
  const videoRound =
    openVideo &&
    data?.rounds
      .filter(({ progress: p }) => [p.qaRunId, p.recheckQaRunId].includes(openVideo.runId))
      .at(-1)?.key;

  return (
    <div className="flex flex-col gap-4 pb-6" data-testid="qa-detail">
      <button
        type="button"
        onClick={onBack}
        className="inline-flex w-fit items-center gap-1 text-xs text-gray-400 hover:text-gray-200"
      >
        <ArrowLeft size={14} aria-hidden />
        {TEXT.back}
      </button>
      {problem && !data ? (
        <p role="alert" className="text-sm text-gray-300">
          {problem === 'missing' ? TEXT.linkNotFound : TEXT.loadFailed}{' '}
          {problem === 'failed' ? (
            <button type="button" className="text-blue-400 hover:text-blue-300" onClick={refresh}>
              {TEXT.retry}
            </button>
          ) : null}
        </p>
      ) : !data || !entry ? (
        <Loader2 size={16} className="animate-spin text-gray-500" aria-label="Loading" />
      ) : (
        <>
          <header className="space-y-1.5">
            <h1 className="break-words text-lg font-semibold text-gray-100">{entry.name}</h1>
            <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-gray-400">
              <QaToneIcon tone={entry.tone} />
              <span className={QA_TONE_TEXT[entry.tone]}>{entry.headline}</span>
              {[...qaHistoryFacts(entry), formatDateTime(entry.at)].map((text) => (
                <span key={text}>{text}</span>
              ))}
            </p>
            <QaEntryLinks entry={entry} {...links} />
            <QaMissedMark projectId={projectId} entry={entry} onChanged={refresh} />
            {!entry.session ? <p className="text-xs text-gray-500">{TEXT.sessionGone}</p> : null}
          </header>
          {data.rounds.length === 0 ? (
            <p className="text-sm text-gray-500">{TEXT.noRounds}</p>
          ) : (
            data.rounds.map(({ key, at, progress }) => (
              <section
                key={key}
                data-testid="qa-detail-round"
                className="rounded-xl border border-slate-700/60 bg-slate-900/50 px-3 py-3 sm:px-4"
              >
                <FinalizeQaRound
                  progress={progress}
                  sessionId={entry.session?.id ?? null}
                  projectId={projectId}
                  evidence={evidence}
                  openVideo={key === videoRound ? openVideo : null}
                />
                <div className="mt-2 text-[11px] text-gray-600">{formatDateTime(at)}</div>
              </section>
            ))
          )}
        </>
      )}
    </div>
  );
}
