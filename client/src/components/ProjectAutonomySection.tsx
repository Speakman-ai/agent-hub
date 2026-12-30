import type { ReactNode } from 'react';
import { AUTONOMY_PAUSE_REASON_MAX } from '@shared/utils/projectAutonomy';
import {
  AUTONOMY_COPY,
  AUTONOMY_LEVEL_OPTIONS,
  limitLabel,
  SELF_RUNNING_ALLOWS,
  autonomyOwnerLabel,
  autonomyStatus,
  limitUseText,
} from '@shared/utils/projectAutonomySettings';
import {
  AUTONOMY_REFRESH_MS,
  autonomySourceFrom,
  useAutonomySettings,
} from '@shared/hooks/useProjectAutonomy';
import { useVisibleIntervalRefresh } from '../hooks/useVisibleIntervalRefresh';
import { api } from '../utils/api';

const autonomySource = autonomySourceFrom(api);

const BUTTON =
  'rounded-lg px-3 py-1.5 text-xs text-white transition-colors disabled:cursor-not-allowed disabled:opacity-50';
const PRIMARY = `${BUTTON} bg-blue-600 hover:bg-blue-500`;
const SECONDARY = `${BUTTON} bg-gray-700 hover:bg-gray-600`;
const INPUT =
  'rounded-lg border border-gray-700 bg-gray-900 px-2 py-1.5 text-sm text-gray-200 disabled:opacity-50';

function Switch({
  on,
  label,
  disabled,
  onChange,
  testId,
}: {
  on: boolean;
  label: string;
  disabled: boolean;
  onChange: (on: boolean) => void;
  testId: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!on)}
      data-testid={testId}
      className={`relative inline-flex h-5 w-9 flex-shrink-0 items-center rounded-full transition-colors disabled:opacity-50 ${
        on ? 'bg-emerald-600' : 'bg-gray-600'
      }`}
    >
      <span
        className={`inline-block h-3.5 w-3.5 rounded-full bg-white transition-transform ${
          on ? 'translate-x-4' : 'translate-x-0.5'
        }`}
      />
    </button>
  );
}

function Row({ title, hint, children }: { title: string; hint?: string; children: ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-3">
      <div className="min-w-0 flex-1">
        <span className="text-sm text-gray-200">{title}</span>
        {hint && <p className="text-xs text-gray-500">{hint}</p>}
      </div>
      {children}
    </div>
  );
}

/**
 * Autonomy settings of a project created with the self-running option. Renders
 * nothing for any other project.
 */
export default function ProjectAutonomySection({
  project,
  revision,
  onProjectsChange,
}: {
  project: { id: string; autonomy?: unknown };
  /** The project list. A new one means something changed on the server. */
  revision?: unknown;
  onProjectsChange?: () => void;
}) {
  const s = useAutonomySettings(autonomySource, project, revision, onProjectsChange);
  useVisibleIntervalRefresh(s.reload, AUTONOMY_REFRESH_MS, { enabled: !!project.autonomy });
  if (!project.autonomy) return null;
  if (!s.state) {
    return s.failed ? (
      <p className="text-xs text-red-400" role="alert">
        The autonomy settings could not be loaded.{' '}
        <button type="button" className="underline" onClick={() => void s.reload()}>
          Try again
        </button>
      </p>
    ) : (
      <p className="text-xs text-gray-500">Loading…</p>
    );
  }
  const { state, locked } = s;
  const { autonomy } = state;
  const status = autonomyStatus(state);
  const shownLevel = s.reviewing ? 'self_running' : autonomy.level;
  const asked = s.kinds.filter((k) => k.asks);

  return (
    <div className="space-y-6" data-testid="project-autonomy-section">
      {!state.canChange && (
        <p className="text-xs text-amber-400" data-testid="autonomy-read-only">
          {AUTONOMY_COPY.readOnly}
        </p>
      )}
      {s.problem && (
        <p className="text-xs text-red-400" role="alert" data-testid="autonomy-problem">
          Not saved: {s.problem}
        </p>
      )}

      <Row title={AUTONOMY_COPY.enabled} hint={AUTONOMY_COPY.enabledHint}>
        <Switch
          on={autonomy.enabled}
          label={AUTONOMY_COPY.enabled}
          disabled={locked}
          onChange={(on) => void s.setEnabled(on)}
          testId="autonomy-enabled"
        />
      </Row>

      <div className="space-y-2" data-testid="autonomy-pause-block">
        {status && status.kind !== 'running' && (
          <p className="text-xs text-amber-300" data-testid="autonomy-status">
            {status.text}
          </p>
        )}
        {!autonomy.enabled && autonomy.paused && (
          <p className="text-xs text-gray-500">{AUTONOMY_COPY.offHint}</p>
        )}
        {autonomy.paused ? (
          <button
            type="button"
            className={PRIMARY}
            disabled={locked}
            onClick={() => void s.resume()}
            data-testid="autonomy-resume"
          >
            Resume
          </button>
        ) : (
          autonomy.enabled && (
            <>
              <div className="flex flex-wrap items-center gap-2">
                <input
                  value={s.reason}
                  onChange={(e) => s.setReason(e.target.value)}
                  maxLength={AUTONOMY_PAUSE_REASON_MAX}
                  disabled={locked}
                  placeholder={AUTONOMY_COPY.pauseReason}
                  aria-label={AUTONOMY_COPY.pauseReason}
                  className={`${INPUT} min-w-0 flex-1`}
                  data-testid="autonomy-pause-reason"
                />
                <button
                  type="button"
                  className={SECONDARY}
                  disabled={locked}
                  onClick={() => void s.pause()}
                  data-testid="autonomy-pause"
                >
                  Pause
                </button>
              </div>
              <p className="text-xs text-gray-500">{AUTONOMY_COPY.pauseHint}</p>
            </>
          )
        )}
      </div>

      <fieldset className="space-y-2" disabled={locked}>
        <legend className="mb-1 text-sm text-gray-200">Level</legend>
        {AUTONOMY_LEVEL_OPTIONS.map(({ level, label, description }) => (
          <label key={level} className="flex items-start gap-2 text-sm text-gray-200">
            <input
              type="radio"
              name={`autonomy-level-${project.id}`}
              checked={shownLevel === level}
              disabled={locked}
              onChange={() => void s.chooseLevel(level)}
              className="mt-1"
              data-testid={`autonomy-level-${level}`}
            />
            <span>
              {label}
              <span className="block text-xs text-gray-500">{description}</span>
            </span>
          </label>
        ))}
      </fieldset>

      {s.reviewing && (
        <div
          role="group"
          aria-label="Switch to Self-running"
          className="space-y-3 rounded-lg border border-amber-600/50 bg-gray-900/60 p-3 text-xs text-gray-300"
          data-testid="autonomy-review"
        >
          <div>
            <p className="font-medium text-gray-200">Agents may then, without asking:</p>
            <ul className="list-disc pl-5">
              {SELF_RUNNING_ALLOWS.map((line) => (
                <li key={line}>{line}</li>
              ))}
            </ul>
          </div>
          <div>
            <p className="font-medium text-gray-200">They still ask a person first for:</p>
            {asked.length ? (
              <ul className="list-disc pl-5">
                {asked.map((k) => (
                  <li key={k.kind}>{k.label}</li>
                ))}
              </ul>
            ) : (
              <p>Nothing. Every action on the list is off.</p>
            )}
          </div>
          <div>
            <p className="font-medium text-gray-200">{AUTONOMY_COPY.capsTitle}:</p>
            {s.hasCap ? (
              <ul className="list-disc pl-5">
                {state.limits
                  .filter((l) => l.capUsd !== null)
                  .map((l) => (
                    <li key={`${l.limit}-${l.window}`}>
                      {limitLabel(l)}: {limitUseText(l)}
                    </li>
                  ))}
              </ul>
            ) : (
              <p className="text-amber-300" data-testid="autonomy-cap-needed">
                {AUTONOMY_COPY.capNeeded}
              </p>
            )}
          </div>
          <div className="flex gap-2">
            <button
              type="button"
              className={PRIMARY}
              disabled={locked || !s.hasCap}
              onClick={() => void s.confirmSelfRunning()}
              data-testid="autonomy-review-confirm"
            >
              Switch to Self-running
            </button>
            <button
              type="button"
              className={SECONDARY}
              onClick={s.cancelReview}
              data-testid="autonomy-review-cancel"
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      <div className="space-y-2">
        <Row title={AUTONOMY_COPY.runsAs} hint={AUTONOMY_COPY.runsAsHint}>
          <span className="break-all text-sm text-gray-300" data-testid="autonomy-owner">
            {autonomyOwnerLabel(state)}
          </span>
        </Row>
        {state.canTakeOver && (
          <div className="flex items-center justify-between gap-3">
            <p className="min-w-0 flex-1 text-xs text-gray-500">{AUTONOMY_COPY.takeOverHint}</p>
            <button
              type="button"
              className={state.ownerProblem ? PRIMARY : SECONDARY}
              disabled={locked}
              onClick={() => void s.takeOver()}
              data-testid="autonomy-take-over"
            >
              {AUTONOMY_COPY.takeOver}
            </button>
          </div>
        )}
      </div>

      <div className="space-y-2">
        <span className="text-sm text-gray-200">{AUTONOMY_COPY.capsTitle}</span>
        <p className="text-xs text-gray-500">{AUTONOMY_COPY.capsHint}</p>
        <div className="flex flex-wrap items-end gap-3">
          {(
            [
              ['daily', 'Per day (USD)', s.daily, s.setDaily],
              ['monthly', 'Per month (USD)', s.monthly, s.setMonthly],
            ] as const
          ).map(([key, label, value, set]) => (
            <label key={key} className="text-xs text-gray-400">
              {label}
              <input
                value={value}
                onChange={(e) => set(e.target.value)}
                inputMode="decimal"
                placeholder="No cap"
                disabled={locked}
                className={`${INPUT} mt-1 block w-32`}
                data-testid={`autonomy-cap-${key}`}
              />
            </label>
          ))}
          <button
            type="button"
            className={PRIMARY}
            disabled={locked || !s.capsChanged || !!s.capsError}
            onClick={() => void s.saveCaps()}
            data-testid="autonomy-caps-save"
          >
            Save caps
          </button>
        </div>
        {s.capsChanged && s.capsError && (
          <p className="text-xs text-red-400" role="alert" data-testid="autonomy-caps-error">
            {s.capsError}
          </p>
        )}
        <label className="block text-xs text-gray-400">
          {AUTONOMY_COPY.totalCapTitle} (USD)
          <span className="mt-1 flex flex-wrap items-center gap-3">
            <input
              value={s.total}
              onChange={(e) => s.setTotal(e.target.value)}
              inputMode="decimal"
              placeholder="No cap"
              disabled={locked}
              className={`${INPUT} w-32`}
              data-testid="autonomy-cap-total"
            />
            <button
              type="button"
              className={PRIMARY}
              disabled={locked || !s.totalChanged || !!s.totalError}
              onClick={() => void s.saveTotal()}
              data-testid="autonomy-total-save"
            >
              Save total cap
            </button>
          </span>
        </label>
        <p className="text-xs text-gray-500">{AUTONOMY_COPY.totalCapHint}</p>
        {s.totalChanged && s.totalError && (
          <p className="text-xs text-red-400" role="alert" data-testid="autonomy-total-error">
            {s.totalError}
          </p>
        )}
        {state.limits.map((l) => (
          <p
            key={`${l.limit}-${l.window}`}
            className={`text-xs ${l.reached ? 'text-amber-300' : 'text-gray-400'}`}
            data-testid={`autonomy-spend-${l.limit === 'total_spend' ? 'total' : l.window}`}
          >
            {limitLabel(l)}: {limitUseText(l)}
          </p>
        ))}
      </div>

      <div className="space-y-3" data-testid="autonomy-always-ask">
        <div>
          <span className="text-sm text-gray-200">{AUTONOMY_COPY.askTitle}</span>
          <p className="text-xs text-gray-500">{AUTONOMY_COPY.askHint}</p>
        </div>
        {s.kinds.map((k) => (
          <Row key={k.kind} title={k.label} hint={k.description}>
            <Switch
              on={k.asks}
              label={k.label}
              disabled={locked}
              onChange={(asks) => void s.setAsks(k.kind, asks)}
              testId={`autonomy-ask-${k.kind}`}
            />
          </Row>
        ))}
      </div>
    </div>
  );
}
