# Plans and prices of an app

What a self-running project's app sells, who may change it, and how a change reaches customers. The page is the Plans section in Project settings, Payments. Projects created without the self-running option have none of it.

The Hub's catalog decides. Stripe is made to match it with the Hub key ([stripe-connection.md](stripe-connection.md)), and the app only reads it.

## What a plan can be

Free, a flat monthly or yearly subscription, or a one-time purchase. Usage-based prices and invoices are refused. A plan has a name, a price, a currency, a free trial of up to 730 days and a tax code for software from Stripe's list for Managed Payments. A free plan is in the catalog and not in Stripe, so it needs no account.

The kind of a plan cannot change, only monthly to yearly and back. Taking a plan off sale archives it. Nothing is deleted, and people who subscribed go on.

## Who may change what

| Change                                                               | A person                            | The product owner agent | Any other agent or script |
| -------------------------------------------------------------------- | ----------------------------------- | ----------------------- | ------------------------- |
| The price alone, inside the limits                                   | at once                             | at once, with a reason  | asks                      |
| The price outside a limit, or while a limit is not set               | refused until they change the limit | asks                    | asks                      |
| Add, rename or end a plan; trial, tax code, currency, billing period | at once                             | asks                    | asks                      |
| The limits                                                           | at once                             | refused                 | refused                   |
| Move existing subscribers                                            | in Stripe                           | asks                    | asks                      |

The limits of a plan are the lowest price, the highest, the largest change in one step, and the days between two price changes. A new plan starts with 30 days and nothing else set. Until a person has set the other three, every change by an agent asks. A person can change a limit and the price in one save.

An agent's request waits under the always-ask kind `plan_change`. Taking that kind off a project's list does not change this. It is denied after a day without an answer. An agent needs a reason, and its changes are held while the project is paused, at a cap or has the option turned off.

## New prices and existing subscribers

Stripe does not let anyone change the amount, currency or interval of a price. A new amount is a new price, and a subscription keeps the price it began with. So a new price applies to new subscribers, and the Hub does nothing about the others.

Moving them needs Write on Subscriptions, which the Hub key does not have on purpose. When an agent asks for it, the Hub counts how many people pay which earlier price and asks the person. The request names one live account and how many pay which earlier price there. When the person allows it the Hub counts again. If the account or a number is another one by then, that answer does not count and a new request has the figures of now. Allowing it moves nobody: the person changes the subscriptions in the Stripe Dashboard, the Hub counts hourly who is left in that live account, and the change is over when nobody is. While the account cannot be asked, or after another took its place, it stays open until a person withdraws it. Stripe's pages name no notice period for a higher price. Some laws do: California asks for a notice 7 to 30 days before. The request and the page say to check that, and that it is no legal advice.

## How a change reaches Stripe

- **Applied**: Stripe confirmed it. Only then is the plan stored with its new values.
- **Failed**: Stripe refused it. The plan is as before, and the page says why.
- **Pending**: Stripe did not say. Nothing has changed for customers, and the Hub tries again every minute.

Writes are safe to repeat. A product has an ID made from the plan. A price holds the ID of the change it was made for, and one that may exist already is looked for in Stripe before it is written again. The idempotency key names the mode, the account and the change, but Stripe drops keys after a day and repeats a stored server error for them, so it is not enough alone.

The live account decides. The sandbox follows, and so does an account that is connected or replaced later. Without a live account the sandbox decides.

Every attempt carries the account and the mode it was sent to. What Stripe answers, a yes or a no, counts only if the project still has that account in that mode and that mode still decides. Otherwise the change stays pending, says which account it was sent to, and is done again in the one that decides now.

## After an account is replaced

| Carries over                                                   | Belongs to one account                                              |
| -------------------------------------------------------------- | ------------------------------------------------------------------- |
| Plans with their name, price, trial, tax code and `key`        | Product and price IDs. The new account gets its own within a minute |
| The limits, and when the price last changed                    | Earlier prices and who pays them, on the page and in a request      |
| Changes that wait or are pending. The new account applies them | Whether the Hub key is confirmed for writing                        |

Nothing of the old account is deleted here or in Stripe, and people who subscribed there go on paying there. Its changes stay in the list, the evidence log and the report, which say that the account is no longer connected. The evidence log names the account of every change. Connected again, it has its products, prices and numbers back.

The running app keeps the keys and prices of the old account until its next deploy, which the Hub asks for.

The first write shows whether the Hub key has Write on Products and Prices. If not, the connection shows which permission is missing and the owner is told once. Further changes are refused with the same words until the keys are entered again.

## How the app gets it

```yaml
services:
  app:
    environment:
      BILLING_PLANS: ${BILLING_PLANS:-}
```

One line of JSON:

```json
{
  "mode": "live",
  "plans": [
    {
      "key": "team",
      "name": "Team",
      "billing": "month",
      "amount": 2000,
      "currency": "usd",
      "trialDays": 14,
      "productId": "agenthub_...",
      "priceId": "price_..."
    }
  ]
}
```

`amount` is in the smallest unit of the currency. `billing` is `free`, `month`, `year` or `once`. `key` never changes, so code can use it. Show a plan without `priceId` and offer no checkout for it. Pass `trialDays` as `subscription_data[trial_period_days]` when it is above 0. Treat an empty variable as no plans.

Read it when the app starts, not during the build: a production build gets a valid list with no plans in it, so that no page can keep an old price. Pull request and QA environments get the prices of the sandbox.

## When a new price is live

1. Stripe has the price. The page says "created in Stripe", and the owner is told when an agent changed it.
2. The Hub asks for a deploy of the version that is live. It is a deploy like any other: a pause or a cap holds it, and with production deploys on the always-ask list a person has to allow it. It is asked for once per list. An app whose compose file does not pass on `BILLING_PLANS` gets none.
3. Until then the app sells the old price, and the page says so. The old price stays active in Stripe for as long.
4. Once the version with the new price is live the owner is told. A change that another one replaced before the deploy never was live, and is shown like that. The old price is archived when no running version has it, including the one that is kept to go back to.

Old sandbox prices are not archived, because a test environment may have been started with them.

## For Hub code

- `changePlans` (`server/billing/price-change.ts`): the only way to change a plan
- `planOfPrice(key, 'live' | 'sandbox', priceId)` (`plan-catalog.ts`): the plan behind a price, also an old one. Null for a price the Hub did not make. `accountId` and `previousAccount` say whose price it is; leave one of a previous account out of today's figures
- `reconcilePlans` (`plan-reconcile.ts`): what the job `billing-plans` does every minute. Not in a second Hub

## Sources

Read 2027-01-01:

- Prices cannot be edited, and what archiving does: <https://docs.stripe.com/products-prices/manage-prices>, <https://docs.stripe.com/api/prices/update>
- Tax codes and what Managed Payments does not support: <https://docs.stripe.com/payments/managed-payments/eligibility>, <https://docs.stripe.com/payments/managed-payments>, <https://docs.stripe.com/payments/managed-payments/set-up>. They name one-off invoices. They do not mention usage-based prices either way; that limit is a decision of the project
- Trials: <https://docs.stripe.com/payments/checkout/free-trials>
- Idempotency keys: <https://docs.stripe.com/api/idempotent_requests>
- Currencies and smallest charges: <https://docs.stripe.com/currencies>
- Changing the price of a subscription: <https://docs.stripe.com/billing/subscriptions/change-price>
- California's notice: <https://oag.ca.gov/news/press-releases/attorney-general-bonta-issues-consumer-alert-california%E2%80%99s-automatic-renewal-law>
