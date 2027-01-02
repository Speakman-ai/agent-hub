import { useState, type FormEvent } from 'react';
import {
  billingConnectionSourceFrom,
  useBillingConnection,
  useStripeForm,
} from '@shared/hooks/useBillingConnection';
import {
  BILLING_CONNECTION_POLL_MS,
  BILLING_COPY,
  STRIPE_KEY_LABELS,
  STRIPE_KEY_NAMES,
  STRIPE_KEY_PERMISSIONS,
  STRIPE_MODES,
  STRIPE_MODE_LABELS,
  billingRequestNote,
  connectionBadge,
  connectSteps,
  disconnectConfirm,
  lastCheckNote,
  managedPaymentsNote,
  refusalNote,
  sharedAccountWarning,
  unconfirmedWritesNote,
  type StripeConnectionWire,
  type StripeMode,
} from '@shared/utils/billingConnection';
import { BILLING_EVENTS_COPY } from '@shared/utils/billingEvents';
import { useVisibleIntervalRefresh } from '../hooks/useVisibleIntervalRefresh';
import { api } from '../utils/api';
import ProjectBillingPlans from './ProjectBillingPlans';

const source = billingConnectionSourceFrom(api);
type Billing = ReturnType<typeof useBillingConnection>;

const BUTTON =
  'rounded-lg px-3 py-1.5 text-xs text-white transition-colors disabled:cursor-not-allowed disabled:opacity-50';
const GRAY = `${BUTTON} bg-gray-700 hover:bg-gray-600`;
const BLUE = `${BUTTON} bg-blue-600 hover:bg-blue-500`;
const TONE = {
  none: 'bg-gray-800 text-gray-300',
  ok: 'bg-emerald-900/60 text-emerald-300',
  error: 'bg-red-900/60 text-red-300',
};
const INPUT =
  'w-full rounded-lg border border-gray-700 bg-gray-900 px-3 py-1.5 text-sm text-gray-100';

function Walkthrough({ mode, webhookUrl }: { mode: StripeMode; webhookUrl: string | null }) {
  return (
    <div className="space-y-3" data-testid={`billing-steps-${mode}`}>
      <ol className="list-decimal space-y-1 break-words pl-5 text-xs text-gray-300">
        {connectSteps(mode, webhookUrl).map((step) => (
          <li key={step}>{step}</li>
        ))}
      </ol>
      <div className="grid gap-3 sm:grid-cols-2">
        {STRIPE_KEY_NAMES.map((name) => (
          <table key={name} className="text-left text-xs" data-testid={`billing-levels-${name}`}>
            <caption className="text-left font-medium text-gray-200">
              {STRIPE_KEY_LABELS[name]}
            </caption>
            <tbody>
              {STRIPE_KEY_PERMISSIONS[name].map((p) => (
                <tr key={p.permission} className="align-top">
                  <td className="pr-3 text-gray-300">{p.permission}</td>
                  <td className="pr-3 font-semibold text-gray-100">{p.level}</td>
                  <td className="text-gray-500">{p.why}</td>
                </tr>
              ))}
            </tbody>
          </table>
        ))}
      </div>
      <p className="text-xs text-gray-500">{BILLING_COPY.permissions}</p>
    </div>
  );
}

function SecretInput({
  label,
  value,
  onChange,
  disabled,
  testId,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  disabled: boolean;
  testId: string;
}) {
  return (
    <label className="block space-y-1 text-xs text-gray-400">
      <span>{label}</span>
      <input
        type="password"
        autoComplete="new-password"
        spellCheck={false}
        value={value}
        disabled={disabled}
        onChange={(e) => onChange(e.target.value)}
        data-testid={testId}
        className={INPUT}
      />
    </label>
  );
}

function ConnectForm({
  mode,
  billing,
  onDone,
  onCancel,
}: {
  mode: StripeMode;
  billing: Billing;
  onDone: () => void;
  onCancel: () => void;
}) {
  const refusal = billing.refusalOf(mode);
  const form = useStripeForm(mode, refusal, billing.connect, onDone);
  const { values: v, set } = form;
  const { locked } = billing;
  const box = (name: 'levelsConfirmed' | 'managedPayments', text: string) => (
    <label className="flex items-start gap-2 text-xs text-gray-300">
      <input
        type="checkbox"
        checked={v[name]}
        disabled={locked}
        onChange={(e) => set({ [name]: e.target.checked })}
        data-testid={`billing-${name}-${mode}`}
        className="mt-0.5"
      />
      <span>{text}</span>
    </label>
  );
  const submit = (e: FormEvent) => {
    e.preventDefault();
    void form.submit();
  };
  return (
    <form className="space-y-3" onSubmit={submit} data-testid={`billing-form-${mode}`}>
      <SecretInput
        label={BILLING_COPY.hubKey}
        value={v.hubKey}
        onChange={(hubKey) => set({ hubKey })}
        disabled={locked}
        testId={`billing-hub-key-${mode}`}
      />
      <SecretInput
        label={BILLING_COPY.appKey}
        value={v.appKey}
        onChange={(appKey) => set({ appKey })}
        disabled={locked}
        testId={`billing-app-key-${mode}`}
      />
      <SecretInput
        label={BILLING_COPY.webhookSecret}
        value={v.webhookSecret}
        onChange={(webhookSecret) => set({ webhookSecret })}
        disabled={locked}
        testId={`billing-webhook-${mode}`}
      />
      {form.asksAccount && (
        <label className="block space-y-1 text-xs text-gray-400">
          <span>{BILLING_COPY.accountId}</span>
          <input
            value={v.accountId}
            disabled={locked}
            onChange={(e) => set({ accountId: e.target.value })}
            data-testid={`billing-account-${mode}`}
            className={INPUT}
          />
          <span className="block text-gray-500">{BILLING_COPY.accountIdHint}</span>
        </label>
      )}
      {box('levelsConfirmed', BILLING_COPY.levels)}
      {box(
        'managedPayments',
        mode === 'live' ? BILLING_COPY.managedLive : BILLING_COPY.managedSandbox,
      )}
      <div className="flex flex-wrap gap-2">
        <button
          type="submit"
          className={BLUE}
          disabled={locked || !form.ready}
          data-testid={`billing-submit-${mode}`}
        >
          {billing.busy ? BILLING_COPY.working : BILLING_COPY.submit}
        </button>
        {form.confirmShared && (
          <button
            type="button"
            className={`${BUTTON} bg-amber-700 hover:bg-amber-600`}
            disabled={locked}
            onClick={() => void form.confirmShared?.()}
            data-testid={`billing-share-${mode}`}
          >
            {BILLING_COPY.shareConfirm}
          </button>
        )}
        <button type="button" className={GRAY} onClick={onCancel}>
          {BILLING_COPY.cancel}
        </button>
      </div>
    </form>
  );
}

function WebhookSecret({ c, billing }: { c: StripeConnectionWire; billing: Billing }) {
  const [secret, setSecret] = useState('');
  const save = async () => {
    if (await billing.saveWebhook(c.mode, secret)) setSecret('');
  };
  return (
    <div className="space-y-2">
      <p className="text-xs text-gray-400">
        {c.hasWebhookSecret ? BILLING_COPY.webhookStored : BILLING_COPY.webhookMissing}
      </p>
      <div className="flex flex-wrap items-end gap-2">
        <div className="min-w-0 flex-1 basis-56">
          <SecretInput
            label={BILLING_COPY.webhookSecret}
            value={secret}
            onChange={setSecret}
            disabled={billing.locked}
            testId={`billing-webhook-only-${c.mode}`}
          />
        </div>
        <button
          type="button"
          className={GRAY}
          disabled={billing.locked || !secret.trim()}
          onClick={() => void save()}
          data-testid={`billing-webhook-save-${c.mode}`}
        >
          {BILLING_COPY.saveWebhook}
        </button>
      </div>
    </div>
  );
}

function Mode({
  mode,
  billing,
  webhookUrl,
}: {
  mode: StripeMode;
  billing: Billing;
  webhookUrl: string | null;
}) {
  const [open, setOpen] = useState<'form' | 'disconnect' | null>(null);
  const c = billing.data![mode];
  const { locked } = billing;
  const problem = billing.problemOf(mode);
  const confirm = disconnectConfirm(mode);
  const badge = connectionBadge(c);
  const writes = c && unconfirmedWritesNote(c);
  return (
    <section
      className="space-y-3 border-t border-gray-800 pt-4"
      aria-label={STRIPE_MODE_LABELS[mode]}
      data-testid={`billing-${mode}`}
    >
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="text-sm font-medium text-gray-200">{STRIPE_MODE_LABELS[mode]}</h3>
        <span
          className={`rounded px-1.5 py-0.5 text-xs ${TONE[badge.tone]}`}
          data-testid={`billing-state-${mode}`}
        >
          {badge.label}
        </span>
      </div>
      <p className="text-xs text-gray-500">
        {mode === 'live' ? BILLING_COPY.liveHint : BILLING_COPY.sandboxHint}
      </p>
      {c && (
        <div className="space-y-1 break-words text-xs text-gray-400">
          <p>
            <span className="text-gray-200">{c.accountId}</span>, {STRIPE_KEY_LABELS.hub} ending in{' '}
            {c.hubKeyLast4}, {STRIPE_KEY_LABELS.app} ending in {c.appKeyLast4}
          </p>
          {[...c.problems, ...c.refusals.map(refusalNote)].map((p) => (
            <p key={p} className="text-red-400">
              {p}
            </p>
          ))}
          <p className={c.managedPayments.state === 'off' && mode === 'live' ? 'text-red-400' : ''}>
            {BILLING_COPY.managedPayments}: {managedPaymentsNote(c.managedPayments, c.refusals)}
          </p>
          <p>
            {BILLING_COPY.lastCheck}: {lastCheckNote(c.lastCheck)}
          </p>
          {c.appHasKey === false && <p className="text-amber-400">{BILLING_COPY.appWithoutKey}</p>}
          {writes && (
            <p className="text-amber-400" data-testid={`billing-writes-${mode}`}>
              {writes}
            </p>
          )}
          {c.sharedWith.length > 0 && (
            <p className="text-amber-400">{sharedAccountWarning(c.sharedWith)}</p>
          )}
        </div>
      )}
      {c && <WebhookSecret c={c} billing={billing} />}
      {(!c || open === 'form') && <Walkthrough mode={mode} webhookUrl={webhookUrl} />}
      {open === 'form' && (
        <>
          {c && <p className="text-xs text-amber-400">{BILLING_COPY.replaceHint}</p>}
          <ConnectForm
            mode={mode}
            billing={billing}
            onDone={() => setOpen(null)}
            onCancel={() => setOpen(null)}
          />
        </>
      )}
      {open === 'disconnect' && c && (
        <div role="alertdialog" aria-label={confirm.title} className="space-y-2">
          <p className="text-sm text-gray-100">{confirm.title}</p>
          <p className="text-xs text-gray-400">{confirm.message}</p>
          <div className="flex gap-2">
            <button
              type="button"
              className={`${BUTTON} bg-red-600 hover:bg-red-500`}
              disabled={locked}
              onClick={() => void billing.disconnect(mode).then(() => setOpen(null))}
              data-testid={`billing-disconnect-confirm-${mode}`}
            >
              {confirm.action}
            </button>
            <button type="button" className={GRAY} onClick={() => setOpen(null)}>
              {BILLING_COPY.cancel}
            </button>
          </div>
        </div>
      )}
      {open === null && (
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            className={c ? GRAY : BLUE}
            disabled={locked}
            onClick={() => setOpen('form')}
            data-testid={`billing-connect-${mode}`}
          >
            {c ? BILLING_COPY.replace : BILLING_COPY.connect}
          </button>
          {c && (
            <button
              type="button"
              className={GRAY}
              disabled={locked}
              onClick={() => setOpen('disconnect')}
              data-testid={`billing-disconnect-${mode}`}
            >
              {BILLING_COPY.disconnect}
            </button>
          )}
        </div>
      )}
      {problem && (
        <p
          className="break-words text-xs text-red-400"
          role="alert"
          data-testid={`billing-problem-${mode}`}
        >
          {problem}
        </p>
      )}
    </section>
  );
}

/**
 * The Stripe account of the app, live and sandbox. Renders nothing for a project created
 * without the self-running option.
 */
export default function ProjectBillingSettings({
  project,
  revision,
}: {
  project: { id: string; autonomy?: unknown };
  /** The project list. A new one means something changed on the server. */
  revision?: unknown;
}) {
  const billing = useBillingConnection(source, project, revision);
  useVisibleIntervalRefresh(billing.reload, BILLING_CONNECTION_POLL_MS, {
    enabled: !!project.autonomy,
  });
  if (!project.autonomy) return null;
  const { data } = billing;
  if (!data) {
    return billing.failed ? (
      <p className="text-xs text-red-400" role="alert">
        {BILLING_COPY.loadFailed}{' '}
        <button type="button" className="underline" onClick={() => void billing.reload()}>
          {BILLING_COPY.retry}
        </button>
      </p>
    ) : (
      <p className="text-xs text-gray-500">{BILLING_COPY.loading}</p>
    );
  }
  const note = billingRequestNote(data.request);
  const problem = billing.problemOf(null);
  return (
    <div className="space-y-4" data-testid="project-billing">
      <p className="text-xs text-gray-400" data-testid="billing-escalations">
        {BILLING_EVENTS_COPY.escalations}
      </p>
      {!data.canChange && (
        <p className="text-xs text-amber-400" data-testid="billing-read-only">
          {BILLING_COPY.readOnly}
        </p>
      )}
      {note && (
        <p className="text-xs text-amber-400" data-testid="billing-request">
          {note}
        </p>
      )}
      {STRIPE_MODES.map((mode) => (
        <Mode key={mode} mode={mode} billing={billing} webhookUrl={data.webhookUrl} />
      ))}
      {(data.live || data.sandbox) && (
        <button
          type="button"
          className={GRAY}
          disabled={billing.locked}
          onClick={() => void billing.check()}
          data-testid="billing-check"
        >
          {BILLING_COPY.check}
        </button>
      )}
      {problem && (
        <p className="text-xs text-red-400" role="alert">
          {problem}
        </p>
      )}
      <ProjectBillingPlans project={project} revision={data} onChanged={billing.reload} />
    </div>
  );
}
