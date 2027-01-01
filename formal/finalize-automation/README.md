# Finalize automation model

`FinalizeAutomation.tla` models Finalize automation for one session, its kanban card, and its
native (Hub-hosted) PR:

- auto-start at a turn end (`maybeAutoStartFinalizeForSession`): the turn-error gate, the
  post-push lock, the in-flight check, and `resolveFinalizeAttempt`, which reuses a finished run
  for the same head on an `agent_block` kickoff;
- a person's Finalize click (`ui_button`), which opens a fresh attempt even for a finished head;
- run outcomes from the orchestrator: ready to push (the head is validated), failed, disputed
  (`review-dispute.ts` for review findings, `qa-dispute.ts` for required QA), and infra failures with retry generations (`infra-retry.ts`);
- auto-push of the latest parked run (`autoPushReadyFinalizeRun`) and a person's Push, which
  overrides the turn-error and flake gates. At Merge Automatically the click stands in for
  auto-push (`pushReadyRunAsPerson`), so auto-push's merge step follows it with its own gates;
- the restart of a parked run whose automatic push was refused because the base or HEAD moved
  (`AutoRestartParked`): a new run for the same head, past the parked one, credited to whoever
  started the parked run. The base is not modeled, so any parked run may be refused;
- four ways into `NativePrService.merge`: auto-push's merge under Merge Automatically, the
  checks-passed retry (`maybeAutoMergeAfterChecks`), PR-level auto-merge
  (`tryAutoMergeArmedNativePr`, from the hook or the scheduled sweep), and the Merge button;
- the merge itself, in three steps as the code awaits between them: the caller's own gates
  (`SessionCheck`: level and turn error, automated paths only), the branch-protection gate
  (`mergeGate`, under the per-PR lock) on the live head and its checks, and the landing
  (`mergePullRequest` re-reads the branch, runs the caller's land guard, and moves the base),
  then the branch is deleted, the row marked merged, and the card moved to Done;
- the merge intent (`native_pr_merge_intents`): written right before `update-ref`, deleted in
  the transaction that marks the row merged, and reconciled after a restart by
  `reconcileMergeIntents` on boot or by the next merge of the PR (`Reconcile`);
- Hub restarts (`boot-recovery.ts` sweeps active runs to `infra_error`, `ready_to_push`
  survives) and the boot step that retries a merge the restart cut off
  (`recoverDroppedMergesOnBoot` in `automation-runner.ts`, `BootRecoversMerge`), the boot
  re-run of push/PR CI the sweep ended on the PR head (`rerunInterruptedCiOnBoot` in
  `git-host/push-ci-boot-rerun.ts`, `BootRerunsChecks`), the stuck-run reaper (`stuck-run-reaper.ts`), and the re-trigger both share
  (`boot-retrigger.ts`), with its crash-loop cap and declined kickoffs;
- a restart that cuts off a fix turn of the active run (`restart-resumes.ts`, `orphaned-tasks.ts`,
  `FixTurns`): the run waits for the turn, which is resumed (`ResumeTurn`), again after another
  restart. When it ends, or another turn ran in its place, the auto-start goes past the interrupted
  run (`ResumedTurnEnds`). When it cannot be resumed the run starts again as after any other restart
  (`ResumeFails`). A person can stop the turn or start Finalize by hand instead;
- a reaped run's orchestrator that was only waiting on a step, not dead, waking up and trying to
  park the run at `ready_to_push` (`ReapedRunWakes`; a restart kills it instead);
- card moves from `card-lifecycle.ts`: In Progress on start, Review on push, Done on merge, and a
  comment on every terminal failure;
- auto-resolve of a stale PR (`native-pr/auto-resolve.ts`, `AutoResolve`): the base moves so
  the PR stops merging cleanly (`MergeGate` refuses without arming), a `[Resolve PR #N]` session
  at Build and Push rebases it onto a fresh head `R`, auto-pushes it once its own turn is clean
  and the original auto-push released the landing lock, and then merges it through a fifth path,
  `resolve`, when the PR carries an Auto Merge intent (`finalize/pr-merge-intent.ts`). The
  resolve session's turns error and clear on their own (`rErr`); the hook judges the turn error
  of whichever session pushed the live head.

- required Finalize QA (`finalize/qa-phase.ts`, `finalize/qa-outcome.ts`): a run parks with an
  outcome that either lets automation go on or holds it back (`qaHeld`). Auto-push reads it, and so
  does the land guard of every automated merge, for the commit that lands. A person's Push does
  not, so a held commit can still become the PR head. A run whose required QA still fails after its
  last fix round does not park: it ends as `RunFails`, like any other failed run.

Concurrently with all of that: the session commits (also from an errored turn's tail), turns end
clean or errored, a person pushes the branch or Update branch moves the PR head, push CI finishes
for any head in any order and fires the checks-passed hook, and a person arms auto-merge.

The container reaper (`finalize-reaper.ts`) adds no step of its own: it only removes containers
of its own runs that are no longer active, so its effect on a live run is an infra failure, which
`RunInfra` covers.

## Invariants

| Invariant                          | Rule                                                                                                                                                                                                              |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `TypeOK`                           | Variables stay in their domains                                                                                                                                                                                   |
| `NoMergeWithFailedOrPendingChecks` | A merge never lands a head unless that exact head passed its checks (push CI green, or a Finalize run validated it). Judged on the head that lands                                                                |
| `NoMergeAfterErroredTurn`          | No automated merge lands while the session's last turn is errored, judged at the base ref update                                                                                                                  |
| `AtMostOneMergePerHead`            | A head lands in the base at most once                                                                                                                                                                             |
| `ReapedRunNeverStrandsCard`        | A card In Progress whose runs are all finished (none active or parked) always has a comment saying how the last one ended, unless a turn a restart cut off is still to come or running                            |
| `NoAutoPushPastDispute`            | Automation never pushes a head whose review or required QA ended in an upheld dispute. Only a person's re-run of that head, which the model tracks, may lead to a push                                            |
| `NoAutoPushOfReapedRun`            | Automation never pushes a run the stuck-run reaper ended, even after that run's own orchestrator wakes up and tries to park it                                                                                    |
| `RequiredQaNeverBypassed`          | When a project requires Finalize QA, automation never pushes a run whose QA outcome holds it back, and never merges a commit that only such runs published. A person's Push and Merge clicks are not automation   |
| `MergeIntentPreserved`             | An automated merge an Auto Merge PR is owed is never dropped: not by a resolve push, and not by a Hub restart while it is queued, in flight, or waiting on the PR head's checks. It still passes every gate above |
| `InterruptedTurnGoesFirst`         | After a restart cut off a fix turn, automation starts no Finalize run before that turn has ended or was given up. A person's Finalize click is not automation                                                     |

`NoMergeWithFailedOrPendingChecks`, `NoMergeAfterErroredTurn`, `NoAutoPushPastDispute`,
`NoAutoPushOfReapedRun` and `RequiredQaNeverBypassed` are checked at the moment the merge or push happens, through history flags, because the board state
can change legally afterwards.

### Exceptions the code intends

- **A person's merge, push, or arming.** The turn-error gate covers automation only (the wiki's
  turn-error page: "Manual Finalize routes do NOT consult the flag"). A Merge click, a Push
  click, and a PR a person armed are not automated merges for `NoMergeAfterErroredTurn`. They
  still go through branch protection, so `NoMergeWithFailedOrPendingChecks` applies to them.
- **A PR a person armed counts as automation for `RequiredQaNeverBypassed`.** Arming is not a look
  at the QA result, and it also covers commits pushed later. The person's Merge click still works.
- **A person's re-run after a dispute.** A dispute stops the run "and a human decides"; clicking
  Finalize again is that decision. Runs carry who started them, and infra retries and boot
  re-triggers inherit it.
- **"At most one merge attempt per PR head"** (the card's wording) is modeled as at most one
  merge _landing_ per head. Attempts repeat by design: a merge blocked on running checks is
  retried by the checks-passed hook and the scheduled sweep.
- **"Stuck In Progress"** is modeled as In Progress with nothing running or parked and no
  comment saying why. `card-lifecycle.ts` deliberately leaves a failed run's card where it is
  (it only comments), so requiring the card to leave In Progress would contradict the code.

## Bounds and results

Two session commits, three run rows, one infra retry generation, crash-loop cap 2, one Hub
restart, Merge Automatically, head branch deleted on merge.

Two variables are cleared when nothing can read them, so states that differ only in a dead value
are checked once: `mhead[a]` is read only while path `a` is `gated` and is reset when it leaves,
and `prAuto` is read only by `Restart` and stays `FALSE` once no restart is left. Neither changes
which behaviors are reachable; the witnesses below were re-run after the change.

Heads count only commits that matter to the gates: a third commit adds states but no new
interleaving, because every action that moves a head moves it to the session's latest commit. One session is enough: no gate reads
another session's state, and the landing lock between sessions is a liveness concern.

Numbers are from TLC 1.7.4 with `-workers 2`. The whole `npm run verify:formal` suite, all
three models, takes about 110 s with `FORMAL_TLC_WORKERS=2`.

| Config                                     | Setup                                                         | Expect                             | Distinct states | Depth | Wall time |
| ------------------------------------------ | ------------------------------------------------------------- | ---------------------------------- | --------------- | ----- | --------- |
| `FinalizeAutomation.cfg`                   | The code as fixed (auto-resolve off)                          | pass                               | 786,076         | 20    | 22 s      |
| `FinalizeAutomation.resolve.cfg`           | Auto-resolve on; 1 commit, 2 runs, 1 restart, no infra        | pass                               | 288,852         | 22    | 7 s       |
| `FinalizeAutomation.qa.cfg`                | Required QA; 2 commits, 2 runs, 1 restart, no infra           | pass                               | 277,810         | 18    | 8 s       |
| `FinalizeAutomation.fix-turn.cfg`          | Fix turns cut off; 2 commits, 3 runs, 2 restarts, no infra    | pass                               | 1,284,092       | 21    | 28 s      |
| `no-qa-push-gate.expect-fail`              | Mutation: auto-push ignores the QA outcome                    | `RequiredQaNeverBypassed`          | 66              | 4     | < 1 s     |
| `no-qa-land-guard.expect-fail`             | Mutation: automated merges ignore the QA outcome              | `RequiredQaNeverBypassed`          | 2,111           | 7     | < 1 s     |
| `restart-drops-merge.expect-fail`          | `BootRecoversMerge = FALSE`: before the fix                   | `MergeIntentPreserved`             | 79              | 5     | < 1 s     |
| `restart-strands-checks.expect-fail`       | `BootRerunsChecks = FALSE`: before the fix                    | `MergeIntentPreserved`             | 410             | 7     | < 1 s     |
| `resolve-drops-intent.expect-fail`         | `ResolveKeepsIntent = FALSE`: before the fix                  | `MergeIntentPreserved`             | 3,943           | 10    | < 1 s     |
| `hook-guards-origin-session.expect-fail`   | `HookGuardsHeadSession = FALSE`: before the fix               | `NoMergeAfterErroredTurn`          | 34,532          | 15    | 2 s       |
| `unpinned-merge.expect-fail`               | `PinMergeHead = FALSE`: the code before the fix               | `NoMergeWithFailedOrPendingChecks` | 6,267           | 8     | < 1 s     |
| `no-checks-gate.expect-fail`               | Mutation: branch protection ignores checks                    | `NoMergeWithFailedOrPendingChecks` | 6,230           | 8     | < 1 s     |
| `hook-ignores-turn-error.expect-fail`      | Hook gate and land guard off: before the fix                  | `NoMergeAfterErroredTurn`          | 6,949           | 8     | < 1 s     |
| `auto-push-merges-after-error.expect-fail` | Auto-push re-check and land guard off: before the fix         | `NoMergeAfterErroredTurn`          | 7,013           | 8     | < 1 s     |
| `session-check-to-land.expect-fail`        | `LandRechecksTurnError = FALSE`: before the fix               | `NoMergeAfterErroredTurn`          | 6,180           | 8     | < 1 s     |
| `automation-arms-pr.expect-fail`           | `AutomationArmsPr = TRUE`: before the fix                     | `NoMergeAfterErroredTurn`          | 125,629         | 12    | 2 s       |
| `no-turn-error-gate.expect-fail`           | Mutation: every turn-error check removed                      | `NoMergeAfterErroredTurn`          | 6,152           | 8     | < 1 s     |
| `no-merge-mutex.expect-fail`               | `MergeMutex = FALSE`: before the fix                          | `AtMostOneMergePerHead`            | 12,722          | 9     | 1 s       |
| `restart-mid-merge.expect-fail`            | `MergeIntent = FALSE`: before the fix                         | `AtMostOneMergePerHead`            | 12,798          | 9     | 1 s       |
| `finalize-before-turn.expect-fail`         | `TurnGoesFirst = FALSE`: before the fix                       | `InterruptedTurnGoesFirst`         | 30              | 3     | < 1 s     |
| `resumed-turn-strands-run.expect-fail`     | Mutation: the start after the turn reuses the interrupted run | `ReapedRunNeverStrandsCard`        | 158             | 5     | < 1 s     |
| `failed-resume-strands-run.expect-fail`    | Mutation: a failed resume leaves the run waiting              | `ReapedRunNeverStrandsCard`        | 133             | 4     | < 1 s     |
| `silent-boot-skip.expect-fail`             | `BootNotifiesCard = FALSE`: before the fix                    | `ReapedRunNeverStrandsCard`        | 20              | 3     | < 1 s     |
| `auto-start-past-dispute.expect-fail`      | Mutation: `agent_block` opens a new attempt like a click      | `NoAutoPushPastDispute`            | 1,107           | 6     | < 1 s     |
| `reaped-run-revives.expect-fail`           | `ReapIsTerminal = FALSE`: before the fix                      | `NoAutoPushOfReapedRun`            | 508             | 5     | < 1 s     |
| `restart-steals-rerun.expect-fail`         | `RestartInheritsStarter = FALSE`: restart runs as `auto`      | `NoAutoPushPastDispute`            | 7,684           | 8     | < 1 s     |

The passing config is not vacuous: throwaway invariants confirmed it reaches a merge through
each of the four paths, a person-armed merge, a merge of the second head, an automated merge
past its branch-protection gate while the turn has errored (so the land guard is exercised), a boot re-trigger
that starts a new run, an infra retry, a push in a session that also has a disputed run, and a
restart between a landing and its row update. In the resolve config, one confirmed the boot
step merges the resolve head: resolve push, restart, then the hook's check, gate and landing.

Behaviors and fixes are constants in the one spec (`PinMergeHead`, `MergeMutex`,
`HookTurnErrorGate`, `AutoPushRechecksTurnError`, `LandRechecksTurnError`, `AutomationArmsPr`,
`BootNotifiesCard`,
`RestartMidMerge`, `MergeIntent`, `ReapIsTerminal`, `ResolveKeepsIntent`,
`HookGuardsHeadSession`, `BootRecoversMerge`, `BootRerunsChecks`, `TurnGoesFirst`, and the `AutoResolve` and `FixTurns` scope switches) and mutations (`ChecksGate`, `TurnErrorGate`, `AutoStartReusesTerminal`,
`RestartInheritsStarter`, `HeldRunAdvances`, `FailedResumeReleasesRun`, `QaPushGate`, `QaLandGuard`). `QaRequired` is a scope switch: it is on only in
`FinalizeAutomation.qa.cfg`, where infra retries are off to keep the state space small.

### What the model leaves out

- **An intent whose `update-ref` never ran.** Reconcile drops it and the PR stays open, which
  is the state before the merge started, so the model only keeps intents that landed. The
  conformance test covers the dropped case against real git.
- **A reconcile git cannot judge.** When the base ref is missing or git fails, the intent is
  kept and the PR's next merge answers 503 until it can be judged. That only delays merges.
- **The land guard and the base ref update are one step.** The guard runs synchronously right
  before `git update-ref`; a turn that errors while that one git process runs still merges.
  Closing that needs the session's chat to wait on the merge, which it does not.
- **GitHub-hosted PRs.** `gh pr merge` and GitHub's own auto-merge enforce branch protection on
  GitHub's side; only native PRs are modeled. With required QA the GitHub merge asks the same
  land guard about the live head and is pinned to it (`github-auto-merge.ts`), with tests of its own.
- **The landing lock and base drift.** Base-drift merge checks are folded into "checks pending"
  for the head: a merge blocked on them looks the same to every invariant here.
  Landing turns (`landing-turn.ts`) only delay a run that is still active, before it parks, so
  they remove interleavings and add none. A review kept over a rebase that left the branch's diff
  unchanged is folded into "review passed" for the new head.
- **Auto-resolve together with infra retries.** With every feature on, the state space ran
  past ten minutes, so the main config keeps `AutoResolve = FALSE` and
  `FinalizeAutomation.resolve.cfg` checks the hand-off with one restart but no infra retry.
- **Push CI after a restart.** `Restart` turns every pending check into `infra`
  except the PR head's, which boot re-runs (kept `pending`). The code also skips a head
  Finalize validated since and a branch whose head moved; neither changes what can merge, since
  a validated head needs no push CI and the model's PR head is always the live one. The
  crash-loop cap counts interrupted runs per commit; the model bounds that count by `restarts`
  and, as with `CrashCap` for Finalize runs, no config restarts often enough to reach it. A
  head the cap stops is logged on the run, not counted as dropped. Default-branch push CI is
  re-run the same way but is not modelled: no merge waits on it.
- **The resolve session's runs.** Abstracted to one validated head `R`: its review, checks,
  disputes and infra retries are the same code as the original session's and are covered there.
- **How a QA outcome comes about.** The model only knows whether it holds automation back. That it
  is stored for the commit that parks, before the run parks, that a pass kept over a rebase needs
  an unchanged branch diff, and that every way out tears the environment down are covered by
  `server/finalize/qa-phase.test.ts`. So is the QA fix loop: the run stays active through a fix
  turn, as it does for review and CI ones, and pushes nothing until it parks. A dispute without a
  commit tests the same commit again inside that active run. When required QA upholds it the run
  ends as `disputed`, which is `RunDisputed`: automation reuses that run for the head, and only a
  click starts another. No ruling exists for it, so it has no other way back. In advisory mode an
  upheld dispute parks like any QA failure. A round that only lacks test data gets the same kind of
  fix turn, but never ends the run: it parks with an outcome that holds automation back (`qaHeld`). A round in which no test account
  could sign in parks the same way and gets no fix turn. `server/finalize-automation-gates-conformance.test.ts` drives
  the real gates over every stored outcome.
- **Fix-round commits inside a run.** A run's head `h` never changes in the model, while the real
  rebase and fix rounds move HEAD past the run's `head_sha`. The reuse in `resolveFinalizeAttempt`
  looks up `head_sha`, so alone it does not keep `AutoStart` away from the head a dispute stopped
  on: a chat turn that changed nothing restarted the run. `dispute-hold.ts` closes that gap by
  comparing HEAD with the commit the review or QA stopped on, which is what `h` means for a
  disputed run here. Covered by `server/finalize/automation-runner-disputed.test.ts`. A ruling also
  releases the run; the model has only the person's click for that.
- **How an interrupted turn is settled.** The model knows that it ends, fails or is stopped, not how
  long that takes. The limit on waiting for it, dropping a resume that is out of date, a resumed turn
  that ends with a question (Finalize then waits for the answer), and what the turn is told are covered by
  `server/restart-during-finalize.test.ts`. The model's levels both start Finalize; at Build the run
  stays ended and the card says so.
- **Liveness.** Nothing here says a parked run eventually pushes or an open PR eventually merges.
  The parked-run sweep, the restart limit and the parked notice are liveness aids and are covered
  by `server/finalize/automation-runner-parked-run.test.ts`.
  `MergeIntentPreserved` is the safety half: a restart never silently cancels an owed merge.
  One known gap: a PR left open because the turn errored is merged by a person or the next
  checks-passed event, not by the next clean turn.
- **What a woken reaped orchestrator writes besides `ready_to_push`.** With `ReapIsTerminal`
  every status write it makes is refused, so the passing config does not track it at all
  (`zombies` stays empty and the state count is unchanged). Before the fix it could also turn
  the reap into `cancelled` or `failed`, which drops the `Finalize run interrupted` reason the
  crash-loop cap counts. The model counts reaps by status, not by reason, so that half is
  covered by `server/finalize/stuck-run-reaper-revival.test.ts` instead.

## Findings

Each finding was confirmed against the code and is fixed, either in the change that added the
model or in the change named under the finding; the bug cards carry the traces.

### A push between the merge gate and the git merge landed an unchecked head

Card `e8e715f3`.

`NativePrService.merge` judged branch protection against the live head (`revParse` of the
branch), then `mergePullRequest` re-read the branch and merged whatever it held, with no
`expectedHeadSha`. The comment said so on purpose, reasoning about the row's stale `head_sha`.
Anything that moves the branch during the gate's awaits (a person's push, Update branch,
auto-update) lands a head whose checks are pending:

```
2 AutoStart     run 1 on head 1
3 RunReady      head 1 validated
4 Commit        session head 2
5 AutoPush      PR opened at head 1, apc pushed
6 MergeGate     auto merge judges head 1: validated, passes
7 ExternalPush  PR head moves to 2, checks pending
8 Land          git merges head 2
  NoMergeWithFailedOrPendingChecks: head 2 landed with checks pending
```

**Fixed**: `mergeGate` returns the head it judged and the merge passes it as `expectedHeadSha`;
a moved head comes back as a 409 asking for another merge. Without branch protection nothing is
judged, so nothing is pinned. `PinMergeHead` in the model.

### Finalize restarted before the turn it had interrupted

Card `36478552`.

A restart during a fix turn left two boot jobs acting on one session. The re-trigger started a run
at once and took the worktree lock, so the resumed turn queued behind it. The run met uncommitted
changes or reviewed a branch without the fix, and the resume message arrived after the push:

```
2 AutoStart  run 1 on head 1
3 Restart    fix turn cut off, run 1 swept, run 2 started, resume still waiting
  InterruptedTurnGoesFirst
```

**Fixed**: `restart_resumes` keeps the interrupted turn together with its run, and the re-trigger
leaves such a run alone. The auto-start at the turn's end opens the next attempt even when HEAD is
where the interrupted run started. `TurnGoesFirst` in the model.

### Automated merges ignored an errored turn

Card `faec8435`.

Three paths merged without the turn-error gate that auto-start and auto-push apply:

1. `maybeAutoMergeAfterChecks`, the checks-passed retry, checked only the automation level. A
   push whose immediate merge deferred, then an errored turn, then green checks: merged.
2. `autoPushReadyFinalizeRun` read the turn error once, before the push, then merged after it.
   A turn that errors while the push runs (the session is in ask mode after a push, but chat
   still runs) did not stop the merge.
3. An automated merge blocked on running merge checks armed PR-level auto-merge, and the armed
   path has no session gates at all, so the merge finished after an errored turn (11 steps in
   `automation-arms-pr.expect-fail`: push, PR head moved, merge blocked and armed, checks pass,
   turn errors, armed merge lands).
4. Even with the callers' own checks, git awaits separate them from the landing: the gate, the
   merge-tree, and the commit. A turn that errors in between still merged
   (`session-check-to-land.expect-fail`):

   ```
   4 AutoPush      PR opened at head 1
   5 SessionCheck  auto merge: turn clean
   6 MergeGate     head 1 validated, passes
   7 TurnError
   8 Land          NoMergeAfterErroredTurn
   ```

**Fixed**: the checks-passed retry and auto-push's merge both re-read `last_turn_error`, and
pass a land guard that `merge.ts` runs right before `update-ref`, which re-reads it again;
Finalize automation calls `merge` with `armOnMergeChecks: false`, so a merge blocked on merge
checks is finished by the checks-passed retry, which keeps the level and turn-error gates. A
person's Merge click still arms, as before. `HookTurnErrorGate`, `AutoPushRechecksTurnError`,
`LandRechecksTurnError`, `AutomationArmsPr` in the model.

### Two concurrent merges of one PR both landed

Card `f4904033`.

`merge` checks the row is open, runs the gate, then merges in git; the row is marked merged
only after. Two calls that both passed the open check (the checks-passed retry and a person's
click, or auto-push's merge and the hook) both reached git. The second either finds the branch
deleted (`missing_ref`), or, if it read the base after the first landed and the branch before
it was deleted, or the project keeps head branches, lands an empty squash commit and fires the
base-moved and merged hooks a second time:

```
5 MergeGate  auto merge gates head 1
6 MergeGate  a person's merge gates head 1
7 Land       auto lands head 1
8 Land       the person's merge lands head 1 again
  AtMostOneMergePerHead
```

**Fixed**: merges of one PR run one at a time in the process (`withPrMergeLock` in
`service.ts`), and the row is re-read under the lock. `MergeMutex` in the model.

### A restart between the git merge and the row update

Card `3a45e36f`.

If the Hub dies after `update-ref` and before `markMerged`, the PR row stays open with its head
already in the base. The next merge passes the gate and lands an empty squash commit, firing the
base-moved and merged hooks again:

```
5 MergeGate  auto merge gates head 1
6 Land       head 1 lands in main
7 Restart    the row update never runs; PR still open
8 MergeGate  a person's merge gates head 1
9 Land       head 1 lands again
  AtMostOneMergePerHead
```

**Fixed**: the merge writes a `native_pr_merge_intents` row (head, base before, the merge commit)
under the PR lock, after the land guard and right before `update-ref`, and deletes it in the
same transaction as `markMerged`. On boot `reconcileMergeIntents` checks each leftover row: if
its merge commit is in the base, the PR is marked merged and the merged hooks fire once;
otherwise the row is dropped. The next merge of a PR reconciles a leftover row first, so boot
order does not matter. No tree-equality refusal: a squash leaves no ancestry to check, and it
would change what happens to PRs whose changes reached the base another way. `MergeIntent` in
the model; `RestartMidMerge = TRUE` in the passing config.

### A reaped run that was not re-run left the card In Progress with no word

Card `115a9def`.

The boot sweep and the stuck-run reaper mark the run `infra_error` without going through the
orchestrator, so no `onTerminalFailed` comment is posted. The re-trigger starts a new run, but
when it skips (crash-loop cap) or the kickoff declines or throws, the card stays In Progress
with no live run and nothing on the card. An `agent_block` auto-start at the same head reuses
the dead run, so nothing automatic moves it either:

```
2 AutoStart  run 1, card In Progress
3 Reap       run 1 infra_error; the re-trigger declines
  ReapedRunNeverStrandsCard
```

**Fixed**: `retriggerInterruptedFinalizeRunsOnBoot` posts the terminal-failure comment for a
run it skips or cannot restart, except a duplicate of the session's other interrupted run and a
kickoff that found a parked `ready_to_push` run. `BootNotifiesCard` in the model.

### A reaped run came back to ready_to_push and auto-pushed

Card `49997f28`. Found after the model was added, while confirming its "leaves out" list.

The stuck-run reaper marks a stalled `running` run `infra_error` and trips its abort signal,
but the orchestrator may only be waiting on a step. When the step returns, the orchestrator's
post-checks abort check catches a tripped signal, and its cancelled terminal then wrote
`cancelled` over the reap. A run the abort did not reach went further: `markFinalizeRunReadyToPush`
only refused `cancelled` rows, so it parked the reaped run at `ready_to_push` and the
automation hook pushed it, even though the reap had already re-triggered (or declined to
re-trigger) the head:

```
2 AutoStart       run 1, card In Progress
3 Reap            run 1 infra_error; the re-trigger declines
4 ReapedRunWakes  run 1 ready_to_push
5 AutoPush        run 1 pushed
  NoAutoPushOfReapedRun
```

**Fixed**: `markFinalizeRunReadyToPush` is a compare-and-set that only advances a run that is
not settled. `failFinalizeRun` and `updateFinalizeRunPhase` leave a run with the interrupted
reason alone, and the orchestrator's terminal paths return without a broadcast, timeline
message, card comment or infra retry when they find the run reaped under them.
`ReapIsTerminal` in the model; `server/finalize/stuck-run-reaper-revival.test.ts` drives the
real orchestrator and SQL through both cases.

### A stale Auto Merge PR waited for a person after auto-resolve fixed it

Card `3531ce66`.

The original session pushed at Auto Merge; the base had moved, so the merge was refused as not
mergeable. Auto-resolve started a resolve session at Build and Push, which rebased, passed review
and checks, and pushed. Its level only pushes, and the original session's level had been reset
to `manual` by the post-push lock, so nothing merged the green head:

```
1 AutoStart, RunReady, AutoPush      PR open, merge pending
2 BaseMoves                          PR stale; the auto merge is refused
3 ResolveStart, ResolveReady
4 ResolvePush                        prHead = R, no merge follows
  MergeIntentPreserved
```

The same reset broke the checks-passed retry (`maybeAutoMergeAfterChecks`) for every PR: it
read the pushing session's current level, which always reads `manual` after a push.

**Fixed**: each pushed run records the level it pushed under
(`finalize_runs.pushed_automation_level`); a PR has merge intent when any push to it was made
at Auto Merge. The resolve session's auto-push and the checks-passed retry both read it and
merge through the same `autoMergeFinalizedPr` path. `ResolveKeepsIntent` in the model.

### The checks-passed retry guarded the wrong session's turn

The retry read the session that pushed the PR head, then awaited git before merging. A resolve
push in between moved the head to the resolve session's commit, but the land guard still read
the original session's turn error, so a head whose own session had errored could land:

```
1 CheckDone(1)          hook fires for the original head
2 SessionCheck(hook)    guard bound to the original session
3 ResolvePush, ResolveTurn   prHead = R; the resolve turn errors
4 MergeGate(hook), Land(hook)
  NoMergeAfterErroredTurn
```

**Fixed**: the land guard is bound to the commit landing. Each Finalize push records the commit
it publishes (`finalize_runs.pushed_head_sha`) before it reaches the remote, and right before
`update-ref` the guard looks up the sessions that published exactly that commit: none on record
(a push outside Finalize) or any with an errored last turn refuses the landing. Every automated
merge path uses this one guard. `HookGuardsHeadSession` in the model: `HeadErr` is the turn error
of the session whose push produced the live head.
`HookGuardsHeadSession` in the model.

### A restart between an automated push and its merge dropped the merge

Card `9905c168`.

Auto-push pushed a validated head and the Hub restarted before the merge ran. The validated head
runs no push CI, so no checks-passed event came to retry it, and the PR sat green until a person
merged it. The resolve push had the same gap.

```
2 AutoStart    run 1 on head 1
3 RunReady     head 1 validated
4 AutoPush     PR opened at head 1, merge queued
5 Restart      the merge never runs
  MergeIntentPreserved
```

**Fixed**: after `reconcileMergeIntents`, boot runs `recoverDroppedMergesOnBoot`. Each open
native PR with Auto Merge intent, not armed, whose live head is the one its last Finalize push
recorded and whose last push automation made (`finalize_runs.pushed_by_automation`), goes
through `autoMergeFinalizedPr`, the checks-passed retry's path: the pushing session's turn
error, branch protection on that head, the per-PR lock, the land guard, and the merge intent all
apply. A person's push of a validated head still waits for a person. `BootRecoversMerge` in the
model: the restart queues the hook actor's merge. `server/finalize/boot-merge-recovery.test.ts`
drives it against real git across a module reload.

### Push CI a restart interrupted was never re-run

Card `0ea1962a`.

The boot sweep marks in-flight push CI (`git_push`) and PR CI (`pr_push`) runs `infra_error`,
and boot-retrigger skips them (sentinel card, no worktree). A PR head whose checks were
running at the restart never got a checks-passed event, so an Auto Merge PR waiting on them
sat open with `infra_error` checks until a person re-ran them. The model used to let `CheckDone`
finish checks across a restart, which hid this.

```
2 AutoStart     run 1 on head 1
3 RunReady      head 1 validated
4 Commit        head 2
5 HumanPush     PR opened at head 1
6 ExternalPush  PR head 2, not validated, checks pending
7 Restart       checks on head 2 become infra; nothing re-runs them
  MergeIntentPreserved
```

**Fixed**: after the sweep, boot runs `rerunInterruptedCiOnBoot`. For the default branch (CI on
push) and each open native PR into it, when the newest push/PR CI run on the branch was ended
by the sweep and the branch still points at that commit, it starts a fresh run for the commit
through `rerunCiRun`. Success fires the checks-passed hook, so the merge goes through
`maybeAutoMergeAfterChecks` and every gate; nothing merges from boot. The new run's
idempotency key is `boot-rerun|<swept run id>`, so a second boot or a second call starts
nothing, and the crash-loop cap is boot-retrigger's (`FINALIZE_BOOT_RETRIGGER_MAX_GENERATIONS`,
counted per commit across both triggers). `BootRerunsChecks` in the model.
`server/git-host/push-ci-boot-rerun.test.ts` drives it against real git across a module reload.
