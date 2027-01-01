import {
  BILLING_EVENTS_COPY,
  RATE_LABELS,
  billingEventLines,
  billingEventTitle,
  rateHint,
  rateValue,
} from '@shared/utils/billingEvents';
import type { useBillingEvents } from '@shared/hooks/useBillingEvents';
import { Row, Section } from './CostSection';

/** Nothing for a project without a Stripe account. */
export default function ProjectBillingEvents({
  billing,
}: {
  billing: ReturnType<typeof useBillingEvents>;
}) {
  const { data } = billing;
  if (billing.failed && !data) {
    return (
      <p className="text-sm text-red-400" role="alert" data-testid="billing-events-failed">
        {BILLING_EVENTS_COPY.failed}{' '}
        <button type="button" className="underline" onClick={() => void billing.reload()}>
          {BILLING_EVENTS_COPY.retry}
        </button>
      </p>
    );
  }
  if (!data?.connected) return null;
  const { events, total, rates, problem } = data;
  return (
    <>
      <Section title={BILLING_EVENTS_COPY.title} testId="billing-events">
        <p className="text-xs text-gray-500">{BILLING_EVENTS_COPY.hint}</p>
        {problem && (
          <p className="text-sm text-amber-300" data-testid="billing-events-problem">
            {problem}
          </p>
        )}
        {data.sharedAccount && (
          <p className="text-xs text-amber-300">{BILLING_EVENTS_COPY.shared}</p>
        )}
        {events.length > 0 ? (
          <ul className="space-y-3">
            {events.map((e) => (
              <li
                key={`${e.kind} ${e.id}`}
                className="break-words text-sm text-gray-200"
                data-testid="billing-event"
              >
                {billingEventTitle(e)}
                {billingEventLines(e).map((line) => (
                  <span key={line} className="block text-xs text-gray-400">
                    {line}
                  </span>
                ))}
                <a
                  href={e.link}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-xs text-sky-400 underline"
                >
                  {BILLING_EVENTS_COPY.open}
                </a>
              </li>
            ))}
          </ul>
        ) : (
          !problem && <p className="text-xs text-gray-400">{BILLING_EVENTS_COPY.none}</p>
        )}
        {total > events.length && (
          <p className="text-xs text-gray-500">
            {total - events.length} earlier ones are not shown.
          </p>
        )}
        <p className="text-xs text-gray-400">{BILLING_EVENTS_COPY.who}</p>
        <p className="text-xs text-gray-400" data-testid="billing-events-escalations">
          {BILLING_EVENTS_COPY.escalations}
        </p>
      </Section>

      <Section title={BILLING_EVENTS_COPY.rates} testId="billing-rates">
        <p className="text-xs text-gray-500">{BILLING_EVENTS_COPY.ratesHint}</p>
        <ul className="space-y-2">
          {rates.map((r) => (
            <Row
              key={r.kind}
              title={RATE_LABELS[r.kind]}
              hint={rateHint(r)}
              value={rateValue(r)}
              testId={`billing-rate-${r.kind}`}
            />
          ))}
        </ul>
        <form
          className="flex flex-wrap items-end gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            void billing.saveLevels();
          }}
        >
          {rates.map(({ kind }) => (
            <label key={kind} className="space-y-1 text-xs text-gray-400">
              <span className="block">{RATE_LABELS[kind]}, level in %</span>
              <input
                inputMode="decimal"
                value={billing.levelText(kind)}
                disabled={billing.locked}
                onChange={(e) => billing.setLevelText(kind, e.target.value)}
                className="w-28 rounded-lg border border-gray-700 bg-gray-900 px-3 py-1.5 text-sm text-gray-100 disabled:opacity-50"
                data-testid={`billing-level-${kind}`}
              />
            </label>
          ))}
          {data.canChange && (
            <button
              type="submit"
              disabled={billing.locked || !billing.changed}
              className="rounded-lg bg-gray-700 px-3 py-1.5 text-xs text-white hover:bg-gray-600 disabled:cursor-not-allowed disabled:opacity-50"
              data-testid="billing-levels-save"
            >
              {BILLING_EVENTS_COPY.save}
            </button>
          )}
        </form>
        {billing.problem && (
          <p className="text-xs text-red-400" role="alert">
            {billing.problem}
          </p>
        )}
      </Section>
    </>
  );
}
