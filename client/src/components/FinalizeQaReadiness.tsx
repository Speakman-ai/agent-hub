import { useCallback, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Circle,
  CircleDashed,
  Loader2,
  MinusCircle,
  XCircle,
} from 'lucide-react';
import type { useQaSetup } from '@shared/hooks/useQaSetup';
import {
  QA_PRODUCTION_DATA_SWITCH,
  QA_PRODUCTION_DATA_SWITCH_HINT,
  QA_STEP_STATE_LABELS,
  qaScreenLine,
  type QaSetupAction,
  type QaSetupView,
  type QaStepState,
} from '@shared/utils/qaNextStep';
import {
  QA_READINESS_CHECK_LABELS,
  type QaReadinessCheck,
  type QaReadinessCheckStatus,
  type QaReadinessScreen,
} from '@shared/utils/qaReadiness';
import { QA_SETUP_LINK_TEXT } from '@shared/utils/qaSetup';
import { api } from '../utils/api';
import { QaRunVideoButton } from './QaRunVideo';
import QaScreenshotGallery from './QaScreenshotGallery';

const STEP_ICON: Record<QaStepState, [typeof Circle, string]> = {
  done: [CheckCircle2, 'text-emerald-400'],
  not_done: [Circle, 'text-gray-500'],
  not_checked: [CircleDashed, 'text-gray-500'],
};
const CHECK_STATUS: Record<QaReadinessCheckStatus, [typeof Circle, string, string]> = {
  passed: [CheckCircle2, 'text-emerald-400', 'Passed'],
  failed: [XCircle, 'text-red-400', 'Failed'],
  warning: [AlertTriangle, 'text-amber-300', 'To fix'],
  skipped: [MinusCircle, 'text-gray-500', 'Does not apply'],
  not_checked: [CircleDashed, 'text-gray-500', 'Not checked'],
};
const linkClass = 'text-left text-xs text-blue-400 hover:text-blue-300 disabled:opacity-50';

type QaSetup = ReturnType<typeof useQaSetup>;

/** How far the project is with QA, the one thing to do next, and the quieter ways. */
export default function FinalizeQaReadiness({
  view,
  qa,
  saving,
  productionLikeData,
  onProductionLikeData,
}: {
  view: QaSetupView;
  qa: QaSetup;
  saving: boolean;
  productionLikeData: boolean;
  onProductionLikeData: (on: boolean) => void;
}) {
  const busy = qa.busy || saving;
  const links = (actions: QaSetupAction[]) =>
    actions.length > 0 && (
      <span className="mt-1 flex flex-wrap gap-x-4 gap-y-1">
        {actions.map((action) => (
          <button
            key={action.label}
            type="button"
            disabled={busy}
            onClick={() => qa.run(action)}
            className={linkClass}
          >
            {action.label}
          </button>
        ))}
      </span>
    );
  const { next } = view;
  const warnings = view.notices.filter((n) => n.tone === 'warn');
  const infos = view.notices.filter((n) => n.tone === 'info');
  return (
    <div
      className="space-y-3 rounded-lg border border-gray-700/80 bg-gray-900/40 p-3 text-xs"
      data-testid="finalize-qa-readiness"
    >
      {next.kind !== 'not_applicable' && (
        <ol className="space-y-2">
          {view.steps.map((step) => {
            const [Icon, color] = STEP_ICON[step.state];
            return (
              <li
                key={step.key}
                className="flex items-start gap-2"
                data-testid={`finalize-qa-step-${step.key}`}
                data-state={step.state}
              >
                <Icon size={14} aria-hidden className={`mt-px flex-shrink-0 ${color}`} />
                <div className="min-w-0">
                  <p className="flex flex-wrap items-center gap-x-2">
                    <span className="text-gray-200">{step.label}</span>
                    <span className="text-gray-400">{QA_STEP_STATE_LABELS[step.state]}</span>
                    {step.tag && (
                      <span className="rounded border border-gray-700 px-1.5 text-[11px] text-gray-400">
                        {step.tag}
                      </span>
                    )}
                  </p>
                  <p className="text-gray-500">{step.hint}</p>
                  {step.key === 'production_like' && view.showDataSwitch && (
                    <label className="mt-1.5 flex cursor-pointer items-start gap-2">
                      <input
                        type="checkbox"
                        role="switch"
                        aria-label={QA_PRODUCTION_DATA_SWITCH}
                        checked={productionLikeData}
                        disabled={busy}
                        onChange={(e) => onProductionLikeData(e.target.checked)}
                        className="mt-0.5 accent-emerald-500"
                      />
                      <span>
                        <span className="text-gray-300">{QA_PRODUCTION_DATA_SWITCH}</span>
                        <span className="block text-gray-500">
                          {QA_PRODUCTION_DATA_SWITCH_HINT}
                        </span>
                      </span>
                    </label>
                  )}
                </div>
              </li>
            );
          })}
        </ol>
      )}

      {warnings.map((notice) => (
        <div key={notice.key} role="status" data-testid={`finalize-qa-notice-${notice.key}`}>
          <p className="break-words text-amber-300">
            <AlertTriangle size={12} aria-hidden className="mr-1.5 inline align-[-1px]" />
            {notice.text}
          </p>
          {links(notice.actions)}
        </div>
      ))}

      <div
        className="rounded-md border border-gray-700 bg-gray-800/60 p-2.5"
        data-testid="finalize-qa-next"
        data-kind={next.kind}
      >
        {next.short && <p className="text-[11px] text-gray-500">Next step</p>}
        <p className="break-words text-gray-200">
          {next.kind === 'checking' && (
            <Loader2 size={12} aria-hidden className="mr-1.5 inline animate-spin align-[-1px]" />
          )}
          {next.text}
        </p>
        {next.detail && <p className="mt-0.5 break-words text-gray-400">{next.detail}</p>}
        <div className="mt-1 flex flex-wrap items-center gap-x-4 gap-y-1">
          {next.button && (
            <button
              type="button"
              disabled={busy}
              onClick={() => qa.run(next.button!)}
              className={`mt-1 inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-white disabled:opacity-50 ${
                next.button.do === 'cancel_check'
                  ? 'bg-gray-700 hover:bg-gray-600'
                  : 'bg-emerald-700 hover:bg-emerald-600'
              }`}
            >
              {qa.busy && <Loader2 size={12} aria-hidden className="animate-spin" />}
              {next.button.label}
            </button>
          )}
          {links(next.others)}
        </div>
        {qa.actionError && (
          <p className="mt-1.5 break-words text-red-400" role="alert">
            {qa.actionError}
          </p>
        )}
      </div>

      {(view.failed.length > 0 || view.gaps.length > 0) && (
        <div>
          <p className="text-gray-400">Also to fix</p>
          <ul className="mt-1 space-y-2">
            {view.failed.map((c) => (
              <li key={c.id} data-testid={`finalize-qa-failed-${c.id}`}>
                <p className="break-words text-gray-300">
                  {QA_READINESS_CHECK_LABELS[c.id]}: {c.detail}
                </p>
                {c.nextStep && <p className="break-words text-gray-500">{c.nextStep}</p>}
              </li>
            ))}
            {view.gaps.map((gap) => (
              <li key={gap.code} data-testid={`finalize-qa-gap-${gap.code}`}>
                <p className="text-gray-300">{gap.message}</p>
                {links(gap.fixes)}
              </li>
            ))}
          </ul>
        </div>
      )}

      {infos.map((notice) => (
        <div key={notice.key} data-testid={`finalize-qa-notice-${notice.key}`}>
          <p className="text-gray-500">{notice.text}</p>
          {links(notice.actions)}
        </div>
      ))}

      {view.result && <CheckDetails key={view.result.id} check={view.result} />}
      {view.environmentLine && <p className="text-gray-500">{view.environmentLine}</p>}
      {qa.data?.link.hidden && qa.data.link.mayStart && (
        <p className="text-gray-500">
          {QA_SETUP_LINK_TEXT.hidden}{' '}
          <button type="button" disabled={busy} onClick={qa.showLink} className={linkClass}>
            {QA_SETUP_LINK_TEXT.show}
          </button>
        </p>
      )}
    </div>
  );
}

/** What the last finished check looked at. */
function CheckDetails({ check }: { check: QaReadinessCheck }) {
  const [open, setOpen] = useState(false);
  const Chevron = open ? ChevronDown : ChevronRight;
  return (
    <div data-testid="finalize-qa-check">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className="inline-flex items-center gap-1 text-gray-400 hover:text-gray-200"
      >
        <Chevron size={12} aria-hidden />
        What the last check saw
      </button>
      {open && (
        <div className="mt-2 space-y-3 pl-4">
          <p className="text-gray-500">
            {check.finishedAt ? `${new Date(check.finishedAt).toLocaleString()}, ` : ''}
            {check.branch ? `${check.branch} at ` : 'commit '}
            {check.headSha.slice(0, 7)}
          </p>
          {check.qaRunId && (
            <QaRunVideoButton
              projectId={check.projectId}
              runId={check.qaRunId}
              title="readiness check"
            />
          )}
          <ul className="space-y-1.5">
            {check.checks.map((c) => {
              const [Icon, color, label] = CHECK_STATUS[c.status];
              return (
                <li key={c.id} className="flex items-start gap-2">
                  <Icon size={13} aria-hidden className={`mt-px flex-shrink-0 ${color}`} />
                  <div className="min-w-0">
                    <p className="text-gray-300">
                      {QA_READINESS_CHECK_LABELS[c.id]}{' '}
                      <span className="text-gray-500">{label}</span>
                    </p>
                    <p className="break-words text-gray-500">{c.detail}</p>
                    {c.nextStep && <p className="break-words text-gray-400">{c.nextStep}</p>}
                  </div>
                </li>
              );
            })}
          </ul>
          {check.screens.length > 0 && (
            <div>
              <p className="text-gray-400">Screens the QA agent opened</p>
              <ul className="mt-1 space-y-1.5">
                {check.screens.map((screen) => (
                  <ScreenRow
                    key={screen.route}
                    screen={screen}
                    checkId={check.id}
                    projectId={check.projectId}
                  />
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function ScreenRow({
  screen,
  checkId,
  projectId,
}: {
  screen: QaReadinessScreen;
  checkId: string;
  projectId: string;
}) {
  const [open, setOpen] = useState(false);
  const { screenshotArtifactId: shot } = screen;
  const loadBlob = useCallback(
    (id: string, artifactId: string) => api.fetchQaReadinessScreenshot(projectId, id, artifactId),
    [projectId],
  );
  return (
    <li>
      <p className="break-words text-gray-300">
        {screen.name} <span className="text-gray-500">{screen.route}</span>{' '}
        <span
          className={
            screen.loaded && (screen.hasData || screen.emptyByDesign)
              ? 'text-gray-400'
              : 'text-amber-300'
          }
        >
          {qaScreenLine(screen)}
        </span>{' '}
        {shot && (
          <button
            type="button"
            aria-expanded={open}
            aria-label={`${open ? 'Hide' : 'Show'} the screenshot of ${screen.name}`}
            onClick={() => setOpen(!open)}
            className={linkClass}
          >
            {open ? 'Hide screenshot' : 'Show screenshot'}
          </button>
        )}
      </p>
      {open && shot && (
        <div className="mt-1">
          <QaScreenshotGallery
            sessionId={checkId}
            screenshots={[{ id: shot, filename: `${screen.name}.png`, contentType: 'image/png' }]}
            loadBlob={loadBlob}
          />
        </div>
      )}
    </li>
  );
}
