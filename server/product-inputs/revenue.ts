/** What the app earned this month, for the same days as the costs. Totals and counts only. */
import { projectRevenue, revenueMonth } from '../billing/revenue-figures.js';
import { registerProductInput } from '../product-owner-input-registry.js';
import {
  REVENUE_COPY,
  compareLines,
  moneyLines,
  otherAccountsText,
  planCountText,
  planTitle,
  readUntilText,
  subscriptionLines,
  subscriptionNotes,
  type ProjectRevenueWire,
  type RevenueLine,
} from '../../shared/utils/projectRevenue.js';

const MAX_PLANS = 8;

const line = ({ label, value }: RevenueLine): string => `- ${label.toLowerCase()}: ${value}`;

registerProductInput<ProjectRevenueWire | null>({
  key: 'revenue',
  title: 'Revenue',
  order: 62,
  read: ({ project, now }) => projectRevenue(project, revenueMonth(now), { now }),
  render: (read) => {
    if (!read?.connected) return '';
    const { money, subscriptions, plans } = read;
    if (!money) return `The income of this month is not known. ${read.problem} It is not zero.`;
    const otherAccounts = otherAccountsText(read);
    const notes = [
      ...(otherAccounts ? [otherAccounts] : []),
      ...(read.differenceProblem ? [read.differenceProblem] : []),
      ...(subscriptions ? subscriptionNotes(subscriptions) : []),
      ...(read.sharedAccount ? [REVENUE_COPY.shared] : []),
    ];
    return [
      `From ${read.from} to ${read.to}, in UTC days. ${readUntilText(read)} Tax that Stripe withheld is in no figure. Cost is partly an estimate, and so is the difference.`,
      '',
      // Without the net income, which follows with the cost.
      ...money.flatMap((m) => moneyLines(m).slice(0, -1).map(line)),
      ...compareLines(read).map(line),
      ...subscriptionLines(read).map(line),
      ...plans.slice(0, MAX_PLANS).map((p) => `- ${planTitle(p)}: ${planCountText(p)}`),
      ...(plans.length > MAX_PLANS ? [`- ${plans.length - MAX_PLANS} more prices`] : []),
      ...notes.map((note) => `- ${note}`),
    ].join('\n');
  },
});
