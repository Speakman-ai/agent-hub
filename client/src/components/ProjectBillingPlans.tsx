import { useState, type FormEvent, type ReactNode } from 'react';
import {
  billingPlansSourceFrom,
  useBillingPlans,
  usePlanForm,
  type BillingPlansState,
} from '@shared/hooks/useBillingPlans';
import { BILLING_CONNECTION_POLL_MS } from '@shared/utils/billingConnection';
import {
  PLANS_COPY,
  PLAN_BILLING_LABELS,
  PLAN_CHANGE_STATE_LABELS,
  PLAN_CURRENCY_IDS,
  PLAN_FORM_FIELDS,
  PLAN_TAX_CODES,
  PLAN_TAX_CODE_IDS,
  billingChoices,
  changeNote,
  isOpenChange,
  planLines,
  planPriceText,
  type PlanAppState,
  type PlanForm,
  type PlanWire,
} from '@shared/utils/billingPlans';
import { useVisibleIntervalRefresh } from '../hooks/useVisibleIntervalRefresh';
import { api } from '../utils/api';

const source = billingPlansSourceFrom(api);

const BUTTON =
  'rounded-lg px-3 py-1.5 text-xs text-white transition-colors disabled:cursor-not-allowed disabled:opacity-50';
const GRAY = `${BUTTON} bg-gray-700 hover:bg-gray-600`;
const BLUE = `${BUTTON} bg-blue-600 hover:bg-blue-500`;
const INPUT =
  'w-full rounded-lg border border-gray-700 bg-gray-900 px-3 py-1.5 text-sm text-gray-100';

const Labelled = ({ label, children }: { label: string; children: ReactNode }) => (
  <label className="block space-y-1 text-xs text-gray-400">
    <span>{label}</span>
    {children}
  </label>
);

function Editor({
  plan,
  plans,
  onDone,
}: {
  plan: PlanWire | null;
  plans: BillingPlansState;
  onDone: () => void;
}) {
  const { form, wrong, set, submit } = usePlanForm(plan, plans.change, onDone);
  const { locked } = plans;
  const id = plan?.id ?? 'new';
  const paid = form.billing !== 'free';
  const text = (field: keyof PlanForm, label: string) => (
    <Labelled key={field} label={label}>
      <input
        value={form[field]}
        disabled={locked}
        onChange={(e) => set({ [field]: e.target.value })}
        data-testid={`plan-${field}-${id}`}
        className={INPUT}
      />
    </Labelled>
  );
  const select = <T extends string>(
    field: keyof PlanForm,
    label: string,
    options: ReadonlyArray<readonly [T, string]>,
  ) => (
    <Labelled label={label}>
      <select
        value={form[field]}
        disabled={locked}
        onChange={(e) => set({ [field]: e.target.value })}
        data-testid={`plan-${field}-${id}`}
        className={INPUT}
      >
        {options.map(([value, name]) => (
          <option key={value} value={value}>
            {name}
          </option>
        ))}
      </select>
    </Labelled>
  );
  const fields = (limit: boolean) =>
    PLAN_FORM_FIELDS.filter((f) => f.limit === limit).map((f) => text(f.field, f.label));
  return (
    <form
      className="space-y-3"
      onSubmit={(e: FormEvent) => {
        e.preventDefault();
        void submit();
      }}
      data-testid={`plan-form-${id}`}
    >
      <div className="grid gap-3 sm:grid-cols-2">
        {text('name', PLANS_COPY.name)}
        {select(
          'billing',
          PLANS_COPY.billing,
          billingChoices(plan).map((b) => [b, PLAN_BILLING_LABELS[b]] as const),
        )}
        {paid && (
          <>
            {fields(false)}
            {select(
              'currency',
              PLANS_COPY.currency,
              PLAN_CURRENCY_IDS.map((c) => [c, c.toUpperCase()] as const),
            )}
            {select(
              'taxCode',
              PLANS_COPY.taxCode,
              PLAN_TAX_CODE_IDS.map((c) => [c, PLAN_TAX_CODES[c]] as const),
            )}
          </>
        )}
      </div>
      {paid && (
        <fieldset className="space-y-2">
          <legend className="text-xs font-medium text-gray-200">{PLANS_COPY.limits}</legend>
          <p className="text-xs text-gray-500">{PLANS_COPY.limitsHint}</p>
          <div className="grid gap-3 sm:grid-cols-2">{fields(true)}</div>
        </fieldset>
      )}
      {text('reason', PLANS_COPY.reason)}
      {(wrong ?? plans.problem) && (
        <p className="text-xs text-red-400" role="alert" data-testid={`plan-problem-${id}`}>
          {wrong ?? plans.problem}
        </p>
      )}
      <div className="flex gap-2">
        <button
          type="submit"
          className={BLUE}
          disabled={locked || !form.name.trim()}
          data-testid={`plan-save-${id}`}
        >
          {plans.busy ? PLANS_COPY.saving : PLANS_COPY.save}
        </button>
        <button type="button" className={GRAY} onClick={onDone}>
          {PLANS_COPY.cancel}
        </button>
      </div>
    </form>
  );
}

function Plan({
  plan,
  app,
  plans,
  open,
  setOpen,
}: {
  plan: PlanWire;
  app: PlanAppState;
  plans: BillingPlansState;
  open: string | null;
  setOpen: (open: string | null) => void;
}) {
  const archiving = open === `archive:${plan.id}`;
  return (
    <li
      className="space-y-2 rounded-lg border border-gray-800 p-3"
      data-testid={`plan-${plan.id}`}
      aria-label={plan.values.name}
    >
      <p className="break-words text-sm text-gray-100">
        <span className="font-medium">{plan.values.name}</span> {planPriceText(plan.values)}
      </p>
      <div className="space-y-1 break-words text-xs text-gray-400">
        {planLines(plan, app).map((line) => (
          <p key={line}>{line}</p>
        ))}
      </div>
      {open === plan.id && <Editor plan={plan} plans={plans} onDone={() => setOpen(null)} />}
      {archiving && (
        <div role="alertdialog" aria-label={PLANS_COPY.archiveTitle} className="space-y-2">
          <p className="text-sm text-gray-100">{PLANS_COPY.archiveTitle}</p>
          <p className="text-xs text-gray-400">{PLANS_COPY.archiveText}</p>
          <div className="flex gap-2">
            <button
              type="button"
              className={`${BUTTON} bg-red-600 hover:bg-red-500`}
              disabled={plans.locked}
              onClick={() =>
                void plans.change({ action: 'archive', planId: plan.id }).then(() => setOpen(null))
              }
              data-testid={`plan-archive-confirm-${plan.id}`}
            >
              {PLANS_COPY.archive}
            </button>
            <button type="button" className={GRAY} onClick={() => setOpen(null)}>
              {PLANS_COPY.cancel}
            </button>
          </div>
        </div>
      )}
      {open !== plan.id && !archiving && (
        <div className="flex gap-2">
          <button
            type="button"
            className={GRAY}
            disabled={plans.locked}
            onClick={() => setOpen(plan.id)}
            data-testid={`plan-edit-${plan.id}`}
          >
            {PLANS_COPY.edit}
          </button>
          <button
            type="button"
            className={GRAY}
            disabled={plans.locked}
            onClick={() => setOpen(`archive:${plan.id}`)}
            data-testid={`plan-archive-${plan.id}`}
          >
            {PLANS_COPY.archive}
          </button>
        </div>
      )}
    </li>
  );
}

/** What the app sells, inside the Payments settings. */
export default function ProjectBillingPlans({
  project,
  revision,
  onChanged,
}: {
  project: { id: string; autonomy?: unknown };
  /** How the Stripe account stands. What can be sold depends on it, so a new one loads again. */
  revision?: unknown;
  /** After every try to change a plan, which can show what the Hub key lacks. */
  onChanged: () => unknown;
}) {
  const plans = useBillingPlans(source, project, revision, onChanged);
  /** `new`, a plan that is edited, or `archive:<id>`. */
  const [open, setOpen] = useState<string | null>(null);
  useVisibleIntervalRefresh(plans.reload, BILLING_CONNECTION_POLL_MS, {
    enabled: !!project.autonomy,
  });
  if (!project.autonomy) return null;
  const { data } = plans;
  const editing = open !== null && !open.startsWith('archive:');
  return (
    <section
      className="space-y-3 border-t border-gray-800 pt-4"
      aria-label={PLANS_COPY.title}
      data-testid="project-plans"
    >
      <h3 className="text-sm font-medium text-gray-200">{PLANS_COPY.title}</h3>
      <p className="text-xs text-gray-500">{PLANS_COPY.intro}</p>
      {!data && !plans.failed && <p className="text-xs text-gray-500">{PLANS_COPY.loading}</p>}
      {!data && plans.failed && (
        <p className="text-xs text-red-400" role="alert">
          {PLANS_COPY.loadFailed}{' '}
          <button type="button" className="underline" onClick={() => void plans.reload()}>
            {PLANS_COPY.retry}
          </button>
        </p>
      )}
      {data && (
        <>
          {data.mode !== 'live' && (
            <p className="text-xs text-amber-400">
              {data.mode === null ? PLANS_COPY.noAccount : PLANS_COPY.sandboxOnly}
            </p>
          )}
          {data.plans.length === 0 ? (
            <p className="text-xs text-gray-400" data-testid="plans-none">
              {PLANS_COPY.none}
            </p>
          ) : (
            <p className="text-xs text-gray-400">{PLANS_COPY.newSubscribers}</p>
          )}
          <ul className="space-y-3">
            {data.plans.map((plan) => (
              <Plan key={plan.id} {...{ plan, plans, open, setOpen }} app={data.app} />
            ))}
          </ul>
          {open === 'new' ? (
            <Editor plan={null} plans={plans} onDone={() => setOpen(null)} />
          ) : (
            <button
              type="button"
              className={BLUE}
              disabled={plans.locked}
              onClick={() => setOpen('new')}
              data-testid="plan-add"
            >
              {PLANS_COPY.add}
            </button>
          )}
          {plans.problem && !editing && (
            <p className="text-xs text-red-400" role="alert" data-testid="plans-problem">
              {plans.problem}
            </p>
          )}
          {data.changes.length > 0 && (
            <div className="space-y-2">
              <h4 className="text-xs font-medium text-gray-200">{PLANS_COPY.changes}</h4>
              <ul className="space-y-2">
                {data.changes.map((c) => (
                  <li
                    key={c.id}
                    className="break-words text-xs text-gray-400"
                    data-testid={`plan-change-${c.id}`}
                  >
                    <p>
                      <span className={isOpenChange(c.state) ? 'text-amber-400' : 'text-gray-200'}>
                        {PLAN_CHANGE_STATE_LABELS[c.state]}:
                      </span>{' '}
                      {c.text}
                    </p>
                    <p className="text-gray-500">{changeNote(c)}</p>
                    {isOpenChange(c.state) && (
                      <button
                        type="button"
                        className="underline disabled:opacity-50"
                        disabled={plans.locked}
                        onClick={() => void plans.change({ action: 'withdraw', changeId: c.id })}
                        data-testid={`plan-withdraw-${c.id}`}
                      >
                        {PLANS_COPY.withdraw}
                      </button>
                    )}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </>
      )}
    </section>
  );
}
