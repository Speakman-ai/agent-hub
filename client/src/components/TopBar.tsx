import { workbenchOverlay } from './codeview/workbenchOverlay';
import { useState, useRef, useEffect } from 'react';
import DesktopSessionTitleBar from './codeview/DesktopSessionTitleBar';
import RemoteLinkBadge from './RemoteLinkBadge';
import { desktopRunOfflineReason, runsOnLabel } from '@shared/utils/desktopRunSession';
import {
  runnerBranchLabel,
  runnerBranchTitle,
  runnerWorkspaceLabel,
} from '@shared/utils/desktopRunWorkspace';
import HubChatBacklinks from './HubChatBacklinks';
import {
  formatSessionExport,
  copyToClipboard,
  buildNoteTitle,
  saveConversationAsNote,
} from '../utils/export';
import { CodeXml, GitBranch, Laptop, Radio } from 'lucide-react';
import {
  codeModeAvailable,
  codeModeElsewhereReason,
  isDesktopLocalUi,
  openCodeMode,
} from '../utils/codeMode';
import { getAuthRecord } from '../utils/auth';
import OnDemandReviewButton from './OnDemandReviewButton';
import SessionMoveButton from './SessionMoveButton';
import { api } from '../utils/api';
import { computerToolResetLabel, computerToolSourceLabel } from '@shared/utils/computerTool';
import SessionStateIcon from './SessionStateIcon';
import { watchIndicatorLabel, watchIndicatorTitle } from '../utils/backgroundShells';

function truncateSessionId(id: any, tailLen: any = 8) {
  if (!id || id.length <= tailLen) return id;
  return `…${id.slice(-tailLen)}`;
}

const ENGINE_OPTIONS = [
  { id: 'claude-code', label: 'Claude Code', color: '#8B5CF6' },
  { id: 'cursor-agent', label: 'Cursor Agent', color: '#10B981' },
  // OpenAI Codex CLI — green brand color (#10A37F) per openai.com. See
  // server/routes/codex-auth.ts + server/config.ts for the auth + model contract.
  { id: 'codex-cli', label: 'Codex', color: '#10A37F' },
  // xAI Grok Build CLI — host-key authed (XAI_API_KEY) like Gemini. See
  // server/engine-availability.ts + the grok branches in server/chat.ts.
  { id: 'grok-cli', label: 'Grok', color: '#1D9BF0' },
  // Meta Muse Code CLI. Per-user Meta login; see server/muse-cli.ts.
  { id: 'muse-code', label: 'Muse', color: '#0866FF' },
];

const MODEL_LABELS = {
  'claude-opus-5-5': { label: 'Opus 5.5', short: 'Opus 5.5' },
  'claude-fable-5-2': { label: 'Fable 5.2', short: 'Fable' },
  'claude-sonnet-5-5': { label: 'Sonnet 5.5', short: 'Sonnet 5.5' },
  // Retired from selection but retained so historical sessions/crons still
  // render a clean label instead of a title-cased id.
  'claude-opus-5': { label: 'Opus 5', short: 'Opus' },
  'claude-fable-5-1': { label: 'Fable 5.1', short: 'Fable' },
  'claude-fable-5': { label: 'Fable 5', short: 'Fable' },
  'claude-opus-4-8': { label: 'Opus 4.8', short: 'Opus 4.8' },
  'claude-opus-4-7': { label: 'Opus 4.7', short: 'Opus 4.7' },
  'claude-opus-4-6': { label: 'Opus 4.6', short: 'Opus 4.6' },
  'claude-sonnet-5': { label: 'Sonnet 5', short: 'Sonnet 5' },
  'claude-sonnet-4-6': { label: 'Sonnet 4.6', short: 'Sonnet 4.6' },
  'composer-2.5': { label: 'Composer 2.5', short: 'Composer 2.5' },
  'grok-4.7-high': { label: 'Grok 4.7', short: 'Grok 4.7' },
  'grok-4.7-high-fast': { label: 'Grok 4.7 Fast', short: '4.7 Fast' },
  'cursor-grok-4.6-high': { label: 'Cursor Grok 4.6', short: 'Grok 4.6' },
  'cursor-grok-4.5-high': { label: 'Cursor Grok 4.5', short: 'Grok 4.5' },
  // gpt-5.x ids are retired from selection (rejected under ChatGPT OAuth);
  // labels retained so historical sessions render cleanly.
  'gpt-5.3-codex': { label: 'GPT-5.3 Codex', short: '5.3 Codex' },
  'gpt-5.6': { label: 'GPT-5.6', short: '5.6' },
  // Offered when the account's Codex models cache lists no known model.
  'codex-default': { label: 'Codex default', short: 'Default' },
  'gpt-6.2-astra': { label: 'GPT-6.2 Astra', short: '6.2 Astra' },
  'gpt-6.2-sol': { label: 'GPT-6.2 Sol', short: '6.2 Sol' },
  'gpt-6.1-sol': { label: 'GPT-6.1 Sol', short: '6.1 Sol' },
  'gpt-6.1-terra': { label: 'GPT-6.1 Terra', short: '6.1 Terra' },
  'gpt-6-sol': { label: 'GPT-6 Sol', short: '6 Sol' },
  'gpt-6-luna': { label: 'GPT-6 Luna', short: '6 Luna' },
  'gpt-6-astra': { label: 'GPT-6 Astra', short: 'Astra' },
  'gpt-5.6-sol': { label: 'GPT-5.6 Sol', short: '5.6 Sol' },
  'gpt-5.6-terra': { label: 'GPT-5.6 Terra', short: '5.6 Terra' },
  'gpt-5.6-luna': { label: 'GPT-5.6 Luna', short: '5.6 Luna' },
  'gpt-5.5': { label: 'GPT-5.5', short: '5.5' },
  'gpt-5.4': { label: 'GPT-5.4', short: '5.4' },
  'gpt-5.4-mini': { label: 'GPT-5.4 Mini', short: '5.4 Mini' },
  'gpt-5.2': { label: 'GPT-5.2', short: '5.2' },
  'grok-4.7': { label: 'Grok 4.7', short: '4.7' },
  'muse-spark-1.3': { label: 'Muse Spark 1.3', short: 'Spark 1.3' },
  'muse-spark-1.2': { label: 'Muse Spark 1.2', short: 'Spark 1.2' },
  'muse-spark-1.1': { label: 'Muse Spark 1.1', short: 'Spark 1.1' },
  'grok-4.7-build-fast': { label: 'Grok 4.7 Fast', short: '4.7 Fast' },
  'grok-4.6': { label: 'Grok 4.6', short: '4.6' },
  'grok-4.5': { label: 'Grok 4.5', short: '4.5' },
  'grok-build': { label: 'Grok Build', short: 'Build' },
  'grok-composer-2.5-fast': { label: 'Composer 2.5 Fast', short: 'Composer' },
  'grok-build-0.1': { label: 'Grok Build', short: 'Build' },
} as Record<string, any>;

function modelDisplay(id: any) {
  if (MODEL_LABELS[id]) return { id, ...MODEL_LABELS[id] };
  const label = String(id || '')
    .replace(/-/g, ' ')
    .replace(/\b\w/g, (c: any) => c.toUpperCase());
  return { id, label: label || 'Unknown model', short: label || 'Unknown' };
}

// A session keeps running on its stored model even after that id is removed
// from the picker, so label it by the real model instead of the first option.
export function currentModelDisplay(engineModels: any[], sessionModel: any) {
  return (
    engineModels.find((m: any) => m.id === sessionModel) ||
    (sessionModel ? modelDisplay(sessionModel) : engineModels[0]) ||
    modelDisplay('unknown-model')
  );
}

function fallbackModelsForEngine(engine: any) {
  if (engine === 'cursor-agent')
    return [
      'grok-4.7-high',
      'grok-4.7-high-fast',
      'cursor-grok-4.6-high',
      'composer-2.5',
      'cursor-grok-4.5-high',
    ];
  if (engine === 'codex-cli') return ['gpt-6-astra', 'gpt-6-sol', 'gpt-6-luna'];
  if (engine === 'grok-cli')
    return [
      'grok-4.7',
      'grok-4.7-build-fast',
      'grok-4.6',
      'grok-4.5',
      'grok-build',
      'grok-composer-2.5-fast',
    ];
  if (engine === 'muse-code') return ['muse-spark-1.3', 'muse-spark-1.2', 'muse-spark-1.1'];
  return ['claude-opus-5-5', 'claude-fable-5-2', 'claude-sonnet-5-5'];
}

export default function TopBar(props: any) {
  if (
    window.electronAPI?.isElectron &&
    props.activeSessionId &&
    props.desktopTitleBar &&
    !props.simple
  ) {
    // Extra menu content (the session summary cards) sits under the header actions.
    const { menuExtras = null, ...desktopTitleBar } = props.desktopTitleBar;
    return (
      <DesktopSessionTitleBar
        key={props.activeSessionId}
        {...desktopTitleBar}
        session={props.desktopRunSession}
        projectId={props.projectId}
        viewToggle={props.viewToggle}
        showToast={props.showToast}
        reviewAction={
          props.showOnDemandReview !== false ? (
            <OnDemandReviewButton
              session={props.desktopRunSession}
              currentUserId={getAuthRecord()?.user?.id ?? null}
              showToast={props.showToast}
            />
          ) : null
        }
      >
        <SessionHeaderActions {...props} overflow viewToggle={null} showOnDemandReview={false} />
        {menuExtras}
      </DesktopSessionTitleBar>
    );
  }
  return <SessionHeaderActions {...props} />;
}

function SessionHeaderActions({
  agent,
  accentColor,
  onNewSession,
  onToggleSidebar,
  sessionEngine,
  onEngineChange,
  sessionModel,
  onModelChange,
  sessionReasoningEffort,
  onReasoningEffortChange,
  computerToolOn = false,
  computerToolSetting,
  onComputerToolChange,
  modelConfig,
  messages,
  activeSessionId,
  activeSessionState,
  activeSessionPollerNextRunAt,
  /**
   * Watch-loop indicator for the active session, or null when nothing is
   * running. Signals that an idle session is waiting on background work and
   * will resume by itself — otherwise it just looks stalled.
   */
  backgroundShellWatch,
  projectId,
  /** Remote Hub link of the session's local project, when it has one. */
  remoteLink = null,
  /** The active session is a linked project's local session (desktop app). */
  localLinkedSession = false,
  desktopRunSession = null,
  /** False in the Code mode panel, whose header carries its own Review action. */
  showOnDemandReview = true,
  /** Desktop app: the Chat / Code switch, shown in place of the Code mode window action. */
  viewToggle = null,
  showToast,
  onOpenForward,
  canForward,
  /** Messaging-style shell: keep engine and model, drop the Hub chrome. */
  simple = false,
  overflow = false,
}: any) {
  const [modelOpen, setModelOpen] = useState(false);
  const [engineOpen, setEngineOpen] = useState(false);
  const [reasoningOpen, setReasoningOpen] = useState(false);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [exportOpen, setExportOpen] = useState(false);
  const [exportState, setExportState] = useState<any>(null); // null | 'summarizing' | 'copied' | 'saving' | 'saved'
  const modelRef = useRef<any>(null);
  const engineRef = useRef<any>(null);
  const reasoningRef = useRef<any>(null);
  const exportRef = useRef<any>(null);
  // Codex "thinking" level control. High (default) → model_reasoning_effort=high;
  // Pro → xhigh. Only shown for the codex-cli engine.
  const isCodex = sessionEngine === 'codex-cli';
  const reasoningPreset = sessionReasoningEffort === 'pro' ? 'pro' : 'high';
  const REASONING_OPTIONS = [
    { id: 'high', label: 'High', desc: 'Default reasoning effort' },
    { id: 'pro', label: 'Pro', desc: 'Maximum reasoning (xhigh)' },
  ];
  const filteredEngineOptions = modelConfig?.engineValidModels
    ? ENGINE_OPTIONS.filter((e: any) => (modelConfig.engineValidModels[e.id]?.length ?? 0) > 0)
    : ENGINE_OPTIONS;
  const engineOptions = filteredEngineOptions.length > 0 ? filteredEngineOptions : ENGINE_OPTIONS;
  const currentEngine = engineOptions.find((e: any) => e.id === sessionEngine) || engineOptions[0];
  const engineModelIds = modelConfig?.engineValidModels
    ? modelConfig.engineValidModels[sessionEngine] || []
    : fallbackModelsForEngine(sessionEngine);
  const engineModels = engineModelIds.map((id: any) => modelDisplay(id));
  const currentModel = currentModelDisplay(engineModels, sessionModel);
  const copyActiveSessionId = async () => {
    if (!activeSessionId) return;
    const ok = await copyToClipboard(activeSessionId);
    showToast?.(
      ok ? `Copied session id ${activeSessionId}` : 'Could not copy session id',
      ok ? 'success' : 'error',
    );
  };

  // Close dropdowns on outside click
  useEffect(() => {
    const handler = (e: any) => {
      if (modelRef.current && !modelRef.current.contains(e.target)) {
        setModelOpen(false);
      }
      if (engineRef.current && !engineRef.current.contains(e.target)) {
        setEngineOpen(false);
      }
      if (reasoningRef.current && !reasoningRef.current.contains(e.target)) {
        setReasoningOpen(false);
      }
      if (exportRef.current && !exportRef.current.contains(e.target)) {
        setExportOpen(false);
      }
    };
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, []);

  const headerAccent = accentColor || agent?.color || '#6366f1';

  return (
    <div
      className={`flex items-center justify-between electron-no-drag ${
        overflow
          ? 'desktop-session-actions flex-col items-stretch gap-3 p-3'
          : simple
            ? 'px-3 md:px-4 py-2 border-b border-white/10 bg-gray-950'
            : 'px-3 md:px-6 py-2 md:py-3 border-b-2 border-gray-800 bg-gray-900/50'
      }`}
      style={simple || overflow ? undefined : { borderBottomColor: headerAccent }}
    >
      <div className={overflow ? 'flex flex-wrap items-center gap-3' : 'flex items-center gap-3'}>
        {/* Mobile sidebar toggle; the app top bar carries its own in the Hub shell. */}
        {onToggleSidebar && (
          <button
            onClick={onToggleSidebar}
            aria-label="Open sidebar"
            className={`${overflow ? '' : 'md:hidden'} text-gray-400 hover:text-white p-2 min-w-[44px] min-h-[44px] flex items-center justify-center`}
          >
            <svg
              xmlns="http://www.w3.org/2000/svg"
              className="h-6 w-6"
              fill="none"
              viewBox="0 0 24 24"
              stroke="currentColor"
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth={2}
                d="M4 6h16M4 12h16M4 18h16"
              />
            </svg>
          </button>
        )}
        {agent && (
          <>
            <span
              className={`${simple ? 'w-8 h-8' : 'w-3 h-3'} rounded-full flex-shrink-0`}
              style={{ backgroundColor: headerAccent }}
            />
            {activeSessionId && (
              <SessionStateIcon
                state={activeSessionState}
                size={14}
                testId="topbar-session-state-icon"
                pollerNextRunAt={activeSessionPollerNextRunAt}
              />
            )}
            {backgroundShellWatch && (
              <span
                className={`flex flex-shrink-0 items-center gap-1 rounded-md border px-1.5 py-0.5 text-[10px] ${
                  backgroundShellWatch.watching > 0
                    ? 'border-amber-800/60 bg-amber-950/30 text-amber-300'
                    : 'border-gray-700 bg-gray-800 text-gray-400'
                }`}
                title={watchIndicatorTitle(backgroundShellWatch)}
                data-testid="topbar-background-shell-watch"
              >
                <Radio
                  size={10}
                  className={backgroundShellWatch.watching > 0 ? 'animate-pulse' : ''}
                />
                {watchIndicatorLabel(backgroundShellWatch)}
              </span>
            )}
            <div className="min-w-0">
              <div
                className={
                  overflow
                    ? 'flex flex-wrap items-center gap-2 min-w-0'
                    : 'flex items-center gap-2 min-w-0'
                }
              >
                <h2 className="font-semibold truncate">{agent.name}</h2>
                {activeSessionId && !simple && (
                  <button
                    type="button"
                    onClick={copyActiveSessionId}
                    className="hidden sm:inline-flex flex-shrink min-w-0 max-w-[7rem] items-center rounded-md border border-gray-700 bg-gray-800 px-2 py-0.5 font-mono text-[11px] text-gray-300 hover:border-gray-600 hover:bg-gray-700 hover:text-white sm:max-w-[18rem]"
                    title={`Copy session id: ${activeSessionId}`}
                    aria-label={`Copy session id ${activeSessionId}`}
                    data-testid="topbar-session-id"
                  >
                    <span className="mr-1 text-gray-500">Session</span>
                    <span className="truncate">{truncateSessionId(activeSessionId)}</span>
                  </button>
                )}
                {activeSessionId && !simple && (
                  <HubChatBacklinks kind="session" targetId={activeSessionId} variant="menu" />
                )}
                {!simple && <RemoteLinkBadge link={remoteLink} localSession={localLinkedSession} />}
                {!simple && runsOnLabel(desktopRunSession) && (
                  <span
                    className={`hidden sm:inline-flex flex-shrink min-w-0 max-w-[16rem] items-center gap-1 rounded-md border px-2 py-0.5 text-[11px] ${
                      desktopRunOfflineReason(desktopRunSession)
                        ? 'border-amber-800 bg-amber-950/40 text-amber-300'
                        : 'border-gray-700 bg-gray-800 text-gray-300'
                    }`}
                    title={
                      desktopRunOfflineReason(desktopRunSession) ??
                      runsOnLabel(desktopRunSession) ??
                      undefined
                    }
                    data-testid="topbar-runs-on"
                  >
                    <Laptop size={11} className="flex-shrink-0" />
                    <span className="truncate">
                      {desktopRunOfflineReason(desktopRunSession) ?? runsOnLabel(desktopRunSession)}
                    </span>
                  </span>
                )}
                {!simple && runnerBranchLabel(desktopRunSession) && (
                  <span
                    className="hidden sm:inline-flex flex-shrink min-w-0 max-w-[24rem] items-center gap-1 rounded-md border border-gray-700 bg-gray-800 px-2 py-0.5 font-mono text-[11px] text-gray-300"
                    title={runnerBranchTitle(desktopRunSession) ?? undefined}
                    data-testid="topbar-runner-branch"
                  >
                    <GitBranch size={11} className="flex-shrink-0" />
                    <span className="truncate">{runnerWorkspaceLabel(desktopRunSession)}</span>
                  </span>
                )}
                {!simple && viewToggle}
                {!simple && !overflow && !viewToggle && codeModeAvailable(desktopRunSession) && (
                  <button
                    type="button"
                    onClick={async () => {
                      const error = await openCodeMode(desktopRunSession, projectId);
                      if (error) showToast?.(error, 'error');
                    }}
                    className="hidden sm:inline-flex flex-shrink-0 items-center gap-1 rounded-md border border-gray-700 bg-gray-800 px-2 py-0.5 text-[11px] text-gray-300 hover:border-gray-600 hover:bg-gray-700 hover:text-white"
                    title="Open this session's worktree in the code editor"
                    data-testid="topbar-open-code-mode"
                  >
                    <CodeXml size={11} className="flex-shrink-0" />
                    Open in Code mode
                  </button>
                )}
                {!simple && !overflow && codeModeElsewhereReason(desktopRunSession) && (
                  <button
                    type="button"
                    disabled
                    className="hidden sm:inline-flex flex-shrink-0 items-center gap-1 rounded-md border border-gray-800 bg-gray-900 px-2 py-0.5 text-[11px] text-gray-500 cursor-not-allowed"
                    title="Its worktree is on the machine that runs this session"
                    data-testid="topbar-code-mode-elsewhere"
                  >
                    <CodeXml size={11} className="flex-shrink-0" />
                    Code mode: {codeModeElsewhereReason(desktopRunSession)}
                  </button>
                )}
                {!simple && activeSessionId && (
                  <span className="hidden sm:inline-flex">
                    <SessionMoveButton
                      session={desktopRunSession}
                      projectId={projectId}
                      currentUserId={getAuthRecord()?.user?.id ?? null}
                      available={!isDesktopLocalUi() || !!remoteLink?.gateway}
                      showToast={showToast}
                    />
                  </span>
                )}
                {!simple && showOnDemandReview && (
                  <span className="hidden sm:inline-flex">
                    <OnDemandReviewButton
                      session={desktopRunSession}
                      currentUserId={getAuthRecord()?.user?.id ?? null}
                      showToast={showToast}
                    />
                  </span>
                )}
              </div>
            </div>
          </>
        )}
      </div>
      <div
        className={
          overflow ? 'flex flex-wrap items-center gap-2' : 'flex items-center gap-1.5 md:gap-3'
        }
      >
        {/* Desktop: Engine Selector */}
        {agent && (
          <div className="hidden sm:flex items-center gap-1.5" ref={engineRef}>
            <div className="relative">
              <button
                onClick={() => setEngineOpen((v: any) => !v)}
                className="flex items-center gap-1.5 text-xs px-2.5 py-1.5 rounded-lg bg-gray-800 hover:bg-gray-700 transition-colors border border-gray-700"
                title={`Engine: ${currentEngine.label}`}
                aria-label="Select engine"
              >
                <span
                  className="w-2.5 h-2.5 rounded-full"
                  style={{ backgroundColor: currentEngine.color }}
                />
                <span className="text-gray-300">{currentEngine.label}</span>
                <svg
                  xmlns="http://www.w3.org/2000/svg"
                  className={`h-3 w-3 text-gray-500 transition-transform ${engineOpen ? 'rotate-180' : ''}`}
                  viewBox="0 0 20 20"
                  fill="currentColor"
                >
                  <path
                    fillRule="evenodd"
                    d="M5.293 7.293a1 1 0 011.414 0L10 11.586l4.293-4.293a1 1 0 111.414 1.414l-5 5a1 1 0 01-1.414 0l-5-5a1 1 0 010-1.414z"
                    clipRule="evenodd"
                  />
                </svg>
              </button>
              {engineOpen && (
                <div
                  {...workbenchOverlay}
                  className="absolute right-0 top-full mt-1 bg-gray-800 border border-gray-700 rounded-lg shadow-xl z-50 min-w-[180px] py-1"
                >
                  {engineOptions.map((e: any) => (
                    <button
                      key={e.id}
                      onClick={() => {
                        onEngineChange(e.id);
                        setEngineOpen(false);
                      }}
                      className={`w-full text-left px-3 py-2.5 text-sm hover:bg-gray-700 transition-colors flex items-center justify-between min-h-[44px] ${
                        e.id === sessionEngine ? 'text-white' : 'text-gray-400'
                      }`}
                    >
                      <span className="flex items-center gap-2">
                        <span
                          className="w-2.5 h-2.5 rounded-full"
                          style={{ backgroundColor: e.color }}
                        />
                        {e.label}
                      </span>
                      {e.id === sessionEngine && (
                        <span className="text-emerald-400 text-xs">✓</span>
                      )}
                    </button>
                  ))}
                </div>
              )}
            </div>
          </div>
        )}

        {/* Desktop: Model Selector */}
        {agent && (
          <div className="hidden sm:flex items-center gap-1.5" ref={modelRef}>
            <div className="relative">
              <button
                onClick={() => setModelOpen((v: any) => !v)}
                className="flex items-center gap-1.5 text-xs px-2.5 py-1.5 rounded-lg bg-gray-800 hover:bg-gray-700 transition-colors border border-gray-700"
                title={`Model: ${currentModel.label}`}
              >
                <span className="text-gray-300">{currentModel.short}</span>
                <svg
                  xmlns="http://www.w3.org/2000/svg"
                  className={`h-3 w-3 text-gray-500 transition-transform ${modelOpen ? 'rotate-180' : ''}`}
                  viewBox="0 0 20 20"
                  fill="currentColor"
                >
                  <path
                    fillRule="evenodd"
                    d="M5.293 7.293a1 1 0 011.414 0L10 11.586l4.293-4.293a1 1 0 111.414 1.414l-5 5a1 1 0 01-1.414 0l-5-5a1 1 0 010-1.414z"
                    clipRule="evenodd"
                  />
                </svg>
              </button>
              {modelOpen && (
                <div
                  {...workbenchOverlay}
                  className="absolute right-0 top-full mt-1 bg-gray-800 border border-gray-700 rounded-lg shadow-xl z-50 min-w-[180px] py-1"
                >
                  {engineModels.map((m: any) => (
                    <button
                      key={m.id}
                      onClick={() => {
                        onModelChange(m.id);
                        setModelOpen(false);
                      }}
                      className={`w-full text-left px-3 py-2.5 text-sm hover:bg-gray-700 transition-colors flex items-center justify-between min-h-[44px] ${
                        m.id === sessionModel ? 'text-white' : 'text-gray-400'
                      }`}
                    >
                      <span>{m.label}</span>
                      {m.id === sessionModel && <span className="text-emerald-400 text-xs">✓</span>}
                    </button>
                  ))}
                </div>
              )}
            </div>
          </div>
        )}

        {/* Desktop: Codex reasoning ("thinking") level — High (default) / Pro (xhigh) */}
        {agent && isCodex && onReasoningEffortChange && (
          <div className="hidden sm:flex items-center gap-1.5" ref={reasoningRef}>
            <div className="relative">
              <button
                onClick={() => setReasoningOpen((v: any) => !v)}
                className="flex items-center gap-1.5 text-xs px-2.5 py-1.5 rounded-lg bg-gray-800 hover:bg-gray-700 transition-colors border border-gray-700"
                title={`Reasoning effort: ${reasoningPreset === 'pro' ? 'Pro (xhigh)' : 'High'}`}
                aria-label="Select reasoning effort"
              >
                <span className="text-gray-500">Think</span>
                <span className="text-gray-300">{reasoningPreset === 'pro' ? 'Pro' : 'High'}</span>
                <svg
                  xmlns="http://www.w3.org/2000/svg"
                  className={`h-3 w-3 text-gray-500 transition-transform ${reasoningOpen ? 'rotate-180' : ''}`}
                  viewBox="0 0 20 20"
                  fill="currentColor"
                >
                  <path
                    fillRule="evenodd"
                    d="M5.293 7.293a1 1 0 011.414 0L10 11.586l4.293-4.293a1 1 0 111.414 1.414l-5 5a1 1 0 01-1.414 0l-5-5a1 1 0 010-1.414z"
                    clipRule="evenodd"
                  />
                </svg>
              </button>
              {reasoningOpen && (
                <div
                  {...workbenchOverlay}
                  className="absolute right-0 top-full mt-1 bg-gray-800 border border-gray-700 rounded-lg shadow-xl z-50 min-w-[200px] py-1"
                >
                  {REASONING_OPTIONS.map((o: any) => (
                    <button
                      key={o.id}
                      onClick={() => {
                        onReasoningEffortChange(o.id);
                        setReasoningOpen(false);
                      }}
                      className={`w-full text-left px-3 py-2.5 text-sm hover:bg-gray-700 transition-colors flex items-center justify-between min-h-[44px] ${
                        o.id === reasoningPreset ? 'text-white' : 'text-gray-400'
                      }`}
                    >
                      <span className="flex flex-col">
                        <span>{o.label}</span>
                        <span className="text-[11px] text-gray-500">{o.desc}</span>
                      </span>
                      {o.id === reasoningPreset && (
                        <span className="text-emerald-400 text-xs">✓</span>
                      )}
                    </button>
                  ))}
                </div>
              )}
            </div>
          </div>
        )}

        {/* Per-session computer tool switch (off unless this session or the agent turns it on) */}
        {agent && onComputerToolChange && !simple && (
          <button
            type="button"
            data-testid="session-computer-tool-toggle"
            aria-pressed={computerToolOn}
            onClick={() => onComputerToolChange(!computerToolOn)}
            title={`${
              computerToolOn
                ? 'Computer tool is on for this session: the agent can drive its Linux desktop'
                : 'Computer tool is off for this session'
            }${computerToolSetting ? ` (${computerToolSourceLabel(computerToolSetting).toLowerCase()})` : ''}`}
            className={`hidden sm:flex items-center gap-1.5 text-xs px-2.5 py-1.5 rounded-lg border transition-colors ${
              computerToolOn
                ? 'bg-emerald-900/40 border-emerald-700 text-emerald-300 hover:bg-emerald-900/60'
                : 'bg-gray-800 border-gray-700 text-gray-400 hover:bg-gray-700'
            }`}
          >
            <span className="text-gray-500">Computer</span>
            <span>{computerToolOn ? 'On' : 'Off'}</span>
            {computerToolSetting && (
              <span className="text-gray-500" data-testid="session-computer-tool-source">
                · {computerToolSetting.overridden ? 'this chat' : 'default'}
              </span>
            )}
          </button>
        )}
        {agent && onComputerToolChange && !simple && computerToolSetting?.overridden && (
          <button
            type="button"
            data-testid="session-computer-tool-reset"
            onClick={() => onComputerToolChange(null)}
            className="hidden sm:flex items-center text-xs px-2 py-1.5 rounded-lg border bg-gray-800 border-gray-700 text-gray-400 hover:bg-gray-700"
          >
            {computerToolResetLabel(computerToolSetting)}
          </button>
        )}

        {/* Mobile: combined engine+model button */}
        {agent && (
          <div className="sm:hidden relative">
            <button
              onClick={() => setMobileMenuOpen((v: any) => !v)}
              className="flex items-center gap-1 text-xs px-2 py-1.5 rounded-lg bg-gray-800 hover:bg-gray-700 transition-colors border border-gray-700"
            >
              <span
                className="w-2.5 h-2.5 rounded-full"
                style={{ backgroundColor: currentEngine.color }}
              />
              <span className="text-gray-300">{currentModel.short}</span>
              <svg
                xmlns="http://www.w3.org/2000/svg"
                className={`h-3 w-3 text-gray-500 transition-transform ${mobileMenuOpen ? 'rotate-180' : ''}`}
                viewBox="0 0 20 20"
                fill="currentColor"
              >
                <path
                  fillRule="evenodd"
                  d="M5.293 7.293a1 1 0 011.414 0L10 11.586l4.293-4.293a1 1 0 111.414 1.414l-5 5a1 1 0 01-1.414 0l-5-5a1 1 0 010-1.414z"
                  clipRule="evenodd"
                />
              </svg>
            </button>
            {mobileMenuOpen && (
              <>
                <div className="fixed inset-0 z-40" onClick={() => setMobileMenuOpen(false)} />
                <div
                  {...workbenchOverlay}
                  className="absolute right-0 top-full mt-1 bg-gray-800 border border-gray-700 rounded-lg shadow-xl z-50 min-w-[200px] py-1"
                >
                  <div className="px-3 py-1.5 text-xs text-gray-500 font-semibold uppercase">
                    Engine
                  </div>
                  {engineOptions.map((e: any) => (
                    <button
                      key={e.id}
                      onClick={() => {
                        onEngineChange(e.id);
                        setMobileMenuOpen(false);
                      }}
                      className={`w-full text-left px-3 py-2.5 text-sm hover:bg-gray-700 transition-colors flex items-center justify-between min-h-[44px] ${
                        e.id === sessionEngine ? 'text-white' : 'text-gray-400'
                      }`}
                    >
                      <span className="flex items-center gap-2">
                        <span
                          className="w-2.5 h-2.5 rounded-full"
                          style={{ backgroundColor: e.color }}
                        />
                        {e.label}
                      </span>
                      {e.id === sessionEngine && (
                        <span className="text-emerald-400 text-xs">✓</span>
                      )}
                    </button>
                  ))}
                  <div className="border-t border-gray-700 my-1" />
                  <div className="px-3 py-1.5 text-xs text-gray-500 font-semibold uppercase">
                    Model
                  </div>
                  {engineModels.map((m: any) => (
                    <button
                      key={m.id}
                      onClick={() => {
                        onModelChange(m.id);
                        setMobileMenuOpen(false);
                      }}
                      className={`w-full text-left px-3 py-2.5 text-sm hover:bg-gray-700 transition-colors flex items-center justify-between min-h-[44px] ${
                        m.id === sessionModel ? 'text-white' : 'text-gray-400'
                      }`}
                    >
                      <span>{m.label}</span>
                      {m.id === sessionModel && <span className="text-emerald-400 text-xs">✓</span>}
                    </button>
                  ))}
                  {onComputerToolChange && (
                    <>
                      <div className="border-t border-gray-700 my-1" />
                      <button
                        type="button"
                        onClick={() => {
                          onComputerToolChange(!computerToolOn);
                          setMobileMenuOpen(false);
                        }}
                        className="w-full text-left px-3 py-2.5 text-sm hover:bg-gray-700 transition-colors flex items-center justify-between min-h-[44px] text-gray-300"
                      >
                        <span>Computer tool</span>
                        <span className={computerToolOn ? 'text-emerald-400' : 'text-gray-500'}>
                          {computerToolOn ? 'On' : 'Off'}
                          {computerToolSetting && (
                            <span className="text-gray-500">
                              {' '}
                              · {computerToolSourceLabel(computerToolSetting)}
                            </span>
                          )}
                        </span>
                      </button>
                      {computerToolSetting?.overridden && (
                        <button
                          type="button"
                          onClick={() => {
                            onComputerToolChange(null);
                            setMobileMenuOpen(false);
                          }}
                          className="w-full text-left px-3 py-2.5 text-sm hover:bg-gray-700 transition-colors min-h-[44px] text-gray-400"
                        >
                          {computerToolResetLabel(computerToolSetting)}
                        </button>
                      )}
                    </>
                  )}
                  {isCodex && onReasoningEffortChange && (
                    <>
                      <div className="border-t border-gray-700 my-1" />
                      <div className="px-3 py-1.5 text-xs text-gray-500 font-semibold uppercase">
                        Reasoning
                      </div>
                      {REASONING_OPTIONS.map((o: any) => (
                        <button
                          key={o.id}
                          onClick={() => {
                            onReasoningEffortChange(o.id);
                            setMobileMenuOpen(false);
                          }}
                          className={`w-full text-left px-3 py-2.5 text-sm hover:bg-gray-700 transition-colors flex items-center justify-between min-h-[44px] ${
                            o.id === reasoningPreset ? 'text-white' : 'text-gray-400'
                          }`}
                        >
                          <span className="flex flex-col">
                            <span>{o.label}</span>
                            <span className="text-[11px] text-gray-500">{o.desc}</span>
                          </span>
                          {o.id === reasoningPreset && (
                            <span className="text-emerald-400 text-xs">✓</span>
                          )}
                        </button>
                      ))}
                    </>
                  )}
                </div>
              </>
            )}
          </div>
        )}

        {/* Export conversation dropdown */}
        {agent && messages?.length > 0 && !simple && (
          <div className="relative" ref={exportRef}>
            <button
              onClick={() => setExportOpen((v: any) => !v)}
              className="text-gray-400 hover:text-white p-2 transition-colors min-w-[44px] min-h-[44px] flex items-center justify-center"
              title="Export conversation"
            >
              {exportState === 'copied' || exportState === 'saved' ? (
                <svg
                  xmlns="http://www.w3.org/2000/svg"
                  className="h-5 w-5 text-emerald-400"
                  viewBox="0 0 20 20"
                  fill="currentColor"
                >
                  <path
                    fillRule="evenodd"
                    d="M16.707 5.293a1 1 0 010 1.414l-8 8a1 1 0 01-1.414 0l-4-4a1 1 0 011.414-1.414L8 12.586l7.293-7.293a1 1 0 011.414 0z"
                    clipRule="evenodd"
                  />
                </svg>
              ) : exportState === 'summarizing' || exportState === 'saving' ? (
                <svg
                  className="h-5 w-5 animate-spin text-blue-400"
                  xmlns="http://www.w3.org/2000/svg"
                  fill="none"
                  viewBox="0 0 24 24"
                >
                  <circle
                    className="opacity-25"
                    cx="12"
                    cy="12"
                    r="10"
                    stroke="currentColor"
                    strokeWidth="4"
                  />
                  <path
                    className="opacity-75"
                    fill="currentColor"
                    d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z"
                  />
                </svg>
              ) : (
                <svg
                  xmlns="http://www.w3.org/2000/svg"
                  className="h-5 w-5"
                  viewBox="0 0 20 20"
                  fill="currentColor"
                >
                  <path d="M8 3a1 1 0 011-1h2a1 1 0 110 2H9a1 1 0 01-1-1z" />
                  <path d="M6 3a2 2 0 00-2 2v11a2 2 0 002 2h8a2 2 0 002-2V5a2 2 0 00-2-2 3 3 0 01-3 3H9a3 3 0 01-3-3z" />
                </svg>
              )}
            </button>
            {exportOpen && (
              <div
                {...workbenchOverlay}
                className="absolute right-0 top-full mt-1 bg-gray-800 border border-gray-700 rounded-lg shadow-xl z-50 min-w-[180px] py-1"
              >
                <button
                  onClick={async () => {
                    const text = formatSessionExport({ agent, messages, sessionEngine });
                    const ok = await copyToClipboard(text);
                    if (ok) {
                      setExportState('copied');
                      setTimeout(() => setExportState(null), 2000);
                    }
                    setExportOpen(false);
                  }}
                  className="w-full text-left px-3 py-2.5 text-sm text-gray-300 hover:bg-gray-700 transition-colors flex items-center gap-2"
                >
                  <svg
                    xmlns="http://www.w3.org/2000/svg"
                    className="h-4 w-4 text-gray-500"
                    viewBox="0 0 20 20"
                    fill="currentColor"
                  >
                    <path d="M8 3a1 1 0 011-1h2a1 1 0 110 2H9a1 1 0 01-1-1z" />
                    <path d="M6 3a2 2 0 00-2 2v11a2 2 0 002 2h8a2 2 0 002-2V5a2 2 0 00-2-2 3 3 0 01-3 3H9a3 3 0 01-3-3z" />
                  </svg>
                  Copy Raw
                </button>
                <button
                  onClick={async () => {
                    setExportOpen(false);
                    setExportState('summarizing');
                    try {
                      const { summary } = await api.summarizeSession(activeSessionId);
                      const ok = await copyToClipboard(summary);
                      setExportState(ok ? 'copied' : null);
                      if (ok) setTimeout(() => setExportState(null), 2000);
                    } catch (err: any) {
                      console.error('Summarize failed:', err);
                      setExportState(null);
                      alert('Summary failed: ' + err.message);
                    }
                  }}
                  disabled={exportState === 'summarizing'}
                  className="w-full text-left px-3 py-2.5 text-sm text-gray-300 hover:bg-gray-700 transition-colors flex items-center gap-2 disabled:opacity-50"
                >
                  <svg
                    xmlns="http://www.w3.org/2000/svg"
                    className="h-4 w-4 text-gray-500"
                    viewBox="0 0 20 20"
                    fill="currentColor"
                  >
                    <path
                      fillRule="evenodd"
                      d="M4 4a2 2 0 012-2h4.586A2 2 0 0112 2.586L15.414 6A2 2 0 0116 7.414V16a2 2 0 01-2 2H6a2 2 0 01-2-2V4z"
                      clipRule="evenodd"
                    />
                  </svg>
                  Copy Summary
                </button>
                {projectId && (
                  <>
                    <div className="my-1 border-t border-gray-700" />
                    <button
                      onClick={async () => {
                        setExportOpen(false);
                        setExportState('saving');
                        const content = formatSessionExport({
                          agent,
                          messages,
                          sessionEngine,
                        });
                        const title = buildNoteTitle({ kind: 'raw', agent });
                        const { ok, note, error } = await saveConversationAsNote({
                          api,
                          projectId,
                          title,
                          content,
                        });
                        if (ok) {
                          setExportState('saved');
                          setTimeout(() => setExportState(null), 2000);
                          showToast?.(`Saved note "${note.title}"`, 'success');
                        } else {
                          setExportState(null);
                          showToast?.(
                            `Save note failed: ${error?.message || 'Unknown error'}`,
                            'error',
                          );
                        }
                      }}
                      disabled={exportState === 'saving' || exportState === 'summarizing'}
                      className="w-full text-left px-3 py-2.5 text-sm text-gray-300 hover:bg-gray-700 transition-colors flex items-center gap-2 disabled:opacity-50"
                    >
                      <svg
                        xmlns="http://www.w3.org/2000/svg"
                        className="h-4 w-4 text-gray-500"
                        viewBox="0 0 20 20"
                        fill="currentColor"
                      >
                        <path
                          fillRule="evenodd"
                          d="M3 4a2 2 0 012-2h6.586A2 2 0 0113 2.586L16.414 6A2 2 0 0117 7.414V16a2 2 0 01-2 2H5a2 2 0 01-2-2V4zm7 10a1 1 0 11-2 0v-2H6a1 1 0 110-2h2V8a1 1 0 112 0v2h2a1 1 0 110 2h-2v2z"
                          clipRule="evenodd"
                        />
                      </svg>
                      Save Raw as Note
                    </button>
                    <button
                      onClick={async () => {
                        setExportOpen(false);
                        setExportState('summarizing');
                        try {
                          const { summary } = await api.summarizeSession(activeSessionId);
                          setExportState('saving');
                          const title = buildNoteTitle({ kind: 'summary', agent });
                          const { ok, note, error } = await saveConversationAsNote({
                            api,
                            projectId,
                            title,
                            content: summary,
                          });
                          if (ok) {
                            setExportState('saved');
                            setTimeout(() => setExportState(null), 2000);
                            showToast?.(`Saved note "${note.title}"`, 'success');
                          } else {
                            setExportState(null);
                            showToast?.(
                              `Save note failed: ${error?.message || 'Unknown error'}`,
                              'error',
                            );
                          }
                        } catch (err: any) {
                          console.error('Save summary as note failed:', err);
                          setExportState(null);
                          showToast?.(`Summary failed: ${err.message}`, 'error');
                        }
                      }}
                      disabled={exportState === 'summarizing' || exportState === 'saving'}
                      className="w-full text-left px-3 py-2.5 text-sm text-gray-300 hover:bg-gray-700 transition-colors flex items-center gap-2 disabled:opacity-50"
                    >
                      <svg
                        xmlns="http://www.w3.org/2000/svg"
                        className="h-4 w-4 text-gray-500"
                        viewBox="0 0 20 20"
                        fill="currentColor"
                      >
                        <path
                          fillRule="evenodd"
                          d="M3 4a2 2 0 012-2h6.586A2 2 0 0113 2.586L16.414 6A2 2 0 0117 7.414V16a2 2 0 01-2 2H5a2 2 0 01-2-2V4zm3 5a1 1 0 011-1h6a1 1 0 110 2H7a1 1 0 01-1-1zm1 3a1 1 0 100 2h4a1 1 0 100-2H7z"
                          clipRule="evenodd"
                        />
                      </svg>
                      Save Summary as Note
                    </button>
                    <div className="my-1 border-t border-gray-700" />
                    <button
                      onClick={async () => {
                        setExportOpen(false);
                        setExportState('extracting');
                        try {
                          await api.extractSkillFromSession(activeSessionId);
                          setExportState(null);
                          showToast?.(
                            'Skill Builder is drafting a skill from this session — open the new "[Skill from] …" session to review it.',
                            'success',
                          );
                        } catch (err: any) {
                          console.error('Extract skill failed:', err);
                          setExportState(null);
                          showToast?.(
                            `Turn into Skill failed: ${err.message || 'Unknown error'}`,
                            'error',
                          );
                        }
                      }}
                      disabled={
                        exportState === 'extracting' ||
                        exportState === 'summarizing' ||
                        exportState === 'saving'
                      }
                      className="w-full text-left px-3 py-2.5 text-sm text-gray-300 hover:bg-gray-700 transition-colors flex items-center gap-2 disabled:opacity-50"
                    >
                      <svg
                        xmlns="http://www.w3.org/2000/svg"
                        className="h-4 w-4 text-gray-500"
                        viewBox="0 0 20 20"
                        fill="currentColor"
                      >
                        <path d="M11 3a1 1 0 10-2 0v1a1 1 0 102 0V3zM15.657 5.757a1 1 0 00-1.414-1.414l-.707.707a1 1 0 001.414 1.414l.707-.707zM18 10a1 1 0 01-1 1h-1a1 1 0 110-2h1a1 1 0 011 1zM5.05 6.464A1 1 0 106.464 5.05l-.707-.707a1 1 0 00-1.414 1.414l.707.707zM5 10a1 1 0 01-1 1H3a1 1 0 110-2h1a1 1 0 011 1zM8 16v-1h4v1a2 2 0 11-4 0zM12 14c.015-.34.208-.646.477-.859a4 4 0 10-4.954 0c.27.213.462.519.476.859h4.002z" />
                      </svg>
                      {exportState === 'extracting' ? 'Starting…' : 'Turn into Skill'}
                    </button>
                  </>
                )}
              </div>
            )}
          </div>
        )}
        {/* Forward session to another agent */}
        {agent && activeSessionId && !simple && (
          <button
            onClick={onOpenForward}
            disabled={!canForward}
            title={
              canForward
                ? 'Forward this session to another agent (or fork into a new session on this agent)'
                : 'No agents in this project to forward to'
            }
            className="text-gray-400 hover:text-white p-2 transition-colors min-w-[44px] min-h-[44px] flex items-center justify-center disabled:opacity-40 disabled:cursor-not-allowed"
            aria-label="Forward session to another agent"
          >
            <svg
              xmlns="http://www.w3.org/2000/svg"
              className="h-5 w-5"
              fill="none"
              viewBox="0 0 24 24"
              stroke="currentColor"
              strokeWidth={2}
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                d="M3 10h11a4 4 0 014 4v3m0 0l-3-3m3 3l-3 3"
              />
            </svg>
          </button>
        )}
        {/* New-session affordance for the active chat header. Mobile users
            start a new session from the persistent sidebar (opened via the
            hamburger), so this is desktop-only to keep the mobile header lean.
            Reviewer agents are spawned only by the Finalize review phase, so
            hide "+ New" for them — the server refuses to create the thread. */}
        {agent?.role !== 'reviewer' && !simple && (
          <button
            onClick={onNewSession}
            disabled={!agent || !onNewSession}
            className="text-sm bg-gray-800 hover:bg-gray-700 px-3 py-1.5 rounded-lg transition-colors disabled:opacity-50 hidden sm:block"
          >
            + New
          </button>
        )}
      </div>
    </div>
  );
}
