import type { ReactNode } from 'react';
import { Check } from 'lucide-react';
import {
  LAUNCH_CHOICE_COPY,
  LAUNCH_LEVELS,
  LAUNCH_MODES,
  launchCapsProblem,
  launchSizeLabel,
  launchSizeText,
  type LaunchChoice,
  type LaunchNotice,
  type LaunchOptionsWire,
} from '@shared/utils/launchChoice';

function Option({
  selected,
  label,
  description,
  onSelect,
  testId,
}: {
  selected: boolean;
  label: string;
  description: string;
  onSelect: () => void;
  testId: string;
}) {
  return (
    <button
      type="button"
      role="radio"
      aria-checked={selected}
      onClick={onSelect}
      data-testid={testId}
      className={`flex w-full items-start gap-3 rounded-lg border p-3 text-left transition-colors ${
        selected
          ? 'border-emerald-500 bg-emerald-500/10'
          : 'border-gray-700 bg-gray-800/60 hover:border-gray-600 hover:bg-gray-800'
      }`}
    >
      <span className="flex-1">
        <span className="block text-sm font-medium text-white">{label}</span>
        <span className="mt-0.5 block text-xs text-gray-400">{description}</span>
      </span>
      {selected && <Check size={16} className="text-emerald-400" aria-hidden="true" />}
    </button>
  );
}

function Group({ title, hint, children }: { title: string; hint?: string; children: ReactNode }) {
  return (
    <section className="space-y-2">
      <h3 className="text-sm font-medium text-gray-200">{title}</h3>
      {hint && <p className="text-xs text-gray-400">{hint}</p>}
      {children}
    </section>
  );
}

/** Tells a person that the Hub has not confirmed a launch, and what they can do. */
export function LaunchOfferNotice({
  notice,
  onRetry,
  onBuild,
  onCancel,
}: {
  notice: LaunchNotice | null;
  onRetry: () => void;
  onBuild: () => void;
  onCancel: () => void;
}) {
  if (!notice) return null;
  const button = (label: string, onClick: () => void, testId: string) => (
    <button
      type="button"
      onClick={onClick}
      data-testid={testId}
      className="rounded-lg border border-gray-600 bg-gray-800 px-3 py-1.5 text-xs font-medium text-gray-100 hover:bg-gray-700"
    >
      {label}
    </button>
  );
  return (
    <div
      role={notice.retry || notice.decide ? 'alert' : 'status'}
      data-testid="launch-notice"
      className="mt-4 space-y-3 rounded-lg border border-amber-600/50 bg-amber-950/40 p-3 text-sm text-amber-100"
    >
      <p>{notice.text}</p>
      {notice.retry && button(LAUNCH_CHOICE_COPY.retry, onRetry, 'launch-notice-retry')}
      {notice.decide && (
        <div className="flex flex-wrap gap-2">
          {button(LAUNCH_CHOICE_COPY.buildInstead, onBuild, 'launch-notice-build')}
          {button(LAUNCH_CHOICE_COPY.cancel, onCancel, 'launch-notice-cancel')}
        </div>
      )}
    </div>
  );
}

/** Build it with me, or launch it for me: the one place the self-running option is chosen. */
export default function LaunchChoiceStep({
  choice,
  options,
  notice,
  onChange,
}: {
  choice: LaunchChoice;
  /** Null while the Hub has not confirmed a launch. `notice` then takes the place of its settings. */
  options: LaunchOptionsWire | null;
  notice: ReactNode;
  onChange: (patch: Partial<LaunchChoice>) => void;
}) {
  const problem = launchCapsProblem(choice);
  const sizeGone = !options?.sizes.some(({ name }) => name === choice.size);
  const amount = (field: 'daily' | 'monthly' | 'total', label: string) => (
    <label className="block text-xs text-gray-400">
      {label}
      <span className="mt-1 flex items-center rounded-lg border border-gray-700 bg-gray-950 px-3 focus-within:border-emerald-500">
        <span className="text-sm text-gray-500">$</span>
        <input
          type="text"
          inputMode="decimal"
          value={choice[field]}
          onChange={(e) => onChange({ [field]: e.target.value })}
          data-testid={`launch-cap-${field}`}
          className="w-full bg-transparent px-2 py-2 text-sm text-gray-100 focus:outline-none"
        />
      </span>
    </label>
  );

  return (
    <div className="space-y-5" data-testid="launch-choice">
      <div>
        <h2 className="text-lg font-semibold text-white">{LAUNCH_CHOICE_COPY.title}</h2>
        <p className="mt-1 text-sm text-amber-200" data-testid="launch-only-now">
          {LAUNCH_CHOICE_COPY.onlyNow}
        </p>
      </div>
      <div role="radiogroup" aria-label={LAUNCH_CHOICE_COPY.title} className="space-y-2">
        {LAUNCH_MODES.map(({ mode, label, description }) => (
          <Option
            key={mode}
            {...{ label, description }}
            selected={choice.mode === mode}
            onSelect={() => onChange({ mode })}
            testId={`launch-mode-${mode}`}
          />
        ))}
      </div>

      {choice.mode === 'launch' && !options && notice}
      {choice.mode === 'launch' && options && (
        <>
          <Group title={LAUNCH_CHOICE_COPY.levelTitle}>
            <div role="radiogroup" aria-label={LAUNCH_CHOICE_COPY.levelTitle} className="space-y-2">
              {LAUNCH_LEVELS.map(({ level, label, description }) => (
                <Option
                  key={level}
                  {...{ label, description }}
                  selected={choice.level === level}
                  onSelect={() => onChange({ level })}
                  testId={`launch-level-${level}`}
                />
              ))}
            </div>
            <p className="text-xs text-gray-400" data-testid="launch-asks">
              {LAUNCH_CHOICE_COPY.asksTitle}{' '}
              {options.alwaysAsk.map(({ label }) => label).join(', ')}.
            </p>
            <p className="text-xs text-gray-400">{LAUNCH_CHOICE_COPY.ownerNote}</p>
          </Group>

          <Group title={LAUNCH_CHOICE_COPY.sizeTitle} hint={LAUNCH_CHOICE_COPY.sizeHint}>
            <div
              role="radiogroup"
              aria-label={LAUNCH_CHOICE_COPY.sizeTitle}
              className="grid gap-2 sm:grid-cols-3"
            >
              {options.sizes.map((size) => (
                <Option
                  key={size.name}
                  label={launchSizeLabel(size)}
                  description={launchSizeText(size)}
                  selected={choice.size === size.name}
                  onSelect={() => onChange({ size: size.name })}
                  testId={`launch-size-${size.name}`}
                />
              ))}
            </div>
            {sizeGone && (
              <p className="text-xs text-red-400" role="alert" data-testid="launch-size-problem">
                {LAUNCH_CHOICE_COPY.sizeGone}
              </p>
            )}
            <p className="text-xs text-gray-400">{LAUNCH_CHOICE_COPY.hostingCost}</p>
          </Group>

          <Group title={LAUNCH_CHOICE_COPY.capsTitle} hint={LAUNCH_CHOICE_COPY.capsHint}>
            <div className="grid gap-3 sm:grid-cols-2">
              {amount('daily', LAUNCH_CHOICE_COPY.dailyLabel)}
              {amount('monthly', LAUNCH_CHOICE_COPY.monthlyLabel)}
            </div>
            {amount('total', LAUNCH_CHOICE_COPY.totalLabel)}
            <p className="text-xs text-gray-400">{LAUNCH_CHOICE_COPY.totalHint}</p>
            {problem && (
              <p className="text-xs text-red-400" role="alert" data-testid="launch-caps-problem">
                {problem}
              </p>
            )}
          </Group>
        </>
      )}
    </div>
  );
}
