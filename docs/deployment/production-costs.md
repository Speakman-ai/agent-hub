# Costs of production apps

What a self-running project costs per month: model runs, its place on the production hosts and its database. Shown on the project's Costs and revenue page (`GET /api/projects/:projectId/costs`), and capped by `autonomy.totalSpend.monthlyUsd`. Projects created without the self-running option have none of this.

## How hosting and database are split

Every figure is an estimate, worked out per UTC day (`server/production-costs.ts`):

- **Hosts.** The cost of the pool is split by reserved size times reserved hours. "Hours it ran" means hours its place was reserved (`production_pool_reservations`), not hours it answered: a stopped or crashing app still occupies the room until its place is released.
- **Database.** The cost of the service is split by storage times the hours a database existed. Storage is the size last measured, and it is used for earlier days too, so the split of past days moves a little as databases grow. A database that is empty or not measured yet counts as 8 MiB.
- All apps together carry the whole cost, idle room included. A lone app carries all of it. The edge service runs on the hosts and is part of their cost.
- A day on which no app had a place belongs to no project. It is the Hub operator's cost, or the operator's credit when AWS gave money back.
- **Credits and refunds.** A day on which AWS billed zero costs its apps nothing. A negative amount is split by the same shares as a positive one and lowers the figure of each app that was there that day, so the apps still add up to the bill. An app's day, and its hosting for the month, can therefore be below zero. The page shows that as it is, for example `-$1.50`, and draws it below the line. It also lowers the monthly total.

## Where the cost of a day comes from

1. **What AWS reported**, fetched at least 48 hours after the day ended. AWS still adds to younger days, and a cap must not trust a figure that is too low. Zero and negative amounts count like any other. When AWS says the figure is final it is settled ("from the AWS bill"), otherwise it is provisional ("from AWS figures that can still change"). Both replace the rate; only a settled one can end a stop at the cap.
2. **The hourly rate of recent AWS bills**: the days of the last 14 with a figure from step 1, divided by the machine hours of those days. Machine hours come from a record of which machine each app was on and when (`production_pool_placements`), so a later move does not change them. Days billed at zero or less are left out: credits run out, and the rate has to say what an hour costs then.
3. **The configured rate**, when AWS has reported nothing: `productionHostUsdPerHour` (default $0.21) and `productionDatabaseUsdPerHour` (default $0.15).

The defaults are for the default sizes in Terraform at us-east-1 list prices, rounded up: a `c7i.xlarge` at $0.1785 an hour plus 190 GiB of gp3 disk and a public address, and a `db.t4g.medium` in two zones at $0.129 an hour plus 50 GiB. **Set your own when you change the instance type, the disks or the region.** An Owner signed in to Agent Hub changes them with `PATCH /api/config`; agents and API keys get 403.

## Reading the AWS bill

Per day, hosting and database each have one of four states in `production_cost_daily`:

| State         | When                                                                                              | Cost of the day | Can stop work at the cap | Can end that stop |
| ------------- | ------------------------------------------------------------------------------------------------- | --------------- | ------------------------ | ----------------- |
| No figure     | AWS named no amount for the tag. Not a zero: the tag may not be active or not be on the hosts yet | hourly rate     | yes                      | no                |
| Still growing | Fetched less than 48 hours after the day ended                                                    | hourly rate     | yes                      | no                |
| Provisional   | Older, but AWS marks it estimated or does not say                                                 | the figure      | yes                      | no                |
| Settled       | Older, and AWS marks it not estimated                                                             | the figure      | yes                      | yes               |

`aws_status` holds what AWS said: `final`, `estimated` or `unknown`. AWS gives the flag once per day, for hosting and database together, and may leave it out. A figure without it is `unknown`, and so is one stored before the Hub kept the flag, until the next sync reads that day again. Settled needs both the flag and the age, because AWS documents neither when the flag turns false nor that a figure is complete then.

Every sync reads the last 30 days again and replaces them, with one exception: a settled figure gives way only to another settled one. So an answer that is estimated again, has no flag or names no amount cannot undo a settled day. A settled correction counts at once, up or down, also one to zero.

AWS calls its figures for a month estimates until it issues the invoice. If it marks every day of the current month estimated, nothing settles within the month, and a stop at the cap holds until the month ends or a person raises the cap. Days that left the 30-day window before the invoice stay provisional.

Without this step the pages work with the configured rates.

1. Apply Terraform. It puts the tag `AgentHubCost` on the hosts and their disks (`production-pool`) and on the database instance and its backup bucket (`production-database`). Hosts that already run get the tag when they are replaced.
2. In the Billing console, under Cost allocation tags, activate `AgentHubCost`. Only the management account of an organization, or an account in none, can. The tag appears there up to 24 hours after the first resource has it, and works after another refresh of up to 24 hours. A backfill can be requested there for days on which the resources already had the tag.
3. Turn on Cost Explorer polling (Infrastructure, Overview) in a project whose monitoring profile reads that AWS account.
4. Set `productionCostProjectId` to that project's id with `PATCH /api/config`.

That project's sync then makes one more request each time, at most three a day at $0.01, and stores the answer in `production_cost_daily` (infra.db). No other project's sync changes, and showing the Costs page makes no call to AWS. Figures count only while the project that read them is set: with `null` every day is costed at the configured rates, and another project starts with its own next sync.

Not in the tagged figures: the temporary database instances of restores and restore tests (tagged `Purpose`), and Secrets Manager. A day during which the tag was activated can be too low.

## The monthly total cap

`autonomy.totalSpend.monthlyUsd` covers model spend plus estimated hosting and database for the UTC month. It is optional, and does not replace the model spend cap that the self-running level needs. Model runs that reported no cost count at the same high estimate as for the model cap.

The owner is told once at 80% and once when it is reached. From then on automatic work is refused with `total_spend_cap` until the month ends, a person raises the cap or AWS bills less (below). The app is not touched: nothing that keeps it running asks that gate. Work a person starts still runs.

The figure can fall below the cap after it was reached:

- **AWS billed less than was estimated**, down to zero or a credit, and the bill has settled. When that alone brings the total below the cap, the stop ends by itself within a minute and the owner gets one notice that says so. A provisional figure never does this, however low: ending a stop spends the owner's money, while starting one protects it and so goes by estimates and rates. With `productionCostProjectId` not set the stop never ends by itself.
- **Anything else**, for example a larger app that joins the machine and takes over part of the day's cost. The stop holds for the month. While it holds, a change in how a day is split between apps never lowers the figure, and only a settled bill from AWS does. Of the splits since the stop the dearest one for the app counts: its largest part of a cost, its smallest part of a credit. A day that was not over when the cap was reached is counted with the app's part at that moment. So the stop can hold although the page shows a total below the cap.

A person ends the stop by setting a cap above the one that was reached, or removing it. Every notice goes out once a month: if the cap is reached again after a correction, also when AWS revises a settled day upwards, work stops again and only the page and the project's top bar say so.

## Checking the figures against the bill by hand

Compare settled figures only: one that AWS can still change proves nothing in either direction. After an app has run for a week with the steps above done, pick seven days in a row that have all settled. If AWS marks the whole current month estimated, those are the last days of a month, checked after its invoice was issued and before they are 30 days old.

1. Check that the days have settled. In `infra.db`: `SELECT day, amount_usd, aws_status, datetime(fetched_at / 1000, 'unixepoch') FROM production_cost_daily WHERE part = 'hosting' ORDER BY day`. Each of the seven has to be `final` and fetched at least 48 hours after the day ended. On the Costs page, which shows the current month, such a day says "estimated from the AWS bill"; leave out one that says "from AWS figures that can still change" or names a rate. Add up the app's hosting for the seven days: from the page, or for a month that is over, each `amount_usd` times the app's share of that day (step 3).
2. In the AWS console open Cost Explorer for those seven days, daily, filtered to the tag `AgentHubCost` = `production-pool`, metric Unblended costs. Note the total.
3. Work out the app's share of the pool: its size in CPU times its hours, divided by the same sum over every app that had a place in those days. In `orgs.db`: `SELECT project_id, cpus, reserved_at, released_at FROM production_pool_reservations`. For a lone app it is 1.
4. The total times the share has to be within 15% of the page. The usual reasons for more: hosts without the tag (filter by the instance ids to see them), or a day on which the tag was activated.
5. To check the configured rate, divide the total by the machine hours of the week and compare it with `productionHostUsdPerHour`.
6. Do the same with `production-database` and storage instead of size.

## Sources

Read on 2026-12-30, those on credits and refunds on 2026-12-31.

- [GetCostAndUsage](https://docs.aws.amazon.com/aws-cost-management/latest/APIReference/API_GetCostAndUsage.html): grouping by a tag, keys such as `Environment$Prod`, two groups at most
- [Activating cost allocation tags](https://docs.aws.amazon.com/awsaccountbilling/latest/aboutv2/activating-tags.html) and [backfill](https://docs.aws.amazon.com/awsaccountbilling/latest/aboutv2/cost-allocation-backfill.html)
- [Cost Explorer](https://docs.aws.amazon.com/cost-management/latest/userguide/ce-what-is.html): refreshed at least every 24 hours, some data later
- [Filtering in Cost Explorer](https://docs.aws.amazon.com/cost-management/latest/userguide/ce-filtering.html): credits and refunds are charge types, refunds are negative
- [Your bill](https://docs.aws.amazon.com/awsaccountbilling/latest/aboutv2/getting-viewing-bill.html): Cost Explorer data includes refunds
- [Line item columns](https://docs.aws.amazon.com/cur/latest/userguide/Lineitem-columns.html): a credit or refund can still change a month after its bill was finalized
- [ResultByTime](https://docs.aws.amazon.com/aws-cost-management/latest/APIReference/API_ResultByTime.html): `Estimated` "determines whether the result is estimated", optional, given per time period and not per group. AWS says neither when it turns false nor what a missing one means
- [What are Cost and Usage Reports](https://docs.aws.amazon.com/cur/latest/userguide/what-is-cur.html): updates during a month are estimates, usage charges are final after the invoice at the end of the month, and refunds, credits and Support fees can still be added after that (Support fees on the sixth or seventh). No number of days is given for the invoice

AWS does not document on which day a credit is booked, whether credits and refunds carry the tag of the resource they are for, or whether a tag with a cost of zero is in the answer. One without the tag is not seen here and stays with the operator.
