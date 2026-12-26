import { useStatusInteraction } from './useStatusInteraction';
import { useOnDemandReview } from '../../hooks/useOnDemandReview';
import { ON_DEMAND_REVIEW_KIND, onDemandResultSummary } from '@shared/utils/onDemandReview';
import OnDemandReviewBlock from '../OnDemandReviewBlock';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { layout } from '@shared/designTokens';
import type { CodeViewApi, CodeViewSessionRef } from './codeViewModel';
import { useStatusEditor } from './useStatusEditor';
import { workbenchOverlay } from './workbenchOverlay';
import { api as hubApi } from '../../utils/api';
import { useFinalizeRun, describeRunPhase } from '../../hooks/useFinalizeRun';
import ChecksPanel from '../finalize/ChecksPanel';
import {
  SESSION_CONTROL_OPTIONS,
  sessionControlValueForProject,
  finalizeAutomationFromSession,
  finalizeAutomationLabel,
} from '../../utils/finalizeAutomation';

type Session = {
  id: string;
  worktree_branch?: string | null;
  card_id?: string | null;
  session_mode?: string | null;
  ask_mode?: number | boolean;
  finalize_automation?: string | null;
};
export interface StatusBarProps {
  desktop: boolean;
  api: CodeViewApi | null;
  sessionRef: CodeViewSessionRef | null;
  session: Session | null;
  project?: { mode?: string };
  codeActive: boolean;
  engine: string;
  finalizeAction?: ReactNode;
  onOpenCard?: (id: string) => void;
  onError?: (message: string) => void;
}
const buttonClass =
  'h-full px-2 hover:bg-gh-overlay focus-visible:outline focus-visible:outline-1 focus-visible:outline-gh-accent whitespace-nowrap';

/** Mounted below the main flex row, so resizing the 24px bar remeasures the native slot. */
export default function StatusBar(props: StatusBarProps) {
  if (!props.desktop) return null;
  return (
    <footer
      aria-label="Session status"
      className="flex shrink-0 items-center border-t border-gh-borderMuted bg-gh-subtle text-gh-muted text-xs min-w-0"
      style={{ height: layout.statusBar }}
    >
      {props.sessionRef && props.session ? (
        <SessionStatus
          key={JSON.stringify(props.sessionRef)}
          {...props}
          sessionRef={props.sessionRef}
          session={props.session}
        />
      ) : (
        <span className="px-2">Agent Hub</span>
      )}
    </footer>
  );
}
function SessionStatus(
  props: StatusBarProps & { sessionRef: CodeViewSessionRef; session: Session },
) {
  const { api, session } = props;
  // The parent remounts this component for every full session identity.
  const [ref] = useState(props.sessionRef);
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);
  const focusedEditor = useStatusEditor(api, ref, props.codeActive);
  const interaction = useStatusInteraction(focusedEditor);
  const editor = props.codeActive ? interaction.editor : null;
  const { run, status, phase, loadError } = useFinalizeRun({ sessionId: ref.sessionId });
  const {
    review,
    running: reviewing,
    cancel: cancelReview,
  } = useOnDemandReview(ref.sessionId, true);
  const [git, setGit] = useState<{ branch: string | null; commitsAhead: number | null } | null>(
    null,
  );
  const [automation, setAutomation] = useState<{ source: string; stopping: boolean } | null>(null);
  const [details, setDetails] = useState(false);
  const detailsRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    let live = true;
    let busy = false;
    const poll = async () => {
      if (busy) return;
      busy = true;
      try {
        const data = await hubApi.getSessionWorktreeChanges(ref.sessionId);
        if (live)
          setGit({
            branch: typeof data.branch === 'string' ? data.branch : null,
            commitsAhead: typeof data.commitsAhead === 'number' ? data.commitsAhead : null,
          });
      } catch {
        if (live) setGit(null);
      } finally {
        busy = false;
      }
    };
    void poll();
    const timer = setInterval(() => void poll(), 5000);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, [ref.sessionId]);
  useEffect(() => {
    if (!api?.automation) return;
    let live = true;
    let busy = false;
    const poll = async () => {
      if (busy) return;
      busy = true;
      try {
        const result = await api.automation!({ ...ref });
        if (live) setAutomation(result.ok ? result.state : null);
      } catch {
        if (live) setAutomation(null);
      } finally {
        busy = false;
      }
    };
    void poll();
    const timer = setInterval(() => void poll(), 1000);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, [api, ref]);
  useEffect(() => {
    if (!details) return;
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setDetails(false);
        triggerRef.current?.focus();
      }
    };
    const outside = (e: MouseEvent) => {
      if (
        !detailsRef.current?.contains(e.target as Node) &&
        !triggerRef.current?.contains(e.target as Node)
      )
        setDetails(false);
    };
    document.addEventListener('keydown', key);
    document.addEventListener('mousedown', outside);
    return () => {
      document.removeEventListener('keydown', key);
      document.removeEventListener('mousedown', outside);
    };
  }, [details]);
  const action = async (
    name: 'language' | 'indentation' | 'problems' | 'toggleTab' | 'tabOptions',
  ) => {
    try {
      const reply = await api?.files?.({ ...ref, op: 'statusAction', action: name });
      if (live.current && reply && !reply.ok) props.onError?.(reply.error);
    } catch (err) {
      if (live.current) props.onError?.(err instanceof Error ? err.message : String(err));
    }
  };
  const modeValue = sessionControlValueForProject(props.project, {
    sessionMode: session.session_mode ?? undefined,
    askMode: !!session.ask_mode,
    automation: finalizeAutomationFromSession(session),
  });
  const mode =
    SESSION_CONTROL_OPTIONS.find((option) => option.value === modeValue)?.label ??
    finalizeAutomationLabel(modeValue);
  const engine =
    (
      {
        'claude-code': 'Claude',
        'codex-cli': 'Codex',
        'cursor-agent': 'Cursor',
        'gemini-cli': 'Gemini',
        'grok-cli': 'Grok',
      } as Record<string, string>
    )[props.engine] ?? props.engine;
  const ship = loadError
    ? 'Finalize unavailable'
    : run
      ? `Finalize: ${describeRunPhase(status, phase, run.phase_detail)}`
      : 'Finalize';
  const reviewText = review
    ? reviewing
      ? 'Review running'
      : `Review: ${onDemandResultSummary(review)}`
    : null;
  const branch = git?.branch ?? session.worktree_branch;
  return (
    <>
      <div className="flex items-center h-full min-w-0 flex-1 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
        {branch && (
          <span className="px-2 truncate" title={branch}>
            ⎇ {branch}
          </span>
        )}
        {git?.commitsAhead != null && (
          <span
            className="pr-2 whitespace-nowrap"
            title="Commits ahead of upstream, or the default branch when no upstream exists"
          >
            ↑{git.commitsAhead}
          </span>
        )}
        {session.card_id && (
          <button
            className={buttonClass}
            onClick={() => props.onOpenCard?.(session.card_id!)}
            title="Open linked card"
          >
            Card {session.card_id.slice(0, 8)}
          </button>
        )}
        <button
          ref={triggerRef}
          className={buttonClass}
          onClick={() => setDetails((v) => !v)}
          aria-expanded={details}
          aria-label="Ship details"
          title={[reviewText, ship].filter(Boolean).join(' · ')}
        >
          {reviewText ? `${reviewText} · ${ship}` : ship}
        </button>
        {automation && (
          <button
            className={`${buttonClass} text-gh-attention`}
            title="Automated turn running on this machine. Click to stop."
            disabled={automation.stopping}
            onClick={() => {
              void api
                ?.automation?.({ ...ref, stop: true })
                .then((reply) => {
                  if (!live.current) return;
                  if (!reply.ok) props.onError?.(reply.error);
                  else setAutomation(reply.state);
                })
                .catch((err) => {
                  if (live.current) props.onError?.(String(err));
                });
            }}
          >
            {automation.stopping
              ? 'Stopping automation'
              : `${automation.source} running on this machine`}
          </button>
        )}
      </div>
      <div className="flex items-center h-full shrink-0">
        {editor && (
          <div
            className="flex items-center h-full"
            data-testid="editor-status"
            onPointerDownCapture={interaction.onPointerDown}
            onMouseDown={(e) => e.preventDefault()}
          >
            <span className="px-2 whitespace-nowrap">
              Ln {editor.line}, Col {editor.column}
              {editor.selectionSize ? ` (${editor.selectionSize} selected)` : ''}
            </span>
            <button
              className={buttonClass}
              onClick={() => void action('language')}
              title="Change language mode"
            >
              {editor.language}
            </button>
            {editor.indentation && (
              <button
                className={buttonClass}
                onClick={() => void action('indentation')}
                title="Change indentation"
              >
                {editor.indentation.insertSpaces ? 'Spaces' : 'Tab size'}:{' '}
                {editor.indentation.tabSize}
              </button>
            )}
            <button
              className={buttonClass}
              onClick={() => void action('problems')}
              title="Open Problems"
            >
              Problems {editor.problems}
            </button>
            {editor.tabCompletion && (
              <>
                <button
                  className={buttonClass}
                  onClick={() => void action('toggleTab')}
                  title={editor.tabCompletion.tooltip}
                  aria-label="Toggle Tab completion"
                  aria-pressed={editor.tabCompletion.enabled}
                >
                  {editor.tabCompletion.text === 'Tab'
                    ? `Tab: ${editor.tabCompletion.enabled ? 'on' : 'off'}`
                    : editor.tabCompletion.text}
                </button>
                <button
                  className={buttonClass}
                  onClick={() => void action('tabOptions')}
                  aria-label="Tab completion options"
                >
                  ⋯
                </button>
              </>
            )}
          </div>
        )}
        <span className="px-2 whitespace-nowrap">
          {engine} · {mode}
        </span>
      </div>
      {details && (
        <div
          {...workbenchOverlay}
          ref={detailsRef}
          role="dialog"
          aria-label="Ship details"
          className="fixed bottom-7 left-2 z-50 w-[580px] max-w-[calc(100vw-1rem)] max-h-[70vh] overflow-auto rounded-md border border-gh-border bg-gh-subtle p-3 text-gh-fg shadow-xl"
        >
          <div className="flex items-center justify-between mb-2">
            <strong>Review, checks and Finalize</strong>
            <button onClick={() => setDetails(false)} aria-label="Close ship details">
              ×
            </button>
          </div>
          {props.finalizeAction}
          {review && (
            <OnDemandReviewBlock message={{ metadata: { kind: ON_DEMAND_REVIEW_KIND, review } }} />
          )}
          {reviewing && (
            <button
              className="py-2 text-gh-attention"
              onClick={() => {
                void cancelReview().catch((err) => {
                  if (live.current) props.onError?.(String(err));
                });
              }}
            >
              Cancel review
            </button>
          )}
          {!run && <p className="py-2">{loadError || 'No Finalize run yet.'}</p>}
          <ChecksPanel sessionId={ref.sessionId} projectId={ref.projectId} />
        </div>
      )}
    </>
  );
}
