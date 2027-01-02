# Refunds, disputes and failed renewals

What happens to the payments of a self-running project without anyone at the Hub starting it, who is told, and when it becomes work on the app. Shown on the Costs and revenue page (`GET /api/projects/:projectId/billing-events`), in the operations report and to the product owner. Projects created without the option have none of it. The account and its keys are in [stripe-connection.md](stripe-connection.md), the money figures in [revenue.md](revenue.md).

## Who does what

With Managed Payments, Stripe sells to the buyer. Read 2027-01-01, links below.

- **Refunds.** Stripe approves eligible requests without asking the seller, by default, and can refund within 60 days of the payment. The seller can also refund.
- **Disputes.** Stripe decides whether to counter one, hands in evidence and does not ask the seller for more. The seller can add evidence or answer in the Dashboard. The seller pays the disputed amount and the fee for receiving a dispute; Stripe pays the fee for countering one it answers.
- **Questions of buyers.** Stripe answers those about payments. It can pass one on to the seller. Without an answer within 48 hours it may refund without approval.
- **Agents** do none of these, and nor does the Hub. Its Stripe client reads, and writes products and prices only. Neither key holds the permission to refund or to answer a dispute (what the Hub can and cannot check of that is in [stripe-connection.md](stripe-connection.md)). An agent that asks with the `approval` tool is told that the Hub does not do it, and no person is asked (`server/billing/buyer-actions.ts`). It is told so for everything that touches a refund or a dispute and for every message about a payment, unless the request shows that it is something else: a verb of app work whose object is a part of the app ("publish" and "the refund policy page"), news for everyone, or a letter to a partner. A word like page or policy somewhere else in the request shows nothing, and an instruction to do one of these things in the details decides over all of it, also one that names the buyer ("Refund Alice Smith"). Text of the app that is quoted as an example, a heading or a button is no instruction. Names are not looked for, because many are also words: what follows "refund" has to be a word listed in `server/billing/buyer-orders.ts`, which makes of it a part of the app, a condition or what holds for everyone. Anything else counts as somebody, so a harmless sentence with an unlisted word is refused. This is no understanding of the text: an unusual wording can still reach a person, whose yes changes nothing, because neither the Hub nor its keys can refund. So a request it cannot place is refused, not passed on.

## Escalations cannot be read

Stripe's word for a question it passes on is a support escalation. **It is not in the API.** No object, no event type and no permission in Stripe's reference stands for it, and the only channel the documentation names is the support email address of the account ("Stripe uses this email address for all customer support escalations"). So the Hub records none, tells nobody of one and does not guess at them from refunds. The Payments page, the list and the report say where they arrive. Keep the support email address up to date in the Dashboard's business details.

An inquiry (`warning_needs_response`) is something else: a question of the bank, which is a dispute object and is listed.

## Events

Each refund, dispute and failed renewal is one event, by Stripe's id, read from the records of the revenue sync. Nothing is copied, so a dispute that is won later changes its event.

- **Dispute**: amount, reason code, status and `evidence_details.due_by`. An inquiry is named as one.
- **Failed renewal**: one per invoice that was not paid, seen by the status `past_due`. Stripe tries a card up to eight times in two weeks by default, and those tries are one event. It ends as `recovered` or `ended`. Once a subscription is `unpaid`, Stripe goes on making invoices and tries none of them, so these are no failures. The amount is on the invoice, which the Hub key may not read.
- **Plans** are those the buyer's subscriptions are on now, or were on last when they ended, and are labelled so. Only subscriptions that ran when the buyer paid are looked at. **What the buyer had when paying is not known, and is never claimed**: Stripe changes the items of a subscription in place, the Hub keeps them as last read, and the invoice that would say it is not readable with the Hub key. So after an upgrade from Basic to Pro, an event about a Basic payment says "Current plan: Pro" and "The plan when paying is not known". Stripe does not say on a payment what it was for either, so for a buyer who also bought something else it is a hint. For that, refunds and disputes are read with their payment (`expand`), which costs no request of its own.

## Who is told

The owner of the project, once per dispute, with the amount, the reason and until when evidence can be added. There is no second notice when it is decided; the list and the report show that. An inquiry that becomes a dispute under the same id is not told again. Disputes that were over before the account was connected, closed inquiries and prevented disputes are only listed. Two projects of one owner on one account get one notice. Refunds and failed renewals are in the report and never notified one by one.

The look runs after each round of the job `revenue-sync`, also while the project is paused or the option is off, and never in a second Hub.

## The two rates

| Rate    | Counted                                                         | Default level | Least payments |
| ------- | --------------------------------------------------------------- | ------------- | -------------- |
| Dispute | Disputes made in the last 90 days, whatever became of them      | 0.75%         | 200            |
| Refund  | Payments refunded in the last 90 days, in full or in part, once | 10%           | 50             |

Both are a share of the payments of the same 90 days. That is what Stripe calls dispute activity, which card networks use, and not the rate by day of payment.

- **Not counted**: inquiries and prevented disputes, which networks leave out too, and refunds that failed or were cancelled.
- **0.75%** is what Stripe's documentation calls excessive by the standard of the industry. Visa's program begins at 0.5% and calls 1.5% excessive (2.2% in some regions). Managed Payments needs "a low historical dispute rate"; Stripe gives no number.
- **10%** is a choice of Agent Hub. Neither Stripe nor the networks publish a level for refunds.
- **90 days**, where networks count by month, because a small app has too few payments in a month.
- **Least payments**: with fewer there is no rate, and that is not zero. With 200, one dispute is 0.5% and cannot cross the default level.

An Admin sets the levels on the Costs and revenue page. Agents cannot.

### Above a level

The owner is told once per crossing, and one card is filed (`source_type` `payment_rate`). It is a production signal, so a plan of the product owner has to hold it before features. It has the count, reasons, the plans at that moment, each case with its dates, and the production deploys and price changes of the 90 days.

It is closed by itself when a round reads a rate that is not above the level. Work that has begun is left to its own merge and gets a comment. A card that was done or cancelled while the rate stayed high is not filed again: old disputes stay in the window for weeks after a repair. The product owner still reads the rate. The next crossing files a new one. A crossing belongs to one Stripe account: new keys of it change nothing, and another account that is above the level is a crossing of its own, with its own notice and card.

Its disputes are stored under its own id and count for no other account.

The 90 days end where the last complete round began. A round that fails halfway has stored payments and not their disputes, so what it stored does not count until a later one is complete.

When Stripe was not read, there were too few payments, or the ledger has an entry of an unknown kind, nothing is raised and nothing closed.

Failed renewals are no signal. Most are cards that expired or have no money on them, which no change of the app repairs.

## Links

`https://dashboard.stripe.com/<account>/<page>` is the form Stripe documents for links from outside. That `payments/<charge>` and `subscriptions/<subscription>` open the single object is how the Dashboard works and is not documented. They hold ids and never a key.

## Personal data

Stored are ids, amounts, dates, statuses and reason codes. The id of the customer leads to the plans and is in no answer, report, card or notice. The payment that comes with a refund or dispute has the buyer's name and address in it; of it, the customer's id and the time are kept.

## Manual check with a real account

1. After the first refund or dispute, open the Costs and revenue page within an hour or two and press Open in Stripe. Expect the page of that payment in the right account.
2. When the first escalation arrives by email, look in the Dashboard for where it shows, and correct the sentence on the Payments page if it does not.

## Sources

- Managed Payments, support, refunds and disputes: <https://docs.stripe.com/payments/managed-payments/how-it-works>, and who may use it: <https://docs.stripe.com/payments/managed-payments/eligibility>
- Every event type: <https://docs.stripe.com/api/events/types>, every permission: <https://docs.stripe.com/keys/permissions-reference>
- Disputes: <https://docs.stripe.com/api/disputes/object>, <https://docs.stripe.com/disputes/how-disputes-work>
- Rates: <https://docs.stripe.com/disputes/measuring>, <https://docs.stripe.com/disputes/monitoring-programs>
- Failed renewals: <https://docs.stripe.com/billing/revenue-recovery/smart-retries>, <https://docs.stripe.com/billing/subscriptions/overview>
- Links: <https://docs.stripe.com/stripe-apps/deep-links>
