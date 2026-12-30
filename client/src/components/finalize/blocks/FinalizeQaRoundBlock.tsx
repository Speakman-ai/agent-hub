import { useCallback, useEffect, useId, useMemo, useState, type ReactNode } from 'react';
import { ChevronDown, ChevronRight, Eye, EyeOff, FileText, Loader2 } from 'lucide-react';
import {
  FINALIZE_QA_TEXT,
  finalizeQaAttemptHeading,
  finalizeQaAttemptsOf,
  finalizeQaRoundView,
  finalizeQaVideoCases,
  parseFinalizeQaRoundMetadata,
  type FinalizeQaAttemptWire,
  type FinalizeQaCaseView,
  type FinalizeQaProgress,
  type FinalizeQaRoundResponse,
} from '@shared/utils/finalizeQaProgress';
import { qaRunVideoTries } from '@shared/utils/qaRunVideo';
import { isQaSetupSkip } from '@shared/utils/qaNextStep';
import { api } from '../../../utils/api';
import { relativeTime } from '../../../utils/time';
import FinalizeQaSetupLink from '../../FinalizeQaSetupLink';
import { useQaRunVideos, type QaRunVideos } from '../../QaRunVideo';
import QaScreenshotGallery from '../../QaScreenshotGallery';
import { QA_TONE_TEXT, QaToneIcon } from '../../QaTone';
import FinalizeQaBrowserView from '../FinalizeQaBrowserView';
import FinalizeStepLogModal from '../FinalizeStepLogModal';

/** Where what QA saw is read from. Must keep its identity between renders. */
export interface FinalizeQaEvidence {
  /** Names the source, for a client that keeps what it read. */
  key: string;
  readRound: (qaRunId: string, opts: { signal: AbortSignal }) => Promise<FinalizeQaRoundResponse>;
  readLog: (environmentId: string) => Promise<{ lines: string[] }>;
  readScreenshot: (qaRunId: string, artifactId: string) => Promise<Blob>;
}

const sessionEvidence = (sessionId: string): FinalizeQaEvidence => ({
  key: sessionId,
  readRound: (qaRunId, opts) => api.getFinalizeQaRound(sessionId, qaRunId, opts),
  readLog: (environmentId) => api.getFinalizeQaEnvironmentLog(sessionId, environmentId),
  readScreenshot: (qaRunId, artifactId) =>
    api.fetchFinalizeQaScreenshot(sessionId, qaRunId, artifactId),
});

/** One QA round recorded in the session timeline. */
export default function FinalizeQaRoundBlock({
  message,
  projectId = null,
  onOpenSession,
}: {
  message: any;
  projectId?: string | null;
  onOpenSession?: (agentId: string, sessionId: string) => void;
}) {
  const progress = useMemo(
    () => parseFinalizeQaRoundMetadata(message.metadata),
    [message.metadata],
  );
  if (!progress) return null;
  if (progress.outcome?.status === 'skipped') {
    return (
      <div className="mb-4 flex flex-col items-center px-4 text-center">
        <FinalizeQaRound progress={progress} sessionId={null} />
        {projectId && isQaSetupSkip(progress.outcome) ? (
          <FinalizeQaSetupLink projectId={projectId} onOpenSession={onOpenSession} />
        ) : null}
      </div>
    );
  }
  return (
    <FinalizeQaRoundFrame testId="finalize-qa-round-block" messageId={message.id}>
      <FinalizeQaRound
        progress={progress}
        sessionId={message.session_id ?? null}
        projectId={projectId}
      />
      {message.created_at ? (
        <div className="mt-2 text-[11px] text-gray-600">{relativeTime(message.created_at)}</div>
      ) : null}
    </FinalizeQaRoundFrame>
  );
}

export function FinalizeQaRoundFrame({
  testId,
  messageId,
  live = false,
  children,
}: {
  testId: string;
  messageId?: string;
  live?: boolean;
  children: ReactNode;
}) {
  return (
    <div className="mb-4 flex justify-center" data-testid={testId} data-message-id={messageId}>
      <div
        className={`w-full max-w-[95%] rounded-xl border bg-slate-900/50 px-4 py-3 sm:max-w-[90%] ${
          live ? 'border-indigo-700/40' : 'border-slate-700/60'
        }`}
      >
        {children}
      </div>
    </div>
  );
}

/** A QA round, running or finished; also the QA section of the checks panel. */
export function FinalizeQaRound({
  progress,
  sessionId,
  projectId = null,
  evidence: givenEvidence = null,
  openVideo = null,
}: {
  progress: FinalizeQaProgress;
  /** The session being finalized. Without it nothing can be watched live. */
  sessionId: string | null;
  /** Instead of reading the evidence through the session, which may be gone. */
  evidence?: FinalizeQaEvidence | null;
  /** Open this video from the start. */
  openVideo?: { runId: string; caseId: string | null } | null;
  /** Without it there are no videos to open. */
  projectId?: string | null;
}) {
  const view = useMemo(() => finalizeQaRoundView(progress), [progress]);
  const evidence = useMemo(
    () => givenEvidence ?? (sessionId ? sessionEvidence(sessionId) : null),
    [givenEvidence, sessionId],
  );
  const tries = qaRunVideoTries(progress.outcome?.qaRunId ? progress.outcome : progress);
  const videos = useQaRunVideos({
    projectId,
    // While it runs, "Watch live" is what there is to see.
    tries: progress.active || view.quiet ? [] : tries,
    title: view.title,
    casesOf: (runId) => finalizeQaVideoCases(view.cases, runId, tries.length > 1),
    openAt: openVideo,
  });
  const [logOpen, setLogOpen] = useState(false);
  const [watching, setWatching] = useState(false);
  const { logEnvironmentId } = view;
  const loadLog = useCallback(async () => {
    const log = await evidence!.readLog(logEnvironmentId!);
    return { lines: log.lines.map((text) => ({ text })) };
  }, [evidence, logEnvironmentId]);

  if (view.quiet) {
    return (
      <p className="text-xs text-slate-500" data-testid="finalize-qa-skipped">
        {view.headline}. {view.reason}
      </p>
    );
  }

  const canWatch = progress.active && !!sessionId && (progress.watchable || watching);
  return (
    <div ref={videos.ref} data-testid="finalize-qa-round" data-tone={view.tone}>
      <header className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <QaToneIcon tone={view.tone} />
        <span className="text-sm font-medium text-slate-200">{view.title}</span>
        <span className={`text-xs ${QA_TONE_TEXT[view.tone]}`} data-testid="finalize-qa-headline">
          {view.headline}
        </span>
        {canWatch ? (
          <button
            type="button"
            onClick={() => setWatching((w) => !w)}
            aria-expanded={watching}
            className="ml-auto inline-flex items-center gap-1 rounded border border-slate-700 px-2 py-0.5 text-xs text-slate-300 hover:bg-slate-800"
            data-testid="finalize-qa-watch-toggle"
          >
            {watching ? <EyeOff size={12} aria-hidden /> : <Eye size={12} aria-hidden />}
            {watching ? FINALIZE_QA_TEXT.stopWatching : FINALIZE_QA_TEXT.watch}
          </button>
        ) : null}
        {videos.controls}
      </header>

      {view.reason ? (
        <p
          className="mt-1.5 whitespace-pre-wrap break-words text-xs text-slate-400"
          data-testid="finalize-qa-reason"
        >
          {view.reason}
        </p>
      ) : null}

      {view.stages.length > 0 ? (
        <ul className="mt-2 space-y-1" data-testid="finalize-qa-stages">
          {view.stages.map((stage) => (
            <li
              key={stage.key}
              className="flex items-start gap-2 text-xs"
              data-testid={`finalize-qa-stage-${stage.key}`}
            >
              <span className="mt-px">
                <QaToneIcon tone={stage.tone} />
              </span>
              <span className="min-w-0 flex-1">
                <span className="text-slate-300">{stage.text}</span>
                {stage.key === 'app' && logEnvironmentId && evidence ? (
                  <button
                    type="button"
                    onClick={() => setLogOpen(true)}
                    className={`ml-2 whitespace-nowrap underline-offset-2 hover:underline ${
                      view.appDidNotStart ? 'text-red-300' : 'text-slate-500 hover:text-slate-300'
                    }`}
                    data-testid="finalize-qa-open-log"
                  >
                    <FileText size={11} className="mr-1 inline align-[-1px]" aria-hidden />
                    {FINALIZE_QA_TEXT.openLog}
                  </button>
                ) : null}
                {stage.detail ? (
                  <span className="block whitespace-pre-wrap break-words text-slate-500">
                    {stage.detail}
                  </span>
                ) : null}
              </span>
            </li>
          ))}
        </ul>
      ) : null}

      {watching && progress.active && sessionId ? (
        <div className="mt-2">
          <FinalizeQaBrowserView sessionId={sessionId} />
        </div>
      ) : null}

      {view.cases.length > 0 ? (
        <ol
          className="mt-2 divide-y divide-slate-700/60 rounded border border-slate-700/60"
          data-testid="finalize-qa-cases"
        >
          {view.cases.map((c) => (
            <CaseRow key={c.caseId} qaCase={c} evidence={evidence} videos={videos} />
          ))}
        </ol>
      ) : null}

      {view.consequence ? (
        <p className="mt-2 text-xs text-slate-300" data-testid="finalize-qa-consequence">
          {view.consequence}
        </p>
      ) : null}

      {logOpen ? (
        <FinalizeStepLogModal
          open
          title="App start log"
          loadLog={loadLog}
          onClose={() => setLogOpen(false)}
        />
      ) : null}
      {videos.dialog}
    </div>
  );
}

function CaseRow({
  qaCase,
  evidence,
  videos,
}: {
  qaCase: FinalizeQaCaseView;
  evidence: FinalizeQaEvidence | null;
  videos: QaRunVideos;
}) {
  const [open, setOpen] = useState(false);
  const bodyId = useId();
  const Chevron = open ? ChevronDown : ChevronRight;
  return (
    <li data-testid="finalize-qa-case" data-tone={qaCase.tone}>
      <div className="flex flex-wrap items-center">
        <button
          type="button"
          onClick={() => setOpen((o) => !o)}
          aria-expanded={open}
          aria-controls={bodyId}
          className="flex min-w-[12rem] flex-1 items-start gap-2 px-3 py-1.5 text-left text-xs hover:bg-slate-800/40"
        >
          <span className="mt-px">
            <QaToneIcon tone={qaCase.tone} />
          </span>
          <span className="flex min-w-0 flex-1 flex-wrap gap-x-3 gap-y-0.5">
            <span className="min-w-0 break-words text-slate-200">
              {qaCase.number}. {qaCase.title}
              {qaCase.origin ? (
                <span
                  className={`block text-[11px] ${
                    qaCase.origin.kind === 'approved' ? 'text-indigo-300' : 'text-slate-500'
                  }`}
                  data-testid="finalize-qa-case-origin"
                >
                  {qaCase.origin.label}
                </span>
              ) : null}
            </span>
            <span className={`sm:ml-auto ${QA_TONE_TEXT[qaCase.tone]}`}>{qaCase.label}</span>
          </span>
          <Chevron size={13} className="mt-px shrink-0 text-slate-500" aria-hidden />
        </button>
        {videos.caseLinks(qaCase.caseId, qaCase.title)}
      </div>
      {open ? (
        <div id={bodyId} className="space-y-3 px-3 pb-3 pt-1 sm:pl-9">
          {qaCase.screen ? <Field label={FINALIZE_QA_TEXT.screen} text={qaCase.screen} /> : null}
          <Field label={FINALIZE_QA_TEXT.steps} text={qaCase.steps} />
          <Field label={FINALIZE_QA_TEXT.expected} text={qaCase.expected} />
          {qaCase.dispute ? (
            <div
              className="space-y-2 rounded border border-amber-800/40 bg-amber-950/20 p-2"
              data-testid="finalize-qa-dispute"
            >
              <Field label={FINALIZE_QA_TEXT.disputeFinding} text={qaCase.dispute.finding} />
              <Field label={FINALIZE_QA_TEXT.disputeReason} text={qaCase.dispute.reason} />
              <Field label={FINALIZE_QA_TEXT.disputeAnswer} text={qaCase.dispute.answer} />
            </div>
          ) : null}
          {evidence ? <Attempts qaCase={qaCase} evidence={evidence} /> : null}
        </div>
      ) : null}
    </li>
  );
}

/** What QA saw, read when the case is opened and again when a verdict arrives. */
function Attempts({
  qaCase,
  evidence,
}: {
  qaCase: FinalizeQaCaseView;
  evidence: FinalizeQaEvidence;
}) {
  const judged = qaCase.attempts.filter((a) => a.verdict !== null);
  const qaRunId = judged[0]?.qaRunId ?? null;
  const [attempts, setAttempts] = useState<FinalizeQaAttemptWire[] | null>(null);
  const [error, setError] = useState(false);

  useEffect(() => {
    if (!qaRunId) return undefined;
    const controller = new AbortController();
    setError(false);
    evidence
      .readRound(qaRunId, { signal: controller.signal })
      .then((res) => {
        if (controller.signal.aborted) return;
        setAttempts(finalizeQaAttemptsOf(res, qaCase.number));
      })
      .catch(() => {
        if (!controller.signal.aborted) setError(true);
      });
    return () => controller.abort();
  }, [evidence, qaRunId, qaCase.number, judged.length]);

  if (!qaRunId) return null;
  if (error) return <p className="text-xs text-amber-300">{FINALIZE_QA_TEXT.evidenceFailed}</p>;
  if (!attempts) {
    return (
      <p className="flex items-center gap-2 text-xs text-slate-500">
        <Loader2 size={12} className="animate-spin" aria-hidden />
        {FINALIZE_QA_TEXT.evidenceLoading}
      </p>
    );
  }
  return (
    <>
      {attempts.map((attempt, i) => (
        <AttemptDetail
          key={attempt.qaRunId}
          attempt={attempt}
          heading={finalizeQaAttemptHeading(attempts, i)}
          source={evidence}
        />
      ))}
    </>
  );
}

function AttemptDetail({
  attempt,
  heading,
  source,
}: {
  attempt: FinalizeQaAttemptWire;
  heading: string | null;
  source: FinalizeQaEvidence;
}) {
  const { qaRunId, evidence } = attempt;
  const loadBlob = useCallback(
    (_key: string, artifactId: string) => source.readScreenshot(qaRunId, artifactId),
    [source, qaRunId],
  );
  return (
    <div className="space-y-2" data-testid="finalize-qa-attempt">
      {heading ? <p className="text-xs font-medium text-slate-300">{heading}</p> : null}
      <Field label={FINALIZE_QA_TEXT.missingData} text={attempt.missingData ?? ''} />
      <Field label={FINALIZE_QA_TEXT.actual} text={attempt.actual} />
      <Field label={FINALIZE_QA_TEXT.notes} text={attempt.notes} />
      <Field
        label={FINALIZE_QA_TEXT.consoleErrors}
        text={evidence?.consoleErrors.join('\n') ?? ''}
        mono
      />
      <Field
        label={FINALIZE_QA_TEXT.failedRequests}
        text={evidence?.failedRequests.join('\n') ?? ''}
        mono
      />
      <QaScreenshotGallery
        sessionId={source.key}
        screenshots={attempt.screenshots}
        loadBlob={loadBlob}
      />
    </div>
  );
}

function Field({ label, text, mono = false }: { label: string; text: string; mono?: boolean }) {
  if (!text.trim()) return null;
  return (
    <div>
      <div className="text-[11px] text-slate-500">{label}</div>
      <div
        className={`whitespace-pre-wrap break-words text-xs text-slate-300 ${mono ? 'font-mono text-[11px]' : ''}`}
      >
        {text}
      </div>
    </div>
  );
}
