import {
  REVENUE_COPY,
  compareLines,
  moneyLines,
  otherAccountsText,
  planCountText,
  planTitle,
  readUntilText,
  revenueDayText,
  revenuePeriodText,
  subscriptionLines,
  subscriptionNotes,
  type ProjectRevenueWire,
  type RevenueLine,
} from '@shared/utils/projectRevenue';
import { Row, Section } from './CostSection';

function Lines({ lines, testId }: { lines: RevenueLine[]; testId: string }) {
  return (
    <ul className="space-y-2">
      {lines.map(({ key, label, value, hint }) => (
        <Row key={key} title={label} hint={hint} value={value} testId={`${testId}-${key}`} />
      ))}
    </ul>
  );
}

export function RevenueProblem({ onRetry }: { onRetry: () => void }) {
  return (
    <p className="text-sm text-red-400" role="alert" data-testid="revenue-failed">
      {REVENUE_COPY.failed}{' '}
      <button type="button" className="underline" onClick={onRetry}>
        Try again
      </button>
    </p>
  );
}

/** Nothing for a project without a Stripe account. */
export function ProjectRevenueSections({ read }: { read: ProjectRevenueWire }) {
  if (!read.connected) return null;
  const { money, days, subscriptions, plans } = read;
  const otherAccounts = otherAccountsText(read);
  return (
    <>
      <Section title={REVENUE_COPY.compare} testId="revenue-compare">
        <p className="text-xs text-gray-500">{revenuePeriodText(read)}</p>
        <Lines lines={compareLines(read)} testId="revenue-compare" />
        {read.problem ? (
          <p className="text-sm text-amber-300" data-testid="revenue-problem">
            {read.problem}
          </p>
        ) : (
          <p className="text-xs text-gray-500" data-testid="revenue-read-until">
            {readUntilText(read)}
          </p>
        )}
        {read.sharedAccount && (
          <p className="text-xs text-amber-300" data-testid="revenue-shared">
            {REVENUE_COPY.shared}
          </p>
        )}
        {otherAccounts && (
          <p className="text-xs text-amber-300" data-testid="revenue-other-accounts">
            {otherAccounts}
          </p>
        )}
      </Section>

      {money?.map((m) => (
        <Section
          key={m.currency}
          title={
            money.length > 1
              ? `${REVENUE_COPY.income}, ${m.currency.toUpperCase()}`
              : REVENUE_COPY.income
          }
          testId={`revenue-income-${m.currency}`}
        >
          <Lines lines={moneyLines(m)} testId={`revenue-${m.currency}`} />
        </Section>
      ))}

      {money && (
        <Section title={REVENUE_COPY.subscriptions} testId="revenue-subscriptions">
          <Lines lines={subscriptionLines(read)} testId="revenue" />
          {[
            ...(read.subscriptionsProblem ? [read.subscriptionsProblem] : []),
            ...(subscriptions ? subscriptionNotes(subscriptions) : []),
          ].map((note) => (
            <p key={note} className="text-xs text-gray-400">
              {note}
            </p>
          ))}
        </Section>
      )}

      {plans.length > 0 && (
        <Section title={REVENUE_COPY.plans} testId="revenue-plans">
          <ul className="space-y-2">
            {plans.map((plan) => (
              <Row
                key={plan.priceId}
                title={planTitle(plan)}
                hint={plan.priceId}
                value={planCountText(plan)}
              />
            ))}
          </ul>
        </Section>
      )}

      {days && days.length > 0 && (
        <Section title={REVENUE_COPY.days} testId="revenue-days">
          <p className="text-xs text-gray-500">{REVENUE_COPY.daysHint}</p>
          <ul className="space-y-2">
            {days.map((d) => (
              <Row key={`${d.day} ${d.currency}`} title={d.day} value={revenueDayText(d)} />
            ))}
          </ul>
        </Section>
      )}
    </>
  );
}
