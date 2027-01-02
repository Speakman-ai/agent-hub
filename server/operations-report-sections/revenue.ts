/** What the app earned in the period, beside what it cost. */
import { projectRevenue } from '../billing/revenue-figures.js';
import { registerReportSection } from '../operations-report-registry.js';
import { formatUsd } from '../../shared/utils/infraSpend.js';
import type { ReportFigure, ReportItem } from '../../shared/utils/operationsReport.js';
import {
  REVENUE_COPY,
  majorUnits,
  moneyLines,
  moneyText,
  otherAccountsText,
  readUntilText,
  recurringText,
  subscriptionLines,
  subscriptionNotes,
  type RevenueLine,
} from '../../shared/utils/projectRevenue.js';

const DAY_MS = 86_400_000;
const utcDay = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

const item = ({ label, value, hint }: RevenueLine): ReportItem => ({
  title: `${label}: ${value}`,
  ...(hint && { detail: hint }),
});
const list = (title: string, lines: RevenueLine[]) => ({ title, items: lines.map(item), more: 0 });

registerReportSection({
  key: 'revenue',
  title: 'Revenue',
  order: 42,
  read({ project, orgId, from, to, now }) {
    const days = { from: utcDay(from), to: utcDay(to - DAY_MS) };
    const read = projectRevenue(project, days, { orgId, now });
    if (!read?.connected) return null;
    const { money, subscriptions, problem, differenceUsd } = read;
    const otherAccounts = otherAccountsText(read);
    if (!money) {
      return {
        notes: [`The income of this period is not known. ${problem}`],
        facts: ['The income of this period is not known.'],
      };
    }
    const net = money.map((m) =>
      m.netIncome === null ? 'an unknown sum' : moneyText(m.netIncome, m.currency),
    );
    const figures: ReportFigure[] = [
      { key: 'cost', label: 'Cost', value: read.costUsd, unit: 'usd' },
      ...money.flatMap((m): ReportFigure[] =>
        m.currency === 'usd' && m.netIncome !== null
          ? [
              {
                ...{ key: 'net_income', label: 'Net income', unit: 'usd' },
                value: majorUnits(m.netIncome, m.currency),
              },
            ]
          : [],
      ),
      ...(differenceUsd === null
        ? []
        : [
            {
              key: 'difference',
              label: differenceUsd < 0 ? 'Loss' : 'Profit',
              ...{ value: differenceUsd, unit: 'usd' as const },
              note: 'estimate: net income less cost',
            },
          ]),
    ];
    const ended = Date.parse(read.readUntil!) >= to;
    return {
      headline: `${net.join(' and ')} net income`,
      facts: [
        `The app earned ${net.join(' and ')} after refunds, disputes and fees.`,
        ...(differenceUsd === null
          ? []
          : [
              `By estimate that is ${formatUsd(Math.abs(differenceUsd))} ${differenceUsd < 0 ? 'less' : 'more'} than this period cost.`,
            ]),
        ...(subscriptions?.recurring
          ? [`Monthly recurring revenue was ${recurringText(subscriptions)}.`]
          : []),
      ],
      figures,
      lists: [
        ...money.map((m) =>
          list(
            money.length > 1 ? `${REVENUE_COPY.income}, ${m.currency.toUpperCase()}` : 'Income',
            moneyLines(m),
          ),
        ),
        list(REVENUE_COPY.subscriptions, subscriptionLines(read)),
      ],
      notes: [
        ...(otherAccounts ? [otherAccounts] : []),
        ...(ended ? [] : [`${readUntilText(read)} Later payments are not in this report.`]),
        ...(read.differenceProblem ? [read.differenceProblem] : []),
        ...(read.subscriptionsProblem ? [read.subscriptionsProblem] : []),
        ...(subscriptions ? subscriptionNotes(subscriptions) : []),
        ...(read.sharedAccount ? [REVENUE_COPY.shared] : []),
      ],
    };
  },
});
