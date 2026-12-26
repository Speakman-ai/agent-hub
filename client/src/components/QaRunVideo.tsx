/**
 * The video of a QA run: the button or state beside a result, the links on its
 * cases, and the player. What it does is in `shared/utils/qaRunVideo*.ts`.
 */
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { Download, Loader2, Pause, Play, PlayCircle, X } from 'lucide-react';
import {
  formatQaVideoTime,
  isQaRunVideoEvent,
  parseQaRunVideoPrefs,
  QA_RUN_VIDEO_PREFS_KEY,
  QA_RUN_VIDEO_SPEEDS,
  QA_RUN_VIDEO_TEXT as TEXT,
  qaRunVideoFileName,
  qaRunVideoStatus,
  qaRunVideoUrlsExpired,
  qaVideoCaseAt,
  qaVideoCaseStart,
  qaVideoSkippedText,
  type QaRunVideo,
  type QaRunVideoCaseItem,
  type QaRunVideoPrefs,
  type QaRunVideoTry,
} from '@shared/utils/qaRunVideo';
import {
  createQaVideoPlayer,
  type QaVideoPlayer,
  type QaVideoPlayerState,
} from '@shared/utils/qaRunVideoPlayer';
import { api } from '../utils/api';
import { getServerBase } from '../utils/connection';
import { formatInjectedBytes } from '../utils/formatBytes';
import { workbenchOverlay } from './codeview/workbenchOverlay';
import { QA_TONE_TEXT, QaToneIcon } from './QaTone';

const SEEK_STEP_MS = 5_000;
const SKIPPED_NOTE_MS = 2_000;
/** The recorder writes VP8. */
const VIDEO_TYPE = 'video/webm; codecs="vp8"';

const smallButton =
  'inline-flex items-center gap-1 whitespace-nowrap rounded border border-slate-700 px-2 py-0.5 text-xs text-slate-300 hover:bg-slate-800 hover:text-slate-100';

/** `missing`: there is no such run for this person. `failed`: it could not be read. */
type Entry = { video: QaRunVideo } | { problem: 'missing' | 'failed' };
type Entries = Record<string, Entry>;

/** What is known of the videos of these runs, kept up to date once `enabled`. */
function useVideoEntries(projectId: string | null, runIds: string[], enabled: boolean) {
  const [entries, setEntries] = useState<Entries>({});
  const latest = useRef<Record<string, number>>({});
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const reload = useCallback(
    async (runId: string): Promise<QaRunVideo> => {
      const request = (latest.current[runId] ?? 0) + 1;
      latest.current[runId] = request;
      const store = (entry: (before: Entry | undefined) => Entry) => {
        if (!mounted.current || latest.current[runId] !== request) return;
        setEntries((all) => ({ ...all, [runId]: entry(all[runId]) }));
      };
      try {
        const video = await api.getQaRunVideo(projectId!, runId);
        store(() => ({ video }));
        return video;
      } catch (err) {
        const missing = (err as { status?: number } | null)?.status === 404;
        // A failed refresh does not take away what is there.
        store((before) =>
          before && 'video' in before && !missing
            ? before
            : { problem: missing ? 'missing' : 'failed' },
        );
        throw err;
      }
    },
    [projectId],
  );

  const key = runIds.join(' ');
  useEffect(() => {
    if (!projectId || !enabled || !key) return undefined;
    const ids = key.split(' ');
    const read = (runId: string) => void reload(runId).catch(() => {});
    const onUpdate = (e: Event) => {
      const { detail } = e as CustomEvent;
      if (isQaRunVideoEvent(detail) && ids.includes(detail.runId)) read(detail.runId);
    };
    // Events sent while the socket was down are lost.
    const onReconnect = () => ids.forEach(read);
    ids.forEach(read);
    window.addEventListener('qa_update', onUpdate);
    window.addEventListener('agenthub:ws_reconnected', onReconnect);
    return () => {
      window.removeEventListener('qa_update', onUpdate);
      window.removeEventListener('agenthub:ws_reconnected', onReconnect);
    };
  }, [projectId, enabled, key, reload]);

  return { entries, reload };
}

/** True once the element has been near the screen. */
function useSeen(): [(el: HTMLElement | null) => void, boolean] {
  const [el, setEl] = useState<HTMLElement | null>(null);
  const [seen, setSeen] = useState(false);
  useEffect(() => {
    if (!el || seen) return undefined;
    if (typeof IntersectionObserver === 'undefined') {
      setSeen(true);
      return undefined;
    }
    const observer = new IntersectionObserver(
      (hits) => {
        if (hits.some((h) => h.isIntersecting)) setSeen(true);
      },
      { rootMargin: '200px' },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [el, seen]);
  return [setEl, seen];
}

export interface QaRunVideos {
  /** For the element the videos belong to: nothing is read before it is on screen. */
  ref: (el: HTMLElement | null) => void;
  /** One button per video, or why there is none. */
  controls: ReactNode;
  /** Opens the player at this case, for each video that shows it. */
  caseLinks: (caseId: string, title: string) => ReactNode;
  dialog: ReactNode;
}

/** The videos that belong to one QA result. */
export function useQaRunVideos({
  projectId,
  tries,
  title,
  casesOf,
  finished = true,
  openAt = null,
}: {
  projectId: string | null;
  tries: QaRunVideoTry[];
  title: string;
  /** The cases to list beside a run's video, with their results. */
  casesOf: (runId: string) => QaRunVideoCaseItem[];
  finished?: boolean;
  /** Open the player from the start. */
  openAt?: { runId: string; caseId: string | null } | null;
}): QaRunVideos {
  const [ref, seen] = useSeen();
  const [open, setOpen] = useState(openAt);
  const { entries, reload } = useVideoEntries(
    projectId,
    tries.map((t) => t.runId),
    seen || open !== null,
  );

  const controls = tries.flatMap(({ runId, label }) => {
    const entry = entries[runId];
    if (!entry || !('video' in entry)) return [];
    const status = qaRunVideoStatus(entry.video, finished);
    if (!status) return [];
    const name = label ? `, ${label.toLowerCase()}` : '';
    if (status.kind === 'watch') {
      return [
        <button
          key={runId}
          type="button"
          onClick={() => setOpen({ runId, caseId: null })}
          className={smallButton}
          data-testid="qa-video-watch"
        >
          <PlayCircle size={12} aria-hidden />
          {status.text}
          {name}
        </button>,
      ];
    }
    return [
      <span
        key={runId}
        role={status.kind === 'busy' ? 'status' : undefined}
        className="inline-flex min-w-0 items-center gap-1 text-xs text-slate-500"
        data-testid="qa-video-status"
      >
        {status.kind === 'busy' ? (
          <Loader2 size={12} className="shrink-0 animate-spin" aria-hidden />
        ) : null}
        <span className="min-w-0 break-words">
          {status.text}
          {name}
          {status.detail ? `. ${status.detail}` : ''}
        </span>
      </span>,
    ];
  });

  const caseLinks = (caseId: string, caseTitle: string) => {
    const links = tries.filter(({ runId }) => {
      const entry = entries[runId];
      return entry && 'video' in entry && qaVideoCaseStart(entry.video, caseId) !== null;
    });
    if (links.length === 0) return null;
    return (
      <span className="flex shrink-0 gap-2 px-3 pb-1 text-xs sm:pb-0">
        {links.map(({ runId, label }) => (
          <button
            key={runId}
            type="button"
            onClick={() => setOpen({ runId, caseId })}
            aria-label={`${TEXT.watch}${label ? `, ${label.toLowerCase()}` : ''}: ${caseTitle}`}
            className="inline-flex items-center gap-1 whitespace-nowrap text-slate-400 underline-offset-2 hover:text-slate-200 hover:underline"
            data-testid="qa-video-case-link"
          >
            <PlayCircle size={11} aria-hidden />
            {label ?? TEXT.watchCase}
          </button>
        ))}
      </span>
    );
  };

  return {
    ref,
    controls:
      controls.length > 0 ? (
        <span className="ml-auto flex min-w-0 flex-wrap items-center gap-2">{controls}</span>
      ) : null,
    caseLinks,
    dialog: open ? (
      <QaRunVideoDialog
        title={title}
        tries={tries}
        entries={entries}
        casesOf={casesOf}
        finished={finished}
        at={open}
        onTry={(runId) => setOpen({ runId, caseId: null })}
        reload={reload}
        onClose={() => setOpen(null)}
      />
    ) : null,
  };
}

/** The button and player on their own, where the cases have no rows. */
export function QaRunVideoButton({
  projectId,
  runId,
  title,
  cases = [],
}: {
  projectId: string;
  runId: string;
  title: string;
  cases?: QaRunVideoCaseItem[];
}) {
  const videos = useQaRunVideos({
    projectId,
    tries: [{ runId, label: null }],
    title,
    casesOf: () => cases,
  });
  return (
    <div ref={videos.ref} className="flex min-h-px">
      <div>{videos.controls}</div>
      {videos.dialog}
    </div>
  );
}

function QaRunVideoDialog({
  title,
  tries,
  entries,
  casesOf,
  finished,
  at,
  onTry,
  reload,
  onClose,
}: {
  title: string;
  tries: QaRunVideoTry[];
  entries: Entries;
  casesOf: (runId: string) => QaRunVideoCaseItem[];
  finished: boolean;
  at: { runId: string; caseId: string | null };
  onTry: (runId: string) => void;
  reload: (runId: string) => Promise<QaRunVideo>;
  onClose: () => void;
}) {
  const headingId = useId();
  const root = useRef<HTMLDivElement>(null);
  const player = useRef<QaVideoPlayer | null>(null);
  const timeMs = useRef(0);

  useEffect(() => {
    const before = document.activeElement;
    // Its own play button may have taken the focus already.
    if (!root.current?.contains(before)) root.current?.focus();
    return () => {
      if (before instanceof HTMLElement && before.isConnected) before.focus();
    };
  }, []);

  const onKeyDown = (e: KeyboardEvent) => {
    // The app behind has shortcuts of its own.
    e.stopPropagation();
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const target = e.target as HTMLElement;
    const step = { ArrowLeft: -SEEK_STEP_MS, ArrowRight: SEEK_STEP_MS }[e.key];
    if (e.key === 'Escape') {
      e.preventDefault();
      onClose();
    } else if (step) {
      e.preventDefault();
      player.current?.seek(timeMs.current + step);
    } else if (e.key === ' ' && !target.closest('button, a, input[type="checkbox"]')) {
      e.preventDefault();
      player.current?.toggle();
    } else if (e.key === 'Tab') {
      const stops = [...root.current!.querySelectorAll<HTMLElement>('*')].filter(
        (el) => el.tabIndex >= 0 && !el.matches(':disabled'),
      );
      const edge = e.shiftKey ? stops[0] : stops.at(-1);
      if (target !== edge && !(e.shiftKey && target === root.current)) return;
      e.preventDefault();
      (e.shiftKey ? stops.at(-1) : stops[0])?.focus();
    }
  };

  const entry = entries[at.runId];
  const video = entry && 'video' in entry ? entry.video : null;
  const status = video ? qaRunVideoStatus(video, finished) : null;
  let body: ReactNode;
  if (video?.state === 'ready') {
    body = (
      <Player
        key={at.runId}
        video={video}
        cases={casesOf(at.runId)}
        startCaseId={at.caseId}
        controller={player}
        timeRef={timeMs}
        reload={reload}
      />
    );
  } else if (!entry || status?.kind === 'busy') {
    body = (
      <Message>
        <Loader2 size={14} className="mr-2 inline animate-spin" aria-hidden />
        {status?.text ?? TEXT.loading}
      </Message>
    );
  } else if ('problem' in entry && entry.problem === 'failed') {
    body = (
      <Message>
        {TEXT.loadFailed}{' '}
        <button
          type="button"
          className={smallButton}
          onClick={() => void reload(at.runId).catch(() => {})}
        >
          {TEXT.retry}
        </button>
      </Message>
    );
  } else {
    body = (
      <Message>
        {video
          ? [status?.text ?? TEXT.none, status?.detail].filter(Boolean).join('. ')
          : TEXT.unavailable}
      </Message>
    );
  }

  return createPortal(
    <div
      {...workbenchOverlay}
      className="fixed inset-0 z-[80] flex items-center justify-center bg-black/70 sm:p-4"
      onClick={(e) => {
        e.stopPropagation();
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={root}
        role="dialog"
        aria-modal="true"
        aria-labelledby={headingId}
        tabIndex={-1}
        onKeyDown={onKeyDown}
        data-testid="qa-video-dialog"
        className="flex h-full w-full max-w-[1600px] flex-col overflow-hidden border-gray-700 bg-gray-950 shadow-2xl outline-none sm:h-[92vh] sm:rounded-xl sm:border"
      >
        <header className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-gray-800 px-4 py-2">
          <h2 id={headingId} className="min-w-0 truncate text-sm font-semibold text-gray-100">
            {TEXT.title} · {title}
          </h2>
          {tries.length > 1 ? (
            <div
              role="group"
              aria-label={TEXT.title}
              className="order-last flex w-full gap-1 sm:order-none sm:w-auto"
            >
              {tries.map(({ runId, label }) => (
                <button
                  key={runId}
                  type="button"
                  aria-pressed={runId === at.runId}
                  onClick={() => {
                    if (runId !== at.runId) onTry(runId);
                  }}
                  className={choice(runId === at.runId)}
                >
                  {label}
                </button>
              ))}
            </div>
          ) : null}
          <button
            type="button"
            onClick={onClose}
            aria-label={TEXT.close}
            className="ml-auto rounded p-1 text-gray-400 hover:text-gray-200"
          >
            <X size={16} />
          </button>
        </header>
        {body}
      </div>
    </div>,
    document.body,
  );
}

const choice = (on: boolean) =>
  `rounded px-2 py-0.5 text-xs ${
    on ? 'bg-gray-700 text-gray-100' : 'text-gray-400 hover:bg-gray-800 hover:text-gray-200'
  }`;

function Message({ children }: { children: ReactNode }) {
  return (
    <p
      role="status"
      className="m-auto max-w-lg p-6 text-center text-sm text-gray-300"
      data-testid="qa-video-message"
    >
      {children}
    </p>
  );
}

function readPrefs(): QaRunVideoPrefs {
  try {
    return parseQaRunVideoPrefs(localStorage.getItem(QA_RUN_VIDEO_PREFS_KEY));
  } catch {
    return parseQaRunVideoPrefs(null);
  }
}

const partUrl = (url: string) => `${getServerBase()}${url}`;

function Player({
  video,
  cases,
  startCaseId,
  controller,
  timeRef,
  reload,
}: {
  video: QaRunVideo;
  cases: QaRunVideoCaseItem[];
  startCaseId: string | null;
  controller: { current: QaVideoPlayer | null };
  timeRef: { current: number };
  reload: (runId: string) => Promise<QaRunVideo>;
}) {
  const elements = [useRef<HTMLVideoElement>(null), useRef<HTMLVideoElement>(null)] as const;
  const playButton = useRef<HTMLButtonElement>(null);
  const [prefs, setPrefs] = useState(readPrefs);
  const [caseId, setCaseId] = useState(startCaseId);
  // The controller keeps the video it was made with and asks for new links itself.
  const [first] = useState(video);
  const [startAtMs] = useState(() =>
    startCaseId ? (qaVideoCaseStart(video, startCaseId) ?? 0) : 0,
  );
  const [state, setState] = useState<QaVideoPlayerState | null>(null);
  const [skipped, setSkipped] = useState<string | null>(null);
  const playable = useMemo(
    () => document.createElement('video').canPlayType(VIDEO_TYPE) !== '',
    [],
  );
  const firstPrefs = useRef(prefs);
  const [a, b] = elements;

  useEffect(() => {
    if (!playable || !a.current || !b.current) return undefined;
    const player = createQaVideoPlayer({
      video: first,
      elements: [a.current, b.current],
      prefs: firstPrefs.current,
      startAtMs,
      refresh: () => reload(first.runId),
      resolveUrl: partUrl,
      onChange: setState,
    });
    controller.current = player;
    playButton.current?.focus();
    return () => {
      controller.current = null;
      player.destroy();
      setState(null);
    };
  }, [playable, first, startAtMs, reload, controller, a, b]);

  // Links for downloading can be too old by the time this opens.
  useEffect(() => {
    if (qaRunVideoUrlsExpired(first)) void reload(first.runId).catch(() => {});
  }, [first, reload]);

  const skip = state?.skipped ?? null;
  useEffect(() => {
    if (!skip) return undefined;
    setSkipped(qaVideoSkippedText(skip.ms));
    const timer = setTimeout(() => setSkipped(null), SKIPPED_NOTE_MS);
    return () => clearTimeout(timer);
  }, [skip]);

  const timeMs = state?.timeMs ?? startAtMs;
  timeRef.current = timeMs;
  const current = qaVideoCaseAt(video, timeMs, caseId);
  const playing = state?.playing ?? false;
  const total = formatQaVideoTime(video.durationMs);
  const now = formatQaVideoTime(timeMs);
  const currentTitle = cases.find((c) => c.caseId === current)?.title;

  const change = (patch: Partial<QaRunVideoPrefs>) => {
    const next = { ...prefs, ...patch };
    setPrefs(next);
    controller.current?.setPrefs(next);
    try {
      localStorage.setItem(QA_RUN_VIDEO_PREFS_KEY, JSON.stringify(next));
    } catch {
      /* It still applies to this video. */
    }
  };
  const toggle = () => controller.current?.toggle();
  const percent = (ms: number) => `${(Math.min(ms, video.durationMs) / video.durationMs) * 100}%`;
  const span = (r: { startMs: number; endMs: number }) => ({
    left: percent(r.startMs),
    width: percent(r.endMs - r.startMs),
  });

  return (
    <div className="flex min-h-0 flex-1 flex-col lg:flex-row">
      <div className="flex min-w-0 shrink-0 flex-col lg:min-h-0 lg:flex-1 lg:shrink">
        <div className="relative aspect-video max-h-[55vh] w-full bg-black lg:aspect-auto lg:max-h-none lg:min-h-0 lg:flex-1">
          {playable ? (
            <>
              {elements.map((ref, i) => (
                <video
                  key={i}
                  ref={ref}
                  muted
                  playsInline
                  preload="none"
                  tabIndex={-1}
                  aria-hidden
                  onClick={toggle}
                  data-testid={`qa-video-element-${i}`}
                  className={`absolute inset-0 h-full w-full object-contain ${
                    state?.started && state.slot === i ? '' : 'invisible'
                  }`}
                />
              ))}
              {!playing && !state?.failed ? (
                <button
                  type="button"
                  tabIndex={-1}
                  aria-hidden
                  onClick={toggle}
                  className="absolute inset-0 m-auto flex h-16 w-16 items-center justify-center rounded-full bg-black/60 text-white hover:bg-black/80"
                >
                  <Play size={28} />
                </button>
              ) : null}
              {playing && state?.waiting ? (
                <Loader2
                  size={28}
                  aria-label={TEXT.loading}
                  className="pointer-events-none absolute inset-0 m-auto animate-spin text-white"
                />
              ) : null}
              <p
                role="status"
                className={`pointer-events-none absolute left-1/2 top-3 -translate-x-1/2 whitespace-nowrap rounded bg-black/80 px-2 py-1 text-xs text-white ${
                  skipped ? '' : 'invisible'
                }`}
                data-testid="qa-video-skipped"
              >
                {skipped}
              </p>
            </>
          ) : null}
          {!playable || state?.failed ? (
            <div
              role="alert"
              className="absolute inset-0 m-auto flex h-fit max-w-md flex-col items-center gap-3 p-6 text-center text-sm text-white"
              data-testid="qa-video-problem"
            >
              {playable ? TEXT.loadFailed : TEXT.unsupported}
              {playable ? (
                <button
                  type="button"
                  onClick={toggle}
                  className="rounded border border-white/40 px-2 py-0.5 text-xs hover:bg-white/10"
                >
                  {TEXT.retry}
                </button>
              ) : null}
            </div>
          ) : null}
        </div>

        <div className="space-y-2 px-4 py-2">
          {playable ? (
            <>
              <div className="relative h-5">
                <input
                  type="range"
                  min={0}
                  max={video.durationMs}
                  step={100}
                  value={timeMs}
                  onChange={(e) => controller.current?.seek(Number(e.target.value))}
                  aria-label={TEXT.timeline}
                  aria-valuetext={`${now} / ${total}${currentTitle ? `, ${currentTitle}` : ''}`}
                  className="peer absolute inset-0 z-10 h-full w-full cursor-pointer opacity-0"
                />
                <div
                  aria-hidden
                  className="absolute inset-x-0 top-1.5 h-2 overflow-hidden rounded bg-gray-700 ring-blue-400 peer-focus-visible:ring-2"
                >
                  {cases.flatMap((c) =>
                    (video.cases.find((v) => v.caseId === c.caseId)?.ranges ?? []).map((r) => (
                      <span
                        key={`${c.caseId}-${r.startMs}`}
                        title={c.title}
                        style={span(r)}
                        data-testid="qa-video-marker"
                        className={`absolute inset-y-0 border-l-2 border-gray-950 ${
                          c.caseId === current ? 'bg-blue-400' : 'bg-gray-500'
                        }`}
                      />
                    )),
                  )}
                  {video.pauses.map((p) => (
                    <span
                      key={p.startMs}
                      style={span(p)}
                      className="absolute inset-y-0 bg-black/40"
                    />
                  ))}
                </div>
                <span
                  aria-hidden
                  style={{ left: percent(timeMs) }}
                  className="pointer-events-none absolute top-0.5 h-4 w-1 -translate-x-1/2 rounded bg-gray-100"
                />
              </div>
              <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-xs text-gray-300">
                <button
                  ref={playButton}
                  type="button"
                  onClick={toggle}
                  aria-label={playing ? TEXT.pause : TEXT.play}
                  className="rounded bg-blue-600 p-1.5 text-white hover:bg-blue-500"
                  data-testid="qa-video-play"
                >
                  {playing ? <Pause size={14} aria-hidden /> : <Play size={14} aria-hidden />}
                </button>
                <span className="tabular-nums" data-testid="qa-video-time">
                  {now} / {total}
                </span>
                <span role="group" aria-label={TEXT.speed} className="flex gap-1">
                  {QA_RUN_VIDEO_SPEEDS.map((speed) => (
                    <button
                      key={speed}
                      type="button"
                      aria-pressed={prefs.speed === speed}
                      onClick={() => change({ speed })}
                      className={choice(prefs.speed === speed)}
                    >
                      {speed}x
                    </button>
                  ))}
                </span>
                <label
                  className="flex cursor-pointer items-center gap-1.5"
                  title={TEXT.skipPausesHint}
                >
                  <input
                    type="checkbox"
                    role="switch"
                    checked={prefs.skipPauses}
                    onChange={(e) => change({ skipPauses: e.target.checked })}
                    className="accent-blue-500"
                  />
                  {TEXT.skipPauses}
                </label>
              </div>
            </>
          ) : null}
          {video.reason ? <p className="text-xs text-amber-300">{video.reason}</p> : null}
          <p className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-gray-400">
            {video.parts.length > 1 ? TEXT.severalFiles(video.parts.length) : null}
            {video.parts.map((p, i) => (
              <a
                key={p.index}
                href={partUrl(p.url)}
                download={qaRunVideoFileName(video, i)}
                className="inline-flex items-center gap-1 text-blue-400 hover:text-blue-300"
                data-testid="qa-video-download"
              >
                <Download size={12} aria-hidden />
                {video.parts.length > 1 ? TEXT.file(i + 1) : TEXT.download} (
                {formatInjectedBytes(p.sizeBytes)})
              </a>
            ))}
          </p>
        </div>
      </div>

      {cases.length > 0 ? (
        <section
          aria-label={TEXT.cases}
          className="min-h-0 flex-1 overflow-y-auto border-t border-gray-800 lg:w-80 lg:flex-none lg:border-l lg:border-t-0"
        >
          <ol className="divide-y divide-gray-800">
            {cases.map((c) => {
              const start = qaVideoCaseStart(video, c.caseId);
              return (
                <li key={c.caseId}>
                  <button
                    type="button"
                    disabled={start === null || !playable}
                    aria-current={c.caseId === current ? 'true' : undefined}
                    onClick={(e) => {
                      // After a mouse click, so that space plays from there. From
                      // the keyboard (no clicks counted) the focus stays in the list.
                      if (e.detail > 0) playButton.current?.focus();
                      setCaseId(c.caseId);
                      controller.current?.jumpToCase(c.caseId);
                    }}
                    data-testid="qa-video-case"
                    className={`flex w-full items-start gap-2 px-4 py-2 text-left text-xs ${
                      c.caseId === current ? 'bg-gray-800' : 'enabled:hover:bg-gray-900'
                    }`}
                  >
                    <span className="mt-px">
                      <QaToneIcon tone={c.tone} />
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="block break-words text-gray-200">{c.title}</span>
                      <span className={`block first-letter:uppercase ${QA_TONE_TEXT[c.tone]}`}>
                        {c.result}
                      </span>
                    </span>
                    <span className="shrink-0 tabular-nums text-gray-500">
                      {start === null ? TEXT.notRecorded : formatQaVideoTime(start)}
                    </span>
                  </button>
                </li>
              );
            })}
          </ol>
        </section>
      ) : null}
    </div>
  );
}
