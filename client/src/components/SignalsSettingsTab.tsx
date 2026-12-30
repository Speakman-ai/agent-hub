import { useId, type ReactNode } from 'react';
import { AlertTriangle, ArrowRight, Loader2 } from 'lucide-react';
import {
  useSignalLimitDraft,
  useSignalSettings,
  type SignalSettingsForm,
} from '@shared/hooks/useSignalSettings';
import { logSourcesView } from '@shared/utils/projectDestinations';
import { projectSettingsView } from '@shared/utils/projectSettingsSections';
import { FINALIZE_AUTOMATION_LEVELS } from '@shared/utils/sessionLabels';
import {
  SIGNAL_SETTINGS_COPY as COPY,
  SIGNAL_SOURCE_COPY,
  ownerGoneWarning,
  sessionsBlockedReason,
  shipConfirmation,
  type SignalLimitKey,
  type SignalSettingField,
} from '@shared/utils/signalSettingsForm';
import {
  SIGNAL_BUILD_LEVEL_LABELS,
  SIGNAL_LIMITS,
  SIGNAL_SETTING_KEYS,
  SIGNAL_SOURCES,
  type SignalSettings,
  type SignalSource,
} from '@shared/utils/signals';
import type { FinalizeAutomationLevel } from '@shared/utils/sessionLabels';
import { api } from '../utils/api';
import { subscribeToSignals } from '../utils/signalEvents';

/** Opens another page of the app: a view, and its project when the view does not name it. */
export type Navigate = (view: string, projectId?: string) => void;

const FIELD =
  'rounded-lg border border-gray-700 bg-gray-900 px-2 py-1 text-xs text-gray-200 disabled:cursor-not-allowed disabled:opacity-50';
const PANEL = 'rounded-xl border border-gray-800 bg-gray-900/40 p-4';
const LINK = 'inline-flex items-center gap-1 text-xs text-sky-300 hover:text-sky-200';

function openSource(source: SignalSource, projectId: string, navigate: Navigate) {
  if (source === 'log_issue') navigate(logSourcesView(projectId));
  else if (source === 'bug_report') navigate('support', projectId);
  else navigate(projectSettingsView(projectId, 'alerts'));
}

/**
 * Which production signals become cards and sessions, and who owns those sessions.
 * Give it a `key` per project.
 */
export default function SignalsSettingsTab({
  project,
  onSaved,
  onNavigate,
}: {
  project: { id: string; signals?: SignalSettings | null };
  onSaved?: () => unknown;
  onNavigate: Navigate;
}) {
  const form = useSignalSettings(project, {
    api,
    subscribe: subscribeToSignals,
    onSaved: () => onSaved?.(),
  });
  const { settings, epics, loadError, saving } = form;

  return (
    <div className="space-y-4" data-testid="signals-settings">
      <div className="flex min-h-5 items-center gap-3">
        <button type="button" className={LINK} onClick={() => onNavigate(`signals:${project.id}`)}>
          {COPY.openList} <ArrowRight size={12} />
        </button>
        {saving && <Loader2 size={14} className="animate-spin text-gray-500" aria-label="Saving" />}
      </div>
      {loadError && (
        <p role="alert" className="text-xs text-red-400">
          {loadError}{' '}
          <button type="button" className="underline" onClick={() => void form.reload()}>
            Try again
          </button>
        </p>
      )}
      <OwnerSetting form={form} />
      {SIGNAL_SOURCES.map((source) => (
        <SourceBlock
          key={source}
          source={source}
          form={form}
          onConfigure={() => openSource(source, project.id, onNavigate)}
        />
      ))}
      <section className={`${PANEL} space-y-4`} aria-label="Limits and grouping">
        <LimitSetting limit="cardsPerDay" form={form} />
        <LimitSetting limit="maxSessions" form={form} />
        <Setting form={form} field="epicId" label={COPY.epic.label} note={COPY.epic.help}>
          {(ids) => (
            <select
              {...ids}
              value={settings.epicId ?? ''}
              onChange={(e) => form.setEpic(e.target.value || null)}
              className={`${FIELD} max-w-xs`}
            >
              <option value="">{COPY.epic.none}</option>
              {epics.map((epic) => (
                <option key={epic.id} value={epic.id}>
                  {epic.name}
                </option>
              ))}
            </select>
          )}
        </Setting>
      </section>
    </div>
  );
}

/** One control with its label, a line about it, and what the Hub said when it refused a change. */
function Setting({
  form,
  field,
  label,
  note,
  problem,
  children,
}: {
  form: SignalSettingsForm;
  field: SignalSettingField;
  label: string;
  note?: string | null;
  problem?: string | null;
  children: (ids: { id: string; 'aria-describedby': string }) => ReactNode;
}) {
  const id = useId();
  const refused = form.error?.field === field ? form.error.message : null;
  const message = problem ?? refused;
  return (
    <div data-testid={`signals-setting-${field}`}>
      <div className="flex items-center justify-between gap-3">
        <label htmlFor={id} className="text-sm text-gray-200">
          {label}
        </label>
        {children({ id, 'aria-describedby': `${id}-note` })}
      </div>
      <div id={`${id}-note`}>
        {note && <p className="mt-0.5 text-xs text-gray-500">{note}</p>}
        {message && (
          <p role="alert" className="mt-0.5 text-xs text-red-400">
            {message}
          </p>
        )}
      </div>
    </div>
  );
}

function OwnerSetting({ form }: { form: SignalSettingsForm }) {
  const { owners } = form;
  const current = owners?.current ?? null;
  const warning = owners && ownerGoneWarning(owners);
  const note = owners && !owners.canChange ? `${COPY.owner.help} ${COPY.owner.readOnly}` : null;
  return (
    <section className={PANEL} aria-label="Sessions run as">
      <Setting form={form} field="owner" label={COPY.owner.label} note={note ?? COPY.owner.help}>
        {(ids) =>
          !owners ? (
            <span {...ids} className="text-xs text-gray-500">
              {form.loadError ? 'Not loaded' : 'Loading…'}
            </span>
          ) : owners.canChange ? (
            <select
              {...ids}
              value={current?.userId ?? ''}
              onChange={(e) => form.setOwner(e.target.value || null)}
              className={`${FIELD} max-w-xs`}
            >
              <option value="">{COPY.owner.none}</option>
              {current && !owners.owners.some((o) => o.userId === current.userId) && (
                <option value={current.userId} disabled>
                  {current.name ?? 'Unknown user'} (no access)
                </option>
              )}
              {owners.owners.map((owner) => (
                <option key={owner.userId} value={owner.userId}>
                  {owner.name}
                </option>
              ))}
            </select>
          ) : (
            <output {...ids} className="text-xs text-gray-200" data-testid="signals-owner-name">
              {current ? (current.name ?? 'Unknown user') : COPY.owner.none}
            </output>
          )
        }
      </Setting>
      {warning && (
        <p
          role="status"
          className="mt-3 flex gap-2 rounded-lg bg-amber-500/10 p-2 text-xs text-amber-300"
          data-testid="signals-owner-gone"
        >
          <AlertTriangle size={14} className="mt-px flex-shrink-0" />
          {warning}
        </p>
      )}
    </section>
  );
}

function SourceBlock({
  source,
  form,
  onConfigure,
}: {
  source: SignalSource;
  form: SignalSettingsForm;
  onConfigure: () => void;
}) {
  const { settings, owners, pending } = form;
  const key = SIGNAL_SETTING_KEYS[source];
  const copy = SIGNAL_SOURCE_COPY[source];
  const value = settings.sources[key];
  const asked = pending?.source === source ? pending : null;
  const blocked = owners && sessionsBlockedReason(value, owners.current);
  const sessionsOn = value.autoCreateSessions || asked?.patch.autoCreateSessions === true;

  return (
    <section
      className={`${PANEL} space-y-3`}
      aria-label={copy.title}
      data-testid={`signals-source-${source}`}
    >
      <div>
        <h3 className="text-sm font-medium text-gray-200">{copy.title}</h3>
        <p className="mt-0.5 text-xs text-gray-500">{copy.help}</p>
        <button type="button" className={`${LINK} mt-1`} onClick={onConfigure}>
          {copy.configure} <ArrowRight size={12} />
        </button>
      </div>
      <Setting form={form} field={`${key}.fileCards`} label={COPY.fileCards}>
        {(ids) => (
          <YesNo {...ids} on={value.fileCards} onChange={(on) => form.setFileCards(source, on)} />
        )}
      </Setting>
      <Setting
        form={form}
        field={`${key}.autoCreateSessions`}
        label={COPY.autoCreateSessions}
        note={value.autoCreateSessions ? null : blocked}
      >
        {(ids) => (
          <YesNo
            {...ids}
            on={sessionsOn}
            // Turning them off is always possible, also after the owner left.
            disabled={!value.autoCreateSessions && (!owners || !!blocked)}
            onChange={(on) => form.setSessions(source, on)}
          />
        )}
      </Setting>
      <Setting
        form={form}
        field={`${key}.buildLevel`}
        label={COPY.buildLevel}
        note={value.autoCreateSessions ? null : COPY.buildLevelOff}
      >
        {(ids) => (
          <select
            {...ids}
            value={asked?.level ?? value.buildLevel}
            disabled={!value.autoCreateSessions}
            onChange={(e) => form.setBuildLevel(source, e.target.value as FinalizeAutomationLevel)}
            className={FIELD}
          >
            {FINALIZE_AUTOMATION_LEVELS.map((level) => (
              <option key={level} value={level}>
                {SIGNAL_BUILD_LEVEL_LABELS[level]}
              </option>
            ))}
          </select>
        )}
      </Setting>
      {asked && <ShipConfirmation {...shipConfirmation(source, asked.level)} form={form} />}
    </section>
  );
}

function ShipConfirmation({
  title,
  text,
  confirm,
  form,
}: ReturnType<typeof shipConfirmation> & { form: SignalSettingsForm }) {
  const id = useId();
  return (
    <div
      role="alertdialog"
      aria-labelledby={`${id}-title`}
      aria-describedby={`${id}-text`}
      className="rounded-lg border border-amber-500/40 bg-amber-500/10 p-3"
    >
      <p id={`${id}-title`} className="text-sm font-medium text-amber-200">
        {title}
      </p>
      <p id={`${id}-text`} className="mt-1 text-xs text-amber-100/80">
        {text}
      </p>
      <div className="mt-2 flex gap-2">
        <button
          type="button"
          onClick={form.confirmPending}
          className="rounded-lg bg-amber-600 px-2.5 py-1 text-xs text-white hover:bg-amber-500"
        >
          {confirm}
        </button>
        <button
          type="button"
          autoFocus
          onClick={form.cancelPending}
          className="rounded-lg border border-gray-600 px-2.5 py-1 text-xs text-gray-200 hover:bg-gray-800"
        >
          Cancel
        </button>
      </div>
    </div>
  );
}

function YesNo({
  on,
  disabled,
  onChange,
  ...ids
}: {
  id: string;
  'aria-describedby': string;
  on: boolean;
  disabled?: boolean;
  onChange: (on: boolean) => void;
}) {
  return (
    <span className="flex items-center gap-2">
      <span className="text-xs text-gray-400" aria-hidden>
        {on ? 'Yes' : 'No'}
      </span>
      <button
        {...ids}
        type="button"
        role="switch"
        aria-checked={on}
        disabled={disabled}
        onClick={() => onChange(!on)}
        className={`relative inline-flex h-5 w-9 flex-shrink-0 items-center rounded-full transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${
          on ? 'bg-emerald-600' : 'bg-gray-600'
        }`}
      >
        <span
          className={`inline-block h-3.5 w-3.5 rounded-full bg-white transition-transform ${
            on ? 'translate-x-4' : 'translate-x-0.5'
          }`}
        />
      </button>
    </span>
  );
}

function LimitSetting({ limit, form }: { limit: SignalLimitKey; form: SignalSettingsForm }) {
  const { text, setText, commit, problem } = useSignalLimitDraft(limit, form);
  return (
    <Setting
      form={form}
      field={limit}
      label={COPY[limit].label}
      note={COPY[limit].help}
      problem={problem}
    >
      {(ids) => (
        <input
          {...ids}
          type="number"
          min={SIGNAL_LIMITS[limit].min}
          max={SIGNAL_LIMITS[limit].max}
          value={text}
          onChange={(e) => setText(e.target.value)}
          onBlur={commit}
          onKeyDown={(e) => {
            if (e.key === 'Enter') commit();
          }}
          className={`${FIELD} w-20`}
        />
      )}
    </Setting>
  );
}
