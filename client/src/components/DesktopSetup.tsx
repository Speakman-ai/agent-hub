import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  Circle,
  Cloud,
  Copy,
  ExternalLink,
  FolderOpen,
  HelpCircle,
  Loader2,
  RefreshCw,
} from 'lucide-react';
import {
  desktopSetupSteps,
  type SetupEngineTest,
  type SetupRow,
  type SetupSettingsView,
  type SetupStep,
} from '@shared/utils/desktopSetup';
import { engineLabel } from '@shared/utils/engineStartFailure';
import BrandLogo from './BrandLogo';
import {
  fetchEngineChecks,
  providerKeyPresent,
  readSetupEngine,
  saveSetupEngine,
  testEngine,
  type EngineChecks,
} from '../utils/desktopSetup';

export interface SetupRowActions {
  onOpenSettings: (view: SetupSettingsView) => void;
  onTest?: (engine: string) => void;
  testing?: string | null;
  onImport?: () => void;
}

const STATE_ICON = {
  done: <CheckCircle2 size={16} className="text-emerald-400" aria-hidden />,
  action: <AlertCircle size={16} className="text-amber-400" aria-hidden />,
  unknown: <HelpCircle size={16} className="text-sky-400" aria-hidden />,
  waiting: <Circle size={16} className="text-gray-600" aria-hidden />,
  optional: <Circle size={16} className="text-gray-500" aria-hidden />,
} as const;

function StepView({ step, actions }: { step: SetupStep; actions: SetupRowActions }) {
  const [copied, setCopied] = useState(false);
  const btn =
    'inline-flex items-center gap-1.5 rounded-md border border-gray-700 px-2.5 py-1 text-xs text-gray-200 hover:bg-gray-800 disabled:opacity-50';
  switch (step.kind) {
    case 'command':
      return (
        <div className="space-y-1">
          <div className="text-xs text-gray-400">{step.label}</div>
          <div className="flex items-center gap-2">
            <code className="flex-1 min-w-0 truncate rounded bg-gray-950 border border-gray-800 px-2 py-1 font-mono text-xs text-gray-100">
              {step.command}
            </code>
            <button
              type="button"
              className={btn}
              aria-label={`Copy ${step.command}`}
              onClick={() => {
                void navigator.clipboard
                  ?.writeText(step.command)
                  .then(() => setCopied(true))
                  .catch(() => {});
              }}
            >
              <Copy size={12} />
              {copied ? 'Copied' : 'Copy'}
            </button>
          </div>
        </div>
      );
    case 'link':
      return (
        <a href={step.url} target="_blank" rel="noreferrer" className={btn}>
          <ExternalLink size={12} />
          {step.label}
        </a>
      );
    case 'settings':
      return (
        <button
          type="button"
          className={`${btn} text-left`}
          onClick={() => actions.onOpenSettings(step.view)}
        >
          {step.label}
        </button>
      );
    case 'test':
      return (
        <button
          type="button"
          className={btn}
          disabled={!actions.onTest || actions.testing === step.engine}
          onClick={() => actions.onTest?.(step.engine)}
          data-testid={`setup-test-${step.engine}`}
        >
          {actions.testing === step.engine && <Loader2 size={12} className="animate-spin" />}
          {step.label}
        </button>
      );
    case 'import':
      return (
        <button
          type="button"
          className={btn}
          disabled={!actions.onImport}
          onClick={actions.onImport}
        >
          {step.label}
        </button>
      );
  }
}

/** One checklist row; the setup screen and the chat panel both draw it. */
export function SetupRowView({
  row,
  actions,
  onRecheck,
  rechecking,
  children,
}: {
  row: SetupRow;
  actions: SetupRowActions;
  onRecheck?: () => void;
  rechecking?: boolean;
  children?: React.ReactNode;
}) {
  return (
    <div
      className="rounded-lg border border-gray-800 bg-gray-900/60 p-3 space-y-2"
      data-testid={`setup-row-${row.id}`}
      data-state={row.state}
    >
      <div className="flex items-start gap-2">
        <span className="mt-0.5">{STATE_ICON[row.state]}</span>
        <div className="flex-1 min-w-0">
          <div className="text-sm font-medium text-gray-100">{row.title}</div>
          <p className="text-xs text-gray-400 leading-relaxed">{row.detail}</p>
        </div>
        {onRecheck && (row.state === 'action' || row.state === 'unknown') && (
          <button
            type="button"
            onClick={onRecheck}
            disabled={rechecking}
            className="inline-flex items-center gap-1 rounded-md border border-gray-700 px-2 py-1 text-xs text-gray-200 hover:bg-gray-800 disabled:opacity-50"
            data-testid={`setup-recheck-${row.id}`}
          >
            <RefreshCw size={12} className={rechecking ? 'animate-spin' : ''} />
            Recheck
          </button>
        )}
      </div>
      {children}
      {row.steps.length > 0 && (
        <div className="space-y-2 pl-6">
          {row.steps.map((step, i) => (
            <StepView key={`${step.kind}-${i}`} step={step} actions={actions} />
          ))}
        </div>
      )}
    </div>
  );
}

export interface DesktopSetupProps {
  /** Open a folder in Code mode, with the engine picked here (or null). */
  onOpenFolder: (engine: string | null) => void;
  onConnectHub: () => void;
  onOpenSettings: (view: SetupSettingsView) => void;
  /** Skip or Done: the caller remembers it and closes the screen. */
  onClose: () => void;
  /** Injectable for tests. */
  loadChecks?: (recheck: boolean) => Promise<EngineChecks>;
  runTest?: typeof testEngine;
  loadProviderKey?: () => Promise<boolean>;
  claimImport?: () => Promise<boolean>;
  openImport?: () => void;
}

/**
 * First-run setup in the desktop app's local UI: open a folder or connect to
 * a Hub, then a short checklist of what agent chat needs on this computer,
 * plus the optional editor extras. Help > Set Up Agent Hub reopens it with
 * the current status.
 */
export default function DesktopSetup({
  onOpenFolder,
  onConnectHub,
  onOpenSettings,
  onClose,
  loadChecks = (recheck) => fetchEngineChecks({ recheck }),
  runTest = testEngine,
  loadProviderKey = providerKeyPresent,
  claimImport = async () =>
    (await window.electronAPI?.desktopSetup?.claimImportOffer?.().catch(() => false)) === true,
  openImport = () => void window.electronAPI?.desktopSetup?.openImport?.(),
}: DesktopSetupProps) {
  const [checks, setChecks] = useState<EngineChecks | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [rechecking, setRechecking] = useState(false);
  const [keyPresent, setKeyPresent] = useState(false);
  const [importFound, setImportFound] = useState(false);
  const [engine, setEngine] = useState<string | null>(readSetupEngine);
  const [tests, setTests] = useState<Record<string, SetupEngineTest>>({});
  const [testing, setTesting] = useState<string | null>(null);
  const claimed = useRef(false);
  // Loaders may be new functions each render; effects read the latest.
  const loaders = useRef({ loadChecks, loadProviderKey, claimImport });
  loaders.current = { loadChecks, loadProviderKey, claimImport };

  // Only the latest check may update the rows; an earlier one finishing late is dropped.
  const generation = useRef(0);
  const refresh = useCallback(async (recheck: boolean) => {
    const mine = ++generation.current;
    setRechecking(true);
    setError(null);
    try {
      const [c, key] = await Promise.all([
        loaders.current.loadChecks(recheck),
        loaders.current.loadProviderKey(),
      ]);
      if (mine !== generation.current) return;
      setChecks(c);
      setKeyPresent(key);
      if (recheck) setTests({});
    } catch (err: any) {
      if (mine !== generation.current) return;
      setError(err?.message || 'Could not check this computer.');
    }
    setRechecking(false);
  }, []);

  useEffect(() => {
    void refresh(false);
  }, [refresh]);

  // Asked once across setup and the first Code mode window. Claim only once
  // the checklist is on screen, so leaving setup before it loads keeps the
  // offer for Code mode; a re-render must not claim it twice.
  const checklistShown = checks !== null;
  useEffect(() => {
    if (!checklistShown || claimed.current) return;
    claimed.current = true;
    void loaders.current.claimImport().then(setImportFound);
  }, [checklistShown]);

  const plan = checks
    ? desktopSetupSteps({
        engines: checks.engines,
        defaultEngine: engine,
        tests,
        providerKeyPresent: keyPresent,
        importSourceFound: importFound,
        platform: checks.platform,
      })
    : null;

  const handleTest = async (e: string) => {
    setTesting(e);
    try {
      const r = await runTest(e);
      setTests((prev) => ({ ...prev, [e]: r.result }));
    } catch {
      setTests((prev) => ({ ...prev, [e]: 'failed' }));
    } finally {
      setTesting(null);
    }
  };

  const actions: SetupRowActions = {
    onOpenSettings,
    onTest: (e) => void handleTest(e),
    testing,
    onImport: openImport,
  };

  return (
    <div
      data-testid="desktop-setup"
      className="fixed inset-0 z-[70] bg-gray-950 overflow-y-auto text-gray-100"
    >
      <div className="w-full max-w-2xl mx-auto p-8 space-y-6">
        <div className="text-center">
          <div className="flex justify-center mb-3">
            <BrandLogo size="lg" />
          </div>
          <h1 className="text-xl font-bold text-white">Set up Agent Hub</h1>
          <p className="text-sm text-gray-400">
            Open a folder to start working on this computer, or connect to a Hub you already use.
          </p>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <button
            type="button"
            onClick={() => onOpenFolder(plan?.engine ?? null)}
            data-testid="setup-open-folder"
            className="py-5 px-4 rounded-lg border-2 border-gray-700 bg-gray-900 hover:border-blue-500 text-left"
          >
            <div className="flex items-center gap-2 mb-1">
              <FolderOpen size={18} className="text-blue-400" />
              <span className="font-medium text-sm">Open a folder</span>
            </div>
            <p className="text-xs text-gray-500">Works locally. No account needed.</p>
          </button>
          <button
            type="button"
            onClick={onConnectHub}
            data-testid="setup-connect-hub"
            className="py-5 px-4 rounded-lg border-2 border-gray-700 bg-gray-900 hover:border-blue-500 text-left"
          >
            <div className="flex items-center gap-2 mb-1">
              <Cloud size={18} className="text-blue-400" />
              <span className="font-medium text-sm">Connect to a Hub</span>
            </div>
            <p className="text-xs text-gray-500">Sign in to a Hub to share boards and sessions.</p>
          </button>
        </div>

        <div className="space-y-2">
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-semibold text-gray-200">On this computer</h2>
            <button
              type="button"
              onClick={() => void refresh(true)}
              disabled={rechecking}
              data-testid="setup-recheck"
              className="inline-flex items-center gap-1 text-xs text-gray-300 hover:text-white disabled:opacity-50"
            >
              <RefreshCw size={12} className={rechecking ? 'animate-spin' : ''} />
              Recheck
            </button>
          </div>
          {!plan && !error && (
            <div className="flex items-center gap-2 text-xs text-gray-500">
              <Loader2 size={14} className="animate-spin" />
              Checking which agent CLIs start on this computer
            </div>
          )}
          {error && (
            <p className="text-xs text-red-400" role="alert">
              {error}
            </p>
          )}
          {plan?.rows.map((row) => (
            <SetupRowView
              key={row.id}
              row={row}
              actions={actions}
              onRecheck={
                row.id === 'agent-cli' || row.id === 'sign-in'
                  ? () => void refresh(true)
                  : undefined
              }
              rechecking={rechecking}
            >
              {row.id === 'agent-cli' && (row.engineChoices?.length ?? 0) > 0 && (
                <label className="flex items-center gap-2 pl-6 text-xs text-gray-400">
                  Engine for new sessions
                  <select
                    value={plan.engine ?? ''}
                    onChange={(e) => {
                      setEngine(e.target.value);
                      saveSetupEngine(e.target.value);
                    }}
                    data-testid="setup-engine"
                    className="bg-gray-900 border border-gray-700 rounded px-2 py-1 text-gray-100"
                  >
                    {row.engineChoices!.map((e) => (
                      <option key={e} value={e}>
                        {engineLabel(e)}
                      </option>
                    ))}
                  </select>
                </label>
              )}
            </SetupRowView>
          ))}
        </div>

        <div className="flex justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            data-testid="setup-skip"
            className="rounded-lg px-4 py-2 text-sm text-gray-300 hover:text-white"
          >
            {plan?.agentChat.ready === true ? 'Done' : 'Skip for now'}
          </button>
        </div>
        <p className="text-center text-xs text-gray-600">
          Reopen this any time from Help &gt; Set Up Agent Hub.
        </p>
      </div>
    </div>
  );
}
