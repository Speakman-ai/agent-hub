# What an app earns

How the Hub turns the Stripe account of a self-running project into revenue, net income, monthly recurring revenue and customers, and sets it beside what the project costs. Shown on the Costs and revenue page (`GET /api/projects/:projectId/revenue`), in the operations report and to the product owner, and usable as the measure of a goal. Only the live account counts. Connecting it is in [stripe-connection.md](stripe-connection.md).

## What Stripe puts in the seller's account

Read 2027-01-01, links below. With Managed Payments, Stripe sells to the buyer and the seller's account holds the sale.

- **The ledger is the list of balance transactions.** Each movement of money is one, with an id, a time, `amount`, `fee` and `net` (`amount - fee`), in the currency the account is settled in. They do not change after they are booked, except from `pending` to `available`.
- **Tax is inside `fee`.** The charge is booked with the tax in `amount`. Stripe withholds it "when the payment completes", and its reports say that the fee column "includes both Stripe fees and withheld tax". In the API it is the part of `fee_details` with the type `withheld_tax`.
- **The Managed Payments fee has no type of its own.** `fee_details` knows `stripe_fee` for all of Stripe's fees. So there is one figure for fees.
- **A refund** is an entry of its own on the day it is made. In some jurisdictions Stripe keeps the tax of a refunded payment, and the seller bears it.
- **A dispute** is an `adjustment` whose source is the dispute, with its fee. A dispute that is won is another one, which brings the money back, sometimes weeks later and even after it was lost.

Stripe's docs do not show an example of a Managed Payments entry, and do not say in which field the tax of a refund comes back. The Hub takes a negative `withheld_tax` off the refund. If Stripe books it elsewhere, it shows as an adjustment ("Other entries"): the split would differ and net income would still be right, because it is the sum of `net`.

## The figures

One rule for the day: an entry counts on the UTC day Stripe booked it. A refund in December of a payment in November lowers December.

| Figure                    | What it is                                                                                                                           |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| Revenue                   | What buyers paid, without the tax Stripe withheld. A payment that was booked and then failed is taken off on the day it failed       |
| Refunds                   | What went back to buyers, less refunds that failed. Without tax where Stripe returns it                                              |
| Disputes                  | What banks took back, less what came back from disputes that were won                                                                |
| Stripe fees               | Everything Stripe kept but the tax: processing, Managed Payments, disputes, payouts, other services                                  |
| Other entries             | Adjustments that are none of these. Shown when there are any                                                                         |
| Net income                | Revenue less refunds, disputes and fees, plus other entries. Payouts, top-ups and reserves are the seller's own money and not in it  |
| Profit or loss            | Net income less the total cost of the same days. An estimate, because hosting and database costs are                                 |
| Monthly recurring revenue | Subscriptions Stripe has as active, at the price of their plan, per month. A yearly one is a twelfth of its price. Not what was paid |
| Paying customers          | Customers with at least one of these subscriptions. Buyers of one-time purchases are not included                                    |
| New subscriptions         | Made in the period, with trials and free plans. Without checkouts that were not finished                                             |
| Cancelled subscriptions   | Ended in the period, with trials and free plans                                                                                      |
| Trial conversions         | Trials that ended in the period, and how many went on. That is the most that can have converted                                      |

Which subscriptions count as running: `active`, with a price and with collection not paused. One cancelled for the end of its period counts until then. Trials, free plans, `past_due`, `unpaid`, `paused` and `incomplete` do not count. Stripe's own figure differs in two ways: it has `past_due` in it, and drops a cancelled one at once.

**No figure says that a certain subscription was paid for.** That is on its invoices, which the Hub key may not read, and nothing else stands for it. Do not add a rule that tries:

- Stripe has a subscription as `active` before it collects, and for days while a bank payment is processing.
- An invoice can be paid from a credit of the customer or outside of Stripe. Then there is no charge.
- A charge does not name what it was for. The customer can have bought something else, for the same price, at any time.

So recurring revenue and paying customers follow Stripe's status, and the page, the report, the product owner's input and the measures of a goal say so. A trial that went on is shown as "at most" a conversion. What was really paid is in Revenue, from the ledger, as a sum.

**Running subscriptions by price** have the name of the plan, from the list in [plans-and-prices.md](plans-and-prices.md), and say when the price is an earlier one of that plan. A price the Hub did not make is shown without a name.

**Counts of a period do not change afterwards.** They use when a subscription was made and when it ended, and no price or status of today: a plan that becomes free later does not take a subscription out of last month. One thing can still change: a checkout that was finished the day after it began counts on the day it began. Stripe shows only the latest trial of a subscription, so each trial is stored when it is seen to end, with whether the subscription went on.

An entry of a type the Hub does not know makes the net income of its period unknown.

### What the Hub key cannot read

The key has no access to coupons and invoices, and is not to get it. So:

- **Discounts.** Monthly recurring revenue is at the full price of the plan. The page says how many subscriptions have a discount. Revenue is what was paid, so it has the discount in it.
- **Tax inside a price** (`tax_behavior: inclusive`) is not taken off monthly recurring revenue. The page says how many subscriptions have such a price, as far as the price itself says so. Prices that add tax do not have the problem.
- **Failed renewals** are seen by the status `past_due` of the subscription, which also stands for a payment that was not tried. One that failed and was paid between two rounds is missed. Each unpaid invoice counts once, however often Stripe tries it again. `recovered` means that the subscription is active again, not that the payment was made: an invoice can also be given up.
- **Trials of a single item** inside a subscription are not recognized. Trials of the whole subscription are.

### A shared account

Stripe does not say which project a payment belongs to. When two projects use one account, each shows the figures of both and says so.

## Currencies

Amounts are integers in the smallest unit of their currency. Most have two decimals, the yen and fifteen others none.

The Hub converts nothing. Cost is in US dollars. When the account is settled in another currency, cost and net income are shown without a difference, and goals are measured in the currency of the account. An account settled in several has one set of figures per currency, and then revenue and monthly recurring revenue cannot measure a goal. Nor can monthly recurring revenue when the plans are priced in another currency than the account is settled in.

## How it is read

The job `revenue-sync` looks every ten minutes for accounts that are due, which is once an hour. It runs while a project is paused, and never in a second Hub. It sends `GET` requests only: the balance (for its currencies), balance transactions, refunds, disputes and subscriptions.

- Rows are stored by Stripe's id, so what is read twice counts once. Forgetting everything and reading again gives the same money figures.
- Balance transactions are read oldest first, 30 days at a time. Each window is stored whole and then marked, so a round that is cut short goes on there. Each round begins two days before the last one ended.
- The first round reads 400 days back. Periods that begin before are unknown.
- Refunds and disputes are read again while they can change, and when the ledger has news of them.
- **No news is lost when a round fails.** Every refund and dispute is stored as it was after the last ledger entry about it from before `records_until`, and only a round that stored all of them moves that mark. What has to be read again is worked out from the stored entries since the mark, so a round that failed after it stored payments, or a Hub that was stopped there, leaves nothing behind.
- An account that was read before this mark was kept has none. Its next round reads all refunds and disputes of the 400 days again, once and by itself, which corrects a dispute that is still shown as lost after the money came back.
- What the running subscriptions came to is stored per day, because Stripe does not say it for a day that is over. Reading again cannot bring those back, nor an earlier trial of a subscription that got another one.
- A request without an answer, a 429 or a 5xx is tried three more times with growing pauses. A round that fails is tried again after 10 minutes, then later and later, up to 6 hours. New keys are tried at once.

Stripe allows at least 10,000 reads a month for an account, and 500 for each payment above that. A round of a small account is five reads, so an hour is as often as is safe together with the daily check of the keys.

**Unknown is not zero.** A period is shown when Stripe was read up to its end, or up to now, give or take three hours. Otherwise every figure and measure is unreadable with the reason, and a goal gets a gap for that day. Zero means that Stripe was read and there was nothing.

## When the Stripe account changes

`stripe_account_history` has which account a project had when, for live and sandbox apart. It is written in the transaction that connects, replaces or disconnects an account (`server/billing/stripe-account-history.ts`), whether or not Stripe is read in between. Nothing else says whether two figures are of one business.

- **Figures are of the account that is connected now**, for the whole period, also of days before it was connected here: they are Stripe's own dates. Nothing of another account is added. When another one was connected during the period, the page, the report and the product owner's input name it with its times.
- **What an earlier account earned stays** under its own id. Going back to it shows its figures again at once, and what happened meanwhile is read from Stripe with the next round.
- **A goal value has its account with it** (`basis` of a measure), and so has the value an epic started with. They compare only when both are from the same account without another one in between. Otherwise the result of the epic is "not known", with that reason, also after going to another account and back. The history of a measure that the product owner reads leaves out values of other accounts.
- **New keys of the same account change nothing**, and nor does disconnecting it and connecting it again.
- **Connections from before the history was kept** begin in it when their present keys were entered. Values stored before have no account, so an epic that was running then ends as "not known".

## Personal data

Stored are ids, amounts, dates, statuses, reasons from Stripe's lists, and prices. No name, address, email or card. The ids of customers serve to count them and to find the plan of a refunded or disputed payment, and are in no answer, report or prompt. Stripe's error texts are not passed on. Everything is deleted with the project.

## For Hub code

- `projectRevenue(project, { from, to })` in `server/billing/revenue-figures.ts`: every figure of a period
- `billingRecords({ orgId, projectId, accountId }, since)` in `server/billing/revenue-store.ts`: refunds, disputes and failed renewals one by one. What is done about them is in [billing-events.md](billing-events.md)
- `shopAccount` and the other makers in `server/preview-fixture/stripe-stand-in-data.ts`: a stand-in account. No test may call Stripe

## Manual check with a real account

Nothing in the repository calls Stripe, so a person does this once, after the first real sale with Managed Payments.

1. In the Stripe Dashboard open Reports, Balance, for the current month and note activity before fees, fees and `withheld_tax`.
2. Open the Costs and revenue page within an hour or two. Expect revenue to be the activity of the payments less the withheld tax, and net income to be the net change from activity.
3. After a first refund, compare again. If the tax of it is under "Other entries", Stripe books it apart from the refund. Report it.

## Sources

- Managed Payments: <https://docs.stripe.com/payments/managed-payments/how-it-works>, <https://docs.stripe.com/payments/managed-payments/set-up>, <https://docs.stripe.com/payments/managed-payments/tax-compliance>, prices: <https://support.stripe.com/questions/managed-payments-pricing>
- The ledger: <https://docs.stripe.com/api/balance_transactions/object>, <https://docs.stripe.com/reports/balance-transaction-types>, <https://docs.stripe.com/reports/reporting-categories>, withheld tax in reports: <https://docs.stripe.com/reports/balance>
- Refunds and disputes: <https://docs.stripe.com/refunds>, <https://docs.stripe.com/api/disputes/object>, <https://docs.stripe.com/disputes/how-disputes-work>
- Subscriptions: <https://docs.stripe.com/api/subscriptions/object>, <https://docs.stripe.com/billing/subscriptions/overview>, Stripe's own monthly recurring revenue: <https://docs.stripe.com/billing/subscriptions/analytics>
- Permissions: <https://docs.stripe.com/keys/permissions-reference>, limits: <https://docs.stripe.com/rate-limits>, pages of a list: <https://docs.stripe.com/api/pagination>
- Currencies: <https://docs.stripe.com/currencies>. The page did not list currencies with three decimals when it was read; those in the code are from their ISO definition
