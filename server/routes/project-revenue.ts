/**
 * What the app of a self-running project earned. Reading needs what every
 * `/api/projects/:projectId/*` route needs: the project visibility gate in front of the
 * routers answers 404 to anyone who cannot open the project.
 */
import { Router, type Request, type Response } from 'express';
import { projectRevenue, revenueMonth } from '../billing/revenue-figures.js';
import { REVENUE_HISTORY_DAYS } from '../billing/revenue-sync.js';
import { z, registerPath } from '../openapi/registry.js';
import type { RouteDeps } from '../types.js';

const ErrorResponse = z.object({ error: z.string() });
const json = <T extends z.ZodTypeAny>(schema: T) => ({ 'application/json': { schema } });

const PeriodQuery = z.object({
  from: z.iso.date().optional().openapi({
    description: 'First UTC day, `YYYY-MM-DD`. By default the first of the month of `to`.',
  }),
  to: z.iso.date().optional().openapi({ description: 'Last UTC day, included. Default today.' }),
});

const currency = z.string().openapi({ description: 'ISO code in small letters.' });
const amounts = {
  revenue: z.number().int().openapi({
    description: 'What buyers paid, without the sales tax and VAT Stripe withheld.',
  }),
  tax: z.number().int().openapi({ description: 'That tax. It is in no other figure.' }),
  refunds: z.number().int().openapi({ description: 'Positive, on the day of the refund.' }),
  disputes: z.number().int().openapi({
    description: 'Positive. What came back from a dispute that was won is taken off.',
  }),
  fees: z.number().int().openapi({
    description: 'Positive. All fees of Stripe, which does not name the part for Managed Payments.',
  }),
  other: z.number().int().openapi({ description: 'Adjustments that are none of these.' }),
  netIncome: z.number().int().nullable().openapi({
    description:
      '`revenue - refunds - disputes - fees + other`. Null when Stripe booked a kind of entry the Hub does not know.',
  }),
};
const count = z.number().int();

const RevenueResponse = z.object({
  projectId: z.string(),
  from: z.string(),
  to: z.string(),
  connected: z.boolean().openapi({
    description: 'Whether a live Stripe account is connected. Without one only the cost is set.',
  }),
  sharedAccount: z.boolean().openapi({
    description: 'Another project uses the account too, and the figures are of both.',
  }),
  otherAccounts: z
    .array(
      z.object({
        accountId: z.string(),
        connectedAt: z.string(),
        disconnectedAt: z.string().nullable(),
      }),
    )
    .openapi({
      description:
        'When another Stripe account was connected during the period. All figures are of the account that is connected now, and none has anything of these in it.',
    }),
  readUntil: z.string().nullable().openapi({ description: 'Up to when Stripe was read.' }),
  problem: z.string().nullable().openapi({
    description: 'Why the figures of this period are not known. They are null then, never zero.',
  }),
  money: z
    .array(z.object({ currency, ...amounts, payments: count }))
    .nullable()
    .openapi({
      description:
        'One per currency, in its smallest unit. Entries count on the UTC day Stripe booked them.',
    }),
  days: z
    .array(z.object({ day: z.string(), currency, ...amounts }))
    .nullable()
    .openapi({ description: 'Days with entries, newest first.' }),
  subscriptions: z
    .object({
      at: z.string().openapi({ description: 'When the running subscriptions were counted.' }),
      recurring: z
        .array(z.object({ currency, amount: count }))
        .nullable()
        .openapi({
          description:
            'Monthly recurring revenue by currency: subscriptions Stripe has as active, at the price of their plan, a yearly one as a twelfth. Null when one has no fixed price.',
        }),
      payingCustomers: count.openapi({
        description:
          'Customers with a subscription Stripe has as active, at a price. That is no proof that it was paid for, which the Hub cannot see.',
      }),
      running: count,
      ending: count,
      discounted: count,
      taxInclusive: count,
      trialing: count.openapi({ description: 'Trials, which count in none of the others.' }),
      pastDue: count.openapi({ description: 'They count in none of the others either.' }),
    })
    .nullable(),
  subscriptionsProblem: z.string().nullable(),
  changes: z
    .object({
      started: count,
      cancelled: count,
      trialsEnded: count,
      trialsConvertedAtMost: count.openapi({
        description:
          'How many of these subscriptions went on. Whether one was then paid for is on invoices, which the Hub does not read, so it is the most that can have converted.',
      }),
    })
    .nullable(),
  plans: z
    .array(
      z.object({
        priceId: z.string(),
        name: z
          .string()
          .nullable()
          .openapi({ description: 'Of the plan. Null for a price the Hub did not make.' }),
        current: z.boolean().openapi({
          description: 'False for a price new subscribers do not get any more.',
        }),
        currency,
        amount: z.number().nullable(),
        interval: z.enum(['day', 'week', 'month', 'year']),
        intervalCount: count,
        subscriptions: count,
        monthly: count.nullable(),
      }),
    )
    .openapi({ description: 'The running subscriptions by price. Empty for a past period.' }),
  costUsd: z.number().openapi({ description: 'The total cost of the same days, in US dollars.' }),
  costEstimatedUsd: z.number(),
  differenceUsd: z.number().nullable().openapi({
    description: 'Net income less cost. Null unless the account is paid in US dollars only.',
  }),
  differenceProblem: z.string().nullable(),
});

registerPath({
  method: 'get',
  path: '/api/projects/{projectId}/revenue',
  tags: ['Projects'],
  summary: 'What the app of a self-running project earned, beside what it cost',
  description:
    'Only for projects created with the self-running option. Revenue, refunds, disputes, fees, net income and subscriptions of the live Stripe account, for a period and per UTC day. Reads only what the Hub has stored and makes no call to Stripe. It holds no name, address or card of a buyer.',
  request: { params: z.object({ projectId: z.string() }), query: PeriodQuery },
  responses: {
    200: { description: 'The income.', content: json(RevenueResponse) },
    400: { description: 'Not a valid period.', content: json(ErrorResponse) },
    404: {
      description:
        'Unknown project, one the caller cannot open, or one created without the self-running option.',
      content: json(ErrorResponse),
    },
    500: { description: 'The income could not be read.', content: json(ErrorResponse) },
  },
});

const DAY_MS = 86_400_000;

export default function createProjectRevenueRoutes(deps: Pick<RouteDeps, 'findProject'>): Router {
  const router = Router();
  router.get('/api/projects/:projectId/revenue', (req: Request, res: Response) => {
    const project = deps.findProject(String(req.params.projectId));
    if (!project?.autonomy) return res.status(404).json({ error: 'Project not found' });
    const query = PeriodQuery.safeParse(req.query);
    if (!query.success) return res.status(400).json({ error: 'from and to are days: YYYY-MM-DD' });
    const today = revenueMonth().to;
    const to = query.data.to ?? today;
    const from = query.data.from ?? revenueMonth(Date.parse(to)).from;
    const days = (Date.parse(to) - Date.parse(from)) / DAY_MS + 1;
    if (days < 1 || days > REVENUE_HISTORY_DAYS || from > today) {
      return res.status(400).json({
        error: `The period is at least one day and at most ${REVENUE_HISTORY_DAYS}, and does not begin in the future.`,
      });
    }
    try {
      return res.json(projectRevenue(project, { from, to }));
    } catch (err) {
      console.error('[revenue] query failed:', err);
      return res.status(500).json({ error: 'The income could not be read' });
    }
  });
  return router;
}
