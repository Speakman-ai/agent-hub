# The Stripe account of an app

How a self-running project gets to charge people. A person connects one Stripe account, and one sandbox for tests, in Project settings, Payments. Projects created without the self-running option have none of it.

Stripe Managed Payments is the merchant of record. Stripe's docs were read on 2027-01-01; the links are below.

## The two keys

Both are restricted keys a person creates in the Stripe Dashboard. Agents never see either.

| Key     | Permissions                                                                                             | Who has it                                                                |
| ------- | ------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| Hub key | Write: Products, Prices. Read: Subscriptions, Customers, Charges and Refunds, Payment Disputes, Balance | The Hub process only                                                      |
| App key | Write: Checkout Sessions, Customer Portal. Read: Subscriptions, Customers                               | The live one the production app, the sandbox one pull request and QA apps |

They are stored encrypted in `orgs.db`, typed into masked fields and posted straight to the API. Answers hold their last four characters at most. The Hub takes no keys from an agent: its request is turned into a question to the person and the body is not read.

Neither key can be limited to one product. So two projects on one account can read each other's customers and subscriptions, and connecting an account another project has needs a confirmation that names that project. Reuse is found by account ID. Stripe names the account in the permission errors the check gets (`... on account 'acct_...'`). That wording is not documented, so if it is missing the person is asked for the ID.

## What the Hub can check, and what it cannot

Stripe has no request that tells what a key may do. The Hub tries each permission with a `GET` for one object and never sends a write for it. Write includes Read at Stripe, so a permission that cannot read cannot write.

- **Needed permissions**: a permission error means it is missing, and it is named.
- **Forbidden on both keys**: Payouts, Transfers, Top-ups, Balance Transfers, Balance Settings, Payout Methods, Outbound Payments, Outbound Transfers, Payout Intents, Inbound Transfers, Received Debits, Financial Accounts and Financial Addresses; Treasury Financial Accounts, Outbound Payments, Outbound Transfers, Inbound Transfers, Credit Reversals and Debit Reversals; Issuing Cards, Funding Obligations and Credit Repayments; Accounts (which holds bank accounts), Credit Notes and Application Fees (which can refund) and Webhook Endpoints. Each has a permission of its own at Stripe, so each is asked about by itself. The Treasury lists need a financial account. The Hub names one that does not exist: a key without the permission is denied, one that is told `resource_missing` got past that and is refused or withheld by name, and any other answer counts as no answer.
- **Forbidden on the app key as well**: Charges and Refunds, Payment Disputes, Balance, Prices. So the app key is shown to be unable to refund.

A product the account does not have, such as Issuing, is recognized only by Stripe's documented error code `capability_not_active`. Any other 400 or 404 counts as no answer, and then nothing is connected.

A fault ends only when Stripe answers the question it came from. One that got no answer this time still stands, so an unsafe app key stays withheld through an outage.

Not visible to any read request:

1. **Read or Write.** Charges and Refunds is one permission, and the Hub key needs to read it. A Hub key set to Write there could refund, and the Hub cannot see that. Likewise a key with Read where it needs Write passes the check. The person confirms the levels when they connect, and the Payments page shows each write as not yet confirmed until one went through with these keys. When Stripe refuses a product or price the Hub writes for lack of permission, that is kept as a fault of the Hub key, the owner is told, and it stands until the keys are entered again. The Hub's own client has no refund in it: it writes products and prices only, and an agent that asks for one is refused ([billing-events.md](billing-events.md)).
2. **What Checkout Sessions brings along.** At Stripe it includes Read on Products and on the Customer Portal. So every valid app key can read products, and Products on the app key cannot be refused: it would refuse every app key. An app key set to Write there could change a product's name or text, not a price. An app key without the Customer Portal passes as well, and then fails to open it.
3. **Permissions outside Stripe's list of elevated risk that may also pay out**: paper checks, third-party gift cards and refund authorizations of financial partners. Stripe has no reference page for them under their own names, and two can only be read with the ID of an existing object. The general Issuing permission has no read request either. The owner's word that everything not listed is None covers them.
4. **API key and access management (IAM).** There is no endpoint to read it with. Stripe gives it to approved Stripe Apps only.
5. **Whether Managed Payments is on.** See below.

Three results are kept apart: working, broken, and no answer. An outage, a rate limit or a blocked address is no answer. It changes nothing, tells nobody, and is tried again after an hour instead of a day.

Access policies can limit a key to addresses. That is the person's choice: the Hub key works with the Hub's outgoing address, the app key needs that of the production hosts as well as the Hub's, since the Hub checks both.

## Managed Payments

**It runs in a sandbox.** Stripe's setup guide tests it there with test cards, and its support page says that the setting "applies only to the account environment you are currently viewing, such as live mode or sandbox". It is turned on in the sandbox's own settings page, separately from the live account.

**If it is not on in the sandbox**, leave its box off. Test environments then get `STRIPE_MANAGED_PAYMENTS=off` and use ordinary Stripe Checkout. QA can then prove that a checkout starts, pays and unlocks the app, and that the portal opens. It cannot prove what Managed Payments adds or refuses: the tax line, the "Sold through Link" wording, parameters it does not accept, and products whose tax code is not eligible. Those need one real purchase in production.

**No key can read whether it is active.** There is no account field, capability or event for it. So:

- On connect the person confirms it, and for the live account has to.
- On every check the Hub looks at the newest Checkout Session. When it was made after the keys were entered, its `managed_payments.enabled` says whether Managed Payments was used. `true` is shown as seen by Stripe. `false` is reported to the owner as turned off. A missing value says nothing.

If Stripe refuses new checkouts, no session is made and this check has nothing to see. The app sees the refusal first, and the next section says how the Hub hears of it.

## When Stripe refuses the app

The app prints [one fixed line](billing-baseline.md#the-line-an-app-prints-when-stripe-refuses) when Stripe refuses to create a checkout or portal session. The Hub reads it where the output of the production app is stored. The app cannot reach the Hub, and neither key is widened for this.

What a line means is one table, `classifyRefusal` in `server/billing/stripe-refusals.ts`. The first row that fits counts:

| Status             | Type                                           | Code                                                                       | Means                                       | What changes                                      |
| ------------------ | ---------------------------------------------- | -------------------------------------------------------------------------- | ------------------------------------------- | ------------------------------------------------- |
| 403                | `invalid_request_error`                        | `more_permissions_required`                                                | The app key lacks Write on that permission  | Reported for Checkout Sessions or Customer Portal |
| 401                | any                                            | any                                                                        | The key is not accepted                     | Nothing: the daily check finds it                 |
| 409, 424, 429, 5xx | any                                            | any                                                                        | Passes by itself                            | Nothing                                           |
| any                | `api_error`, `card_error`, `idempotency_error` | any                                                                        | Something else                              | Nothing                                           |
| any                | any                                            | a code of Stripe's list, such as `resource_missing` or `parameter_unknown` | Something else, mostly a fault of the app   | Nothing                                           |
| 400                | `invalid_request_error`                        | none, for a checkout                                                       | Checkouts are refused, and why is not known | Reported as "Checkouts refused"                   |
| any                | any                                            | any other                                                                  | Not known                                   | Nothing                                           |

**Managed Payments has no row.** Stripe documents no status, type or code for a session that asks for it on an account where it is not active, neither in its guides nor in its error codes or its OpenAPI description. What users report about Managed Payments are 400s without a code, which a parameter it does not take gives as well. So the Hub says that checkouts are refused, names Managed Payments as one cause to look at, and does not say that it is off. Its support page adds that the Dashboard setting is a default and that "an explicit API setting takes precedence", so turning that off may refuse nothing. Once the real answer was seen (step 10 of the [hand check](billing-baseline.md)), it can get a row.

### What counts

A line is a claim: agents wrote the app, and a visitor may get it to print things.

- It has to be the whole line in exactly the documented format, at most 256 characters.
- It has to come from the instance visitors get now, started with the app key that is connected now, and be from after the keys were entered. Output of pull request and QA environments does not pass here. Keys that were replaced meanwhile make it count for nothing. Which key an instance was started with is noted at each start. For one that runs since before that was noted, it follows from the secrets kept to mask its output. When the running app has another key, or that cannot be shown, the Payments page says that nothing is reported until the app is deployed or started again.
- Nothing of it is shown, stored or sent on. Every text is the Hub's own.
- Before it counts, the Hub sends one read request with the app key, which the daily check uses for checkouts too; the Hub key has no permission there. If Stripe denies the read, or the key, the ordinary check runs and its answer is the one that is kept. A checkout of this app since the refusal, or in the ten minutes before it, contradicts the line, and it is dropped. Otherwise it is kept as "reported by the app, not confirmed by Stripe", also when Stripe gives no answer.

### How it ends

Only Stripe can end it. While a refusal stands, the Hub looks for a checkout of the app every ten minutes. One from after the last refusal, or from the ten minutes before it, ends it. If the app of this instance has the connected key, that also confirms Write on Checkout Sessions. Only the app's own checkouts count, those whose `success_url` is at one of its addresses and that no Payment Link made: the account can also have some of another project or of an app outside Agent Hub, made with other keys. So the Hub reads every checkout since the refusal, at most 500 per look, and goes on from that place in the next one, so many others cannot hide the one that ends it. The owner is told of a new refusal only once the ten minutes before it were read to the end.

Stripe has no list of portal sessions. So nothing can show that a portal opened: that fault ends when the keys are entered again, and Customer Portal stays "not yet confirmed for writing".

The owner is told once when it begins and once when it ends, and of a new beginning at most once a day for each of the three kinds. It is on the Payments page, as Unknown in the setup status and in the part of the operations report that waits for the owner. It becomes no work: only a person can change the Dashboard or a key, so the product owner plans nothing for the two Stripe rows of the setup status, and no card is filed from a line an app printed.

**What a forged line can cause:** one notice a day for each kind, a wrong label on the Payments page, the setup status and the report until the next checkout (for the portal until the keys are entered again), and a read request every ten minutes. It cannot change a setting, a key, a price or a plan, disconnect the account, pause the project, hold a deploy or file a card. It cannot end a fault either.

## Sandboxes

An account has at most five. A person creates one in the Dashboard; the Stripe CLI can too, with a live login, but an API key cannot. Its keys start with `rk_test_` and it has an account ID of its own. All test environments of a project share it.

## Webhooks

The person creates the endpoint in the live account and pastes its signing secret, so neither key gets the webhook permission. Write on it would also let a key read every event of the account. The endpoint is `<address of the app>/api/stripe/webhook` with the Snapshot payload. The Payments page shows the address and the events once the app has one. Test environments have a new address each time and get no webhook; an app should also read the session when the buyer returns from Checkout. Their `STRIPE_WEBHOOK_SECRET` is one the Hub derives from the sandbox's app key, unless one is stored, and the [billing check](billing-baseline.md) signs its test event with it.

## For apps

```yaml
services:
  app:
    environment:
      STRIPE_SECRET_KEY: ${STRIPE_SECRET_KEY:-}
      STRIPE_WEBHOOK_SECRET: ${STRIPE_WEBHOOK_SECRET:-}
      STRIPE_MANAGED_PAYMENTS: ${STRIPE_MANAGED_PAYMENTS:-off}
```

Do not list them under `secrets:` of the `preview` block. `STRIPE_SECRET_KEY` is the app key. What the app sells comes as `BILLING_PLANS` ([plans-and-prices.md](plans-and-prices.md)). What an app builds with them is in [billing-baseline.md](billing-baseline.md). With `STRIPE_MANAGED_PAYMENTS=on` every Checkout Session has to set `managed_payments[enabled]=true`. An empty key means that the app is free.

A production build gets placeholders, because builds run code agents wrote. The real values are put in when a production host starts the app. They are in no secret store, so no environment can copy them. Test environments get the sandbox's values last, after every other variable, and any variable with a live Stripe key in it is dropped. In production any with a sandbox key is dropped.

Replacing keys: the Hub uses the new Hub key at once. A running app keeps its old app key until its next deploy or restart, so delete the old key in Stripe only after that. The old one stays masked in the app's logs. An app built before an account was connected needs a new deploy.

## For Hub code

In `server/billing/`:

- `stripeFor(key, 'live' | 'sandbox')`: a client with the Hub key, or why there is none. It reads, and writes products and prices.
- `stripeStatus(key, mode)`: connected or not, problems, Managed Payments, what the app reports, last check.
- `planOfPrice(key, mode, priceId)` in `plan-catalog.ts`: the plan behind a price. Plans are described in [plans-and-prices.md](plans-and-prices.md).
- `withStripePlaceholders`, `withStripeKeys`, `withTestStripe` in `stripe-app-env.ts`: the app key's way into environments.
- `setStripeTransport`: a stand-in for tests. None may call Stripe.

The job `stripe-connections` checks each connection once a day, also while the project is paused, and never in a second Hub.

## Manual check with a real account

Nothing in the repository calls Stripe, so this has to be done once by a person. It takes about 15 minutes, uses a sandbox and costs nothing.

1. In the Stripe Dashboard open the account picker, choose Switch to sandbox, then Create sandbox.
2. In the sandbox open Settings, Managed Payments and turn it on. Note whether that is possible, and whether it asks for anything.
3. In the sandbox, under Developers, API keys, create a restricted key named "Agent Hub" and one named "App" with the levels in the table above.
4. In Agent Hub, as an Admin, open a project created with the self-running option, then Project settings, Payments. Under Sandbox press Connect, paste both keys, tick both boxes and press Check and save.
5. Expect "Connected", the sandbox's account ID (compare it with Stripe), both keys' last four characters, "Managed Payments: Active" and a last check that worked. If the page asks for the account ID, Stripe's wording has changed: enter it, and report it.
6. Edit the app key in Stripe and add Payouts: Read. Press Check now. Expect "Key problem" that names Payouts. Remove it again, press Check now, and expect "Connected".
7. Edit the Hub key and set Payment Disputes to None. Press Check now. Expect the missing permission by name. Put it back.
8. Create a third key with full access and try to replace the Hub key with it. Expect a refusal because it is not restricted.
9. In Setup, expect "Test payments (sandbox)" as Ready.
10. Under Workbench, Logs in the sandbox, filter by the two keys. Expect only GET requests from Agent Hub.
11. Press Disconnect, and delete the keys in Stripe.

If step 5 says that the keys could not be checked and names an answer 400 or 404, Stripe answers something the Hub does not know for a product the account lacks. Report the permission and the number. This matters most for the five Treasury lists: Stripe does not document that it checks the permission before the account in the request.

If step 5 or 6 names a permission you did not give, Stripe lets one permission include another that its docs do not mention. Report which one.

## Sources

Read 2027-01-01:

- Keys, prefixes, elevated risk, access policies: <https://docs.stripe.com/keys>, <https://docs.stripe.com/keys/restricted-api-keys>
- Permission per endpoint: <https://docs.stripe.com/keys/permissions-reference>, and what each includes: <https://docs.stripe.com/stripe-apps/reference/permissions>
- Errors: <https://docs.stripe.com/api/errors>, <https://docs.stripe.com/error-codes>. The code `more_permissions_required` is not in that list and is seen in user reports only: <https://github.com/steve-lomnes/cosimo/issues/58>, <https://github.com/thachp/podster/pull/1013>
- 400s of Managed Payments without a code, in user reports: <https://github.com/truongpx396/intel-payment/pull/27>, and that the answer of an account without it is not documented: <https://github.com/Itegro-GmbH/code-reviewer/pull/691>
- Managed Payments: <https://docs.stripe.com/payments/managed-payments/set-up>, <https://docs.stripe.com/payments/managed-payments/eligibility>, <https://support.stripe.com/questions/change-your-managed-payments-auto-enablement-setting>, <https://docs.stripe.com/api/checkout/sessions/object>
- Sandboxes: <https://docs.stripe.com/sandboxes/dashboard/manage>, <https://docs.stripe.com/sandboxes/dashboard/sandbox-settings>
- Webhooks: <https://docs.stripe.com/webhooks>
- The account in permission errors, seen in user reports only: <https://discuss.streamlit.io/t/st-paywall-permissionerror/54963>
