# The launch of a self-running project

What happens between New Project and a live app, for a project created from a description with the self-running option. Any other project gets one build session instead. The code is `server/launch-run.ts` and the files beside it; the state is in `launch_runs` and `launch_run_steps`, one launch per project ever. What is built after it is decided by the [product owner](product-owner.md), which starts once the launch is over.

## The steps

```mermaid
flowchart TD
  P["plan: an agent writes one epic"] --> A["approve_plan: a person allows it"]
  P -->|"self_running"| S
  A --> S["start_epic"]
  S --> F["first_phase: an app that runs"]
  F --> C["setup_checks, setup_dev_server, setup_qa"]
  C --> B["build: the rest of the epic"]
  B --> H["production: address and database"]
  H --> D["deploy: the newest commit"]
  D --> V["verify: healthy for its window"]
  V -->|"unhealthy"| D
  V --> L["Live: merges deploy from now on"]
```

**Why the setups come after the first phase.** A setup looks for a test command and for something that starts, and never makes one up. A new repository has neither. So the plan has to bring a small app that runs in its first phase, and the later phases wait until the setups are over (the automatic-work check `launch_setup`), so that they are built with checks and QA. A setup that still finds something missing is tried again after the next phase. It fails only when no phase is left that could bring it.

**Plan.** The session is in Epic mode and nobody answers it. Asking a person something ends the attempt. When its turn is over the Hub reads the board: at most 4 phases and 12 tickets, a spec decision and none open, acceptance criteria on every ticket, no assignee, no blocker that can never clear, and every requirement of the platform named by a ticket (`launch:<id>`) or, where the item allows it, left out with a reason in the epic description (`skip:<id>: ...`). A plan that falls short is an attempt that failed, and the next session gets the reason and the same epic.

**Merges.** The trigger that deploys a merge is not made until the first deploy is verified. Everything merged before is a part of an app.

**Waiting is not failing.** An approval, an epic that is being built, a pause, a cap, or a Hub without production hosting leave the launch waiting for as long as it takes. Only an attempt that failed counts. The steps that may only take so long (the repository 15 minutes, a planning session 2 hours, the check of an app without a health check of its own 30 minutes) are measured by the runner in `active_ms`: the time the project was not on hold and the Hub was up. A step only names its limit, so it cannot fail for the time a pause took. An error is recorded also during a hold, because it did happen. After three the launch stops, says why, and an Admin or Owner can retry that step. A plan or deploy that a person denied stops it at once.

**What the project is created with.** So that its agents finish without a person: `githubWorkflow.autoMerge` on (a change that passed Finalize is merged) and `acceptanceCasesApproval` `auto` (the Hub approves the acceptance cases of a ticket, where a project has them on). Finalize QA is turned on, in advisory mode, by the QA setup.

## What a plan has to contain

`server/launch-plan-contract.ts` lists it. The text of each item comes from the module that enforces the rule. To add one from another area:

```ts
registerLaunchPlanItem({
  id: 'help_page',
  kind: 'requirement', // a ticket has to name it; 'rule' for what tickets have to keep to
  title: 'Help page',
  order: 300,
  applies: ({ project }) => true,
  mayLeaveOut: 'the app explains itself', // without it a ticket has to deliver it
  text: () => 'What it has to be, in Markdown.',
});
```

Import the file in `launch-plan-contract.ts`. The landing page, search basics and sharing links are in the [outreach baseline](outreach-baseline.md). Pricing page, checkout, portal, webhook and paywall are in the [billing baseline](billing-baseline.md) and apply only with a Stripe account connected. A rule also goes to every epic the product owner plans later, and so does the `keep` text of a requirement: what of it a live app has to keep.

## After a restart

Each step works out from what is stored how it stands: the epic linked to the planning session, the recorded start of the epic, the setup record, the database, the deployments made after a mark. It starts something only when nothing from before is found. An approval request for the plan does not survive a restart, so it is raised again.

## Checking it with a real project

The tests use scripted agents and a simulated platform. This is the same with real ones. It costs model runs and hosting, and needs a person, a Hub whose operator has turned on the production hosts, the public addresses and the database service, and an Owner with a signed-in engine.

1. In New Project choose **Create new code project**, host it on Agent Hub, and describe an app in one paragraph, for example: "A page where the neighbours of one street lend each other tools. Someone lists a drill, and someone else asks for it for the weekend." Choose **Launch it for me** at level **supervised** with a daily model spend cap you accept, such as 50 USD. Where the step is missing, `GET /api/launch-options` tells an Admin what this Hub lacks to host apps.
2. Note the time. From here on do nothing the inbox does not ask for.
3. The **Launch** page of the project (`GET /api/projects/<id>/launch-run`) shows the steps. The session `[Launch] <name>: first epic` appears, and no `[Build]` session. Within about half an hour the inbox has one request to start the epic.
4. Read the epic. Its first phase has the test command, the compose file and `deploy.yaml`, and its tickets name `launch:runnable_app` and `launch:deploy_config`. Allow the request. It is the only approval of the plan.
5. When the first phase is merged, look at the board: no ticket of the second phase starts until `[Finalize Setup]`, `[Dev Server Setup]` and `[QA Setup]` have ended. Then they do, and their Finalize runs show the project's own checks.
6. During the build look at Deployments after a few merges: no production deploy, and no trigger for `production`.
7. Restart the Hub's container once while tickets are built, and once while the app is deployed. The launch goes on, with one epic and one deploy.
8. A request to allow the production deploy arrives, because the project always asks for it by default. Allow it.
9. The deploy is **verified** after its window, the inbox says that the app is live, and its address opens the app in a private window.
10. Merge one more small change. It starts a production deploy.
11. Create a second project the same way at level **self-running**, and take **Production deploy** off the list of actions that always wait for a person right after it is made. It has to reach its address with no request at all.
12. Create a third one, and press **Pause** while its first phase is built. Nothing starts until **Resume**. Then archive the session of a setup while it runs, three times. The launch stops, one item in the inbox says why, and **Retry** on the Launch page goes on from there.

It passes when steps 4 and 8 were the only things anybody did in the first project, and nobody did anything in the second.
