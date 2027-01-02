# The billing baseline: an app that can charge

What the Hub makes sure the app of a self-running project has once a person connected a [Stripe account](stripe-connection.md). A project created without the option has none of this. The items are ordinary tickets in the app's own repository and go through Finalize and QA like any other.

| Item                                       | Id                | Seen by                                                                                          |
| ------------------------------------------ | ----------------- | ------------------------------------------------------------------------------------------------ |
| Pricing page from the plan catalog         | `pricing_page`    | the live check: `/pricing` answers without sign-in and has every plan                            |
| Stripe's hosted Checkout                   | `stripe_checkout` | the sandbox check: a checkout starts and leads to `checkout.stripe.com`                          |
| Customer portal for cancel and plan change | `customer_portal` | no check, see below                                                                              |
| Webhook that keeps who has paid            | `stripe_webhook`  | the sandbox check: a wrong signature gets 400 and changes nothing; a signed event unlocks access |
| Paywall that reads the stored status       | `paywall`         | the sandbox check: a new account is not paid, and is once the event arrived                      |

`server/billing/billing-baseline.ts` is the list, with what each ticket has to say.

## In a plan

With an account connected, live or sandbox, the launch plan has to have a ticket for each item that names `launch:<id>`. None can be left out. A plan without one is not taken.

Without an account none of them applies. The app launches free, and that is a valid state: nothing is missing, no card is filed, and the setup rows are Not needed. The Hub writes the reason into the description of the first epic, and refuses a plan with billing tickets, recognized by these ids or by the names of the Stripe variables.

Connecting later brings them into the next epic: the product owner has to plan every item no ticket has brought yet, before features. It works with `setup:<id>`.

## The line an app prints when Stripe refuses

An app on the Hub's hosting cannot reach the Hub. So when Stripe refuses to create a checkout or portal session, the app prints one line to its output:

```
AGENT_HUB_STRIPE_REFUSED session=<checkout or portal> status=<HTTP status> type=<error type> code=<error code, or none>
```

The format, a function that writes it and the expression that matches a whole line are in `server/billing/stripe-refusal-line.ts`, and nowhere else. Every value is a number or one word of Stripe's own lists, so nothing about a customer fits in. What the Hub makes of it is in [stripe-connection.md](stripe-connection.md#when-stripe-refuses-the-app). Stripe's docs do not say which error comes when Managed Payments is off, so no code is named for it.

## The two checks

The job `billing-site-checks` runs both. They are built like the [outreach check](outreach-baseline.md#what-counts-as-decided) and share its code: each thing ends as fine, wrong or undecided, and an undecided result changes no repair card. What was seen while another version took over is thrown away.

**The live site**, once after a production deploy that proved healthy. At most 4 GET requests for `/pricing`, as a visitor who is not signed in. It holds the live keys, so the check starts no checkout and posts nothing. The plans are those the running version was given in `BILLING_PLANS`. Where the page marks plans with `data-plan`, the marks count, else the names.

**A test environment**, once in the newest pull request or QA environment that is up. The Hub runs it itself. It is no case of the QA agent, because the event has to be signed, and no agent gets the signing secret.

1. `POST /api/billing/check`, signed like a webhook, makes a new account and starts a checkout for it. The app has this route in test environments only. The address has to be Stripe's.
2. An event with a wrong signature goes to `/api/stripe/webhook`. The app must answer 400 and the account must not be paid afterwards. Both are required: returning success while doing nothing does not demonstrate signature verification.
3. A correctly signed `customer.subscription.created` for that account goes there. Within ten seconds the route has to say that the account is paid. Until that was seen, the paywall cannot be Ready. If the signed event is accepted but access stays locked for all six status reads, both the webhook and paywall fail with the observation, without guessing whether storage or reading is responsible. A refused signed event also leaves both unproven and files the joint repair. A timeout, 5xx or unreadable status leaves the unobserved behavior Unknown.

Events are signed with the webhook secret stored for the sandbox. When there is none, which is the usual case, the Hub derives one from the sandbox's app key and gives it to the test environments as `STRIPE_WEBHOOK_SECRET`. It goes nowhere else. All that is made at Stripe is one open Checkout Session per environment in the sandbox, which expires. The Hub itself calls no Stripe for it.

An environment that was started before the sandbox's keys or the plans last changed is not asked, since it has the old ones. With no complete subscription plan in the current sandbox catalog, the check records Unknown with the reason and sends nothing. Missing price or product data is not an app failure and does not close an earlier repair card.

### Evidence required for Ready

- **Pricing page:** a successful public HTML response, no sign-in gate, and all catalog plans found by their marks or names. It does not verify displayed amounts or exercise the buy buttons.
- **Checkout:** the check route reports a started checkout with an HTTPS address on `checkout.stripe.com`, and no live session id. It does not complete a payment. Its setup reason names this narrower evidence.
- **Webhook:** the endpoint exists, a wrong signature is refused with 400 without unlocking access, and the signed event is accepted and followed by paid access. Merely accepting a signed event is insufficient.
- **Paywall:** the new account is locked, remains locked after the wrong signature, and is observed unlocked after the signed event. Stored subscription data alone does not prove the paywall reads it correctly.
- **Customer portal:** no automated positive evidence is available; the row remains Unknown after its ticket is done.
- **Refusal marker:** there is no separate readiness row or automatic probe of the app's output. A passing checkout does not prove this line is printed. The checkout and portal tickets require a mocked refusal test in the app; step 10 below checks the real log. The checkout readiness reason states this limitation.

Every check starts undecided and only an observed result can replace it. A timeout or missing sandbox catalog does not open or close a card. A joint unlock fault stays open through an undecided check and is cleared only after the signed event actually unlocks access. Setup standings describe the latest check: retained faults from earlier runs keep the repair card open but do not make an undecided item or run failing. A fault observed in the current run still counts even when another part of that item is undecided. Stored faults record whether the last check observed them; older records without that detail leave undecided items Unknown until checked again.

### The sandbox subscription snapshot

`server/billing/billing-test-event.ts` builds a `customer.subscription.created` event with the configured `STRIPE_VERSION`, event id, creation time, request metadata and sandbox mode. The subscription contains its id, customer, account metadata, active status, cancellation and trial fields, and the subscription item with its current period and price. The price contains the **current sandbox account's** catalog price id, product id, amount, currency and monthly or yearly interval. Period ends follow the calendar, clamped to its last day. Billing periods are on the item, as in Stripe versions since Basil, not on the subscription. No live catalog ids are substituted.

The subscription fields named by the baseline are listed in `SUBSCRIPTION_STORED_FIELDS`. A regression test checks that each is present in the generated snapshot, so the rule text and fixture cannot silently drift. The preview's compliant webhook stores both price and product and refuses mismatches. Its three projects are `qa-billing-never-unlocks`, `qa-billing-paywall-read-error` and `qa-billing-product-fallback`; their standings and cards are produced by running the real check against stand-ins.

The existing prescribed fallback is a sandbox-only `GET /v1/subscriptions/<id>` response of **404 with `resource_missing`**, after signature verification. Only then may the handler store the event object. The generated subscription and customer do not exist at Stripe, so this exercises a fallback that real active subscriptions ordinarily do not take. It proves storage and access using a signed snapshot, not successful retrieval from Stripe. A compliant handler needs no extra check-id or prefix special case beyond that existing fallback. Production still reads Stripe and never uses the synthetic fallback.

### What they do not prove

- **That a real payment works.** The test event names a subscription Stripe does not have. In a test environment the app reads Stripe first and falls back to the signed snapshot only on 404 `resource_missing`; in production it never uses this fallback. That difference is not tested.
- **Managed Payments.** It runs in a sandbox when it is turned on there. When it is not, test environments get `STRIPE_MANAGED_PAYMENTS=off` and use ordinary Checkout. Then nothing shows that production takes the same request with it. Whether it was used in a live checkout is seen by the daily check of the connection.
- **That the live webhook endpoint exists** and its signing secret is right. Stripe sends no events to test environments.
- **One-time purchases.** The check starts a subscription. That a plan billed `once` opens its features without one is a rule of the paywall ticket, which also asks for tests of it.
- **The customer portal.** It opens only for a customer who has paid. Its row stays Unknown after its ticket is done, and says to try it by hand.

### Cards

Each check files at most one card, of the source `billing_check`, however many deploys or environments find the same. It names the setup rows it repairs, and the product owner puts it into the next epic. It is closed when a later check finds nothing wrong, or stays with the work on it, as the outreach card does. Nothing is rolled back or paused.

What was never built files none: a live site without a pricing page, or a test environment while the tickets for checkout, webhook and paywall are not all merged. Those rows are Missing. After that a pull request that breaks one files the card before it is merged, and says so.

The Setup list has a row per item and one for each check with when it ran last. The operations report has the section "Pricing page, checkout and paywall".

## What the owner does in Stripe

Besides [connecting the account](stripe-connection.md): open Settings, Billing, Customer portal in the Dashboard and save it once, in the sandbox and in the live account. Cancelling is on by default. To let people change their plan, turn on switching plans and add the products, at most 10. The app sends no portal settings of its own.

## Checking it by hand with a real app

Nobody has done this yet. The tests use stand-ins, and no test calls Stripe. It needs a Hub that hosts apps, a project launched as in [the launch](launch-run.md) with its sandbox connected, and an open pull request of that project with its environment up. It costs nothing.

1. In the Stripe sandbox, turn on Managed Payments and save the customer portal as above, with cancelling on.
2. In Project settings, Payments, have a free plan and a monthly one. Under the sandbox the monthly one is "created in Stripe".
3. Start the environment of the pull request after that, and open it from the pull request page. Open `/pricing` without signing in. Both plans are there with the right prices.
4. Sign up with an address of your own. No card is asked for. Open the paid feature: it is refused, and points to the pricing page.
5. On the pricing page choose the monthly plan. The address is at `checkout.stripe.com`, the page says "Sold through Link", and the button says sandbox or test.
6. Pay with the card `4242 4242 4242 4242`, any later date and any CVC. Back in the app the paid feature opens.
7. In the sandbox, Payments or Subscriptions has one subscription, and its metadata has `account_id`.
8. In the app choose "Manage your plan". The portal opens. Cancel. Back in the app the date of the end is shown, and the paid feature still opens.
9. In the sandbox cancel that subscription at once ("Cancel immediately"). Open the portal from the app and come back. The paid feature is refused again, and what you made is still there.
10. Turn Managed Payments off in the sandbox and choose the plan with a second account. If Stripe refuses, the app says that it did not work, and the log of the environment has one line `AGENT_HUB_STRIPE_REFUSED session=checkout ...`. Note the type and code, and whether Stripe refused at all: its docs do not say. Turn it on again.
11. Open the Setup tab. "Billing check in a test environment" says that it passed, with the pull request. The board has no billing check card.
12. Merge, wait until the production deploy is verified and two minutes more. "Billing check of the live site" says that it passed.

It passes when steps 3 to 9, 11 and 12 hold.

## Sources

Snapshot shape and event types rechecked 2027-01-02:

- [Event object](https://docs.stripe.com/api/events/object) and [event types](https://docs.stripe.com/api/events/types): versioned snapshot at `data.object`, including for subscription events.
- [Subscription object](https://docs.stripe.com/api/subscriptions/object) and [Price object](https://docs.stripe.com/api/prices/object): item price/product, billing period, customer, status and mode fields.
- [Basil period change](https://docs.stripe.com/changelog/basil/2025-03-31/deprecate-subscription-current-period-start-and-end): current periods moved from the subscription to each item.

Read 2027-01-01:

- Checkout with Managed Payments, its parameter and API version (`2025-03-31.basil` or later): <https://docs.stripe.com/payments/managed-payments/set-up>; what to leave out: <https://docs.stripe.com/payments/managed-payments/update-checkout>; what it does not support: <https://docs.stripe.com/payments/managed-payments>; no custom domain, and the portal beside Link: <https://docs.stripe.com/payments/managed-payments/how-it-works>. They allow an embedded page as well. That the app uses the hosted one only is a decision of the project. They say nothing of what happens when it is not active
- Checkout Sessions: <https://docs.stripe.com/api/checkout/sessions/create>, <https://docs.stripe.com/api/checkout/sessions/object>, and what to do when the buyer returns: <https://docs.stripe.com/checkout/fulfillment>
- Webhooks, signatures, retries and order ("Don't use `created` to determine event order"): <https://docs.stripe.com/webhooks>
- Subscription events and status: <https://docs.stripe.com/billing/subscriptions/webhooks>, <https://docs.stripe.com/billing/subscriptions/overview>. Stripe leaves `past_due` to the seller. Keeping it paid is a decision of the project
- Customer portal: <https://docs.stripe.com/customer-management/integrate-customer-portal>, <https://docs.stripe.com/customer-management/configure-portal>, <https://docs.stripe.com/api/customer_portal/sessions/create>
- Errors: <https://docs.stripe.com/api/errors>
