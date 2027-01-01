# The product owner of a self-running project

What decides what is built after the launch, for a project created with the self-running option. No other project has one: no agent of the role `product` is made for it, and nothing follows its epics. The code is `server/product-owner.ts` and the files beside it; the state is in `product_owner_runs`, `product_owner_epics` and `product_owner_projects`.

## When it plans

- An epic an agent started is complete, which a launch's epic is, or an epic it planned itself, whoever started that. It waits a minute and until the manager of the epic is done, because a manager files follow-up tickets in its wrap-up. A project that was launched gets its first run once the app is live and was checked, not when the first epic is complete.
- Nothing was planned and no such epic completed for `planEveryDays`. Only this starts a run after an epic a person started.

It plans only when it could also start, so that the plan is never stale. These hold it, and the Autonomy settings say which: the launch, **any** epic that is running (two at once would change the same files, also when the other one is a person's), its own last epic stopped with open tickets, `minHoursBetweenEpics` since it last started one, `maxEpicsPerWeek` in seven days, and the gate every automatic work asks (a pause, a cap, a missing owner).

It reads all of this from the database every 15 seconds. An epic that completed while the Hub was down is found the same way.

## A run

```mermaid
flowchart LR
  P["planning"] -->|"epic and case accepted"| S["starting"]
  P -->|"a reason to build nothing"| N["nothing_to_do"]
  P -->|"three attempts"| F["failed"]
  S -->|"self_running"| R["started"]
  S -->|"supervised"| W["waiting"]
  W -->|"allowed"| R
  W -->|"denied"| D["denied"]
```

The planning session runs in Epic mode, unattended, as the person automatic work runs as. It shares its rules with the launch (`server/unattended-epic-plan.ts`) and gets the same platform contract (`livePlanItems`). It writes the epic on the board and hands in its case with `PUT /api/projects/<id>/product-owner/plan`, which only that session can call. The answer lists what is wrong, so it can repair the plan in the same turn. When the turn ends the plan is judged again.

The Hub does not take a plan that

- has more tickets than `maxTickets` or more than 4 phases, a ticket without acceptance criteria, or an open spec decision;
- leaves out an open production card nobody works on, or a setup row that is failing, without a reason. A row that is missing counts too where the Hub looked and it is not there (`epicHasToBring`), as with the [outreach baseline](outreach-baseline.md) and, once a Stripe account is connected, the [billing baseline](billing-baseline.md);
- has a feature in the same phase as, or before, a production card, a ticket for failing setup, or a ticket labelled `bug`;
- names no measure of the goals, when they have one;
- is an epic the run did not create itself. The board records the one its session creates, and a session linked to another one changes nothing.

`nothing_to_do`, `denied` and `failed` start nothing. The next look is on the schedule.

**The written case** is kept with the run (`case_json`) and put under the description of the epic as **Why this epic**, where people and the agents that build it read it.

**Whether it helped.** When an epic ships, its measure gets `measureDays` to move. The next run compares the value stored at the moment the epic started with the last one in that time, in code, and the result goes into the next case whatever the agent writes. Not moving and moving the wrong way both count as not moved. Without a value on one side the result is unknown.

## Settings

`autonomy.productOwner` of the project, in the Autonomy settings on web and mobile. An Admin changes them in person; an agent is refused, as it is for the goals, the caps and the list of actions that need a person.

| Setting                | Default | Bounds                                           |
| ---------------------- | ------- | ------------------------------------------------ |
| `maxTickets`           | 10      | tickets in one epic                              |
| `minHoursBetweenEpics` | 24      | from the start of one of its epics to the next   |
| `maxEpicsPerWeek`      | 3       | epics it may start in any seven days             |
| `planEveryDays`        | 7       | without a run, 0 for only when an epic completes |
| `measureDays`          | 7       | before a shipped epic is judged                  |

The caps bound the money. These bound the churn. They are asked before a plan is made and again before its epic starts, so tightening one also holds a plan that is ready. A plan with more tickets than a lowered `maxTickets` goes back to planning. A request a person was already asked stays as it is: they decide.

## Adding an input

The module that owns the figures registers it, and is imported in `server/product-owner-inputs.ts`:

```ts
registerProductInput<number>({
  key: 'paying_customers',
  title: 'Paying customers',
  order: 65,
  read: ({ project, org }) => count(org.db, project.id),
  render: (n) => `${n} people pay.`,
});
```

Counts and short summaries only: no recording, log line or customer message, and nothing that names a visitor or customer. The gatherer masks what looks like a secret, an email address or a phone number, and cuts each input at 4,000 characters. One that throws is shown to the planner as unreadable and stops nothing.

## Checking it with a real project

The tests use a scripted agent. This is the same with real ones, on a throwaway self-running project that is left running. It costs model runs and hosting, and takes about two weeks.

1. Launch a project at level **self-running** as in [the launch](launch-run.md), step 11, with a daily model spend cap you accept. In its goals have at least one measure that really changes, such as recorded visits. Turn on the project's signals with **Create sessions automatically** off, so that the product owner gets the cards. Wait until the app is live.
2. Within about five minutes the Autonomy settings show a run under **Product owner**: an epic it chose itself, or a reason to build nothing. Open the epic. **Why this epic** names a goal, a measure, what else was considered and what it does not do. Check that the boundary matches what the goals rule out.
3. Do nothing until that epic is complete and deployed. No request may have arrived, except for actions on the list that always waits for a person.
4. Introduce a bug in production: merge a small change yourself that makes one page answer 500, and open that page a few times. Note the time.
5. A card for it appears on the board, filed from production. Touch nothing.
6. The next epic (after `minHoursBetweenEpics`, or lower that first) has the card in its first phase, before any feature. The fix is built, merged and deployed, and the page works again. Nobody did anything since step 4.
7. Restart the Hub's container once while it plans, and once right after the last ticket of an epic is done. There is one run and one epic for each completion, not two.
8. Press **Pause** when an epic is about to complete. Nothing is planned until **Resume**.
9. When `measureDays` have passed since the first epic shipped, the next case says whether its measure moved. Compare the two numbers with the history of the measure.
10. Set the level to **supervised**. The next epic is planned and waits; one request to start it arrives, and nothing is built until it is allowed.

It passes when the bug of step 4 was found, fixed and deployed with no person involved, and the product owner shipped at least one epic it chose itself with its written case.
