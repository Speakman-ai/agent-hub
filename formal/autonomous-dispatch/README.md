# Autonomous dispatch model

`AutonomousDispatch.tla` models autonomous dispatch for one epic in `server/autonomous.ts`:

- the tick (`runAutonomousLoopInner`) that offers ready cards to the epic manager;
- the slot claim in `startWorkerForCard`, run inside `db.transaction(...).immediate`, including
  the live-worker check in `cardStartRefusal` and the autonomous epic's cap on phase claims;
- the asynchronous first turn (`startEpicWorkerTurn`), which can fail and call `rollbackCard`,
  a compare-and-set that only puts back a card still In Progress on the failing start's session;
- phase ordering (`findIncompletePredecessor`), phase completion, and auto-advance (`maybeAdvanceToNextPhase`);
- blocker gating (`hasUnresolvedBlockers` in `server/kanban-blockers.ts`);
- the open-spec gate.

The tick's snapshot and its offer are separate steps, and two tick processes run at once, so
every offer can be stale by the time the manager forwards it. The claim is the only gate the
invariants rely on. People, Finalize, and the manager act between any two steps: they open
PRs, merge, requeue a card whose worker ended, drag cards to To Do, Done, or Cancelled,
unassign (also while a worker runs), run and stop phases, and lock spec decisions.

A self-running project's pause (`automaticWorkRefusal`, at the top of the tick and of
`startWorkerForCard`) is left out: it only refuses starts the model allows, and every invariant
here is about starts that do happen.

A worker whose first turn is held for its acceptance cases (`isSessionHeldForCases` in
`liveWorkerSessionForCard`) is a starting worker here: it counts as live from the claim until its
turn runs or is dropped, so it only adds refusals.

## Invariants

These names are the contract the fast-check conformance test checks against the real code.

| Invariant                          | Rule                                                                                                                                                                                   |
| ---------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `TypeOK`                           | Variables stay in their domains                                                                                                                                                        |
| `InFlightWithinCap`                | Every scope that is dispatching (a running phase, or the autonomous epic) holds at most its own effective cap of In Progress + Review cards. An integration branch forces the cap to 1 |
| `OneLiveWorkerPerCard`             | A card never has more than one worker session, starting or running                                                                                                                     |
| `PhaseOrder`                       | No claim commits while an earlier phase holds a card that is neither Done nor Cancelled                                                                                                |
| `NoDispatchWithUnresolvedBlockers` | No claim commits while one of the card's blockers is outside Done                                                                                                                      |
| `NoBuildDispatchWithOpenSpec`      | No non-spike card is claimed while spec decisions are open                                                                                                                             |
| `SystemNeverReopensSettled`        | Only a person moves a card out of Done or Cancelled                                                                                                                                    |

`PhaseOrder`, `NoDispatchWithUnresolvedBlockers`, and `NoBuildDispatchWithOpenSpec` are
checked at the moment a claim commits, against the real board state, not against what the
code checked. A person can always drag a Done card back to To Do afterwards, so a version
that holds in every state would fail on legal human moves.

## Bounds and results

The passing configs other than `mixed` use three cards: phase 1 holds cards 1 and 2 (card 1 is a spike), phase 2
holds card 3, blocked by card 2. A Cancelled card 2 settles phase 1 but leaves the blocker
unresolved, so the blocker gate is not implied by phase order. Spec decisions start open.
Cap 2 for the epic and every phase unless noted (`Cap` is the epic's, `PhaseCap` every
phase's). These configs run one tick process: the manager may forward any card
(`ManagerForwardsAny`) and the claim re-reads everything, so offers cannot change the result,
and the first draft with two ticks and four cards needed 42 million distinct states and 10
minutes on 16 cores.

`mixed`, `phase-cap`, and the mutation configs use four cards (phase 1: cards 1 to 3, card 3 blocked by
card 2; phase 2: card 4). `no-reread` runs two tick processes, since the mutation is about
stale offers.

Numbers are from TLC 1.7.4 with `-workers 2`, the CPU count of the Finalize gate runner.
`npm run verify:formal` runs all twelve configs in the repo in about 50 seconds.

| Config                                                      | Setup                                                                         | Expect                      | Distinct states | Depth | Wall time |
| ----------------------------------------------------------- | ----------------------------------------------------------------------------- | --------------------------- | --------------- | ----- | --------- |
| `AutonomousDispatch.cfg`                                    | Epic-scope dispatch; people may reopen Done cards and unassign a running card | pass                        | 263,142         | 20    | 7 s       |
| `AutonomousDispatch.phases.cfg`                             | Phase-scope dispatch, phase 1 running, both phases armed                      | pass                        | 299,760         | 23    | 7 s       |
| `AutonomousDispatch.integration.cfg`                        | As `phases`, with an integration branch (cap 2 forced to 1)                   | pass                        | 190,320         | 21    | 4 s       |
| `AutonomousDispatch.mixed.cfg`                              | Epic autonomous and phases running at once                                    | pass                        | 540,184         | 18    | 11 s      |
| `AutonomousDispatch.phase-cap.cfg`                          | As `mixed`, epic cap 1, phase cap 2                                           | pass                        | 340,456         | 18    | 8 s       |
| `AutonomousDispatch.unguarded-rollback.expect-fail.cfg`     | Mutation `GuardedRollback = FALSE`, epic scope                                | `SystemNeverReopensSettled` | 203 explored    | 5     | < 1 s     |
| `AutonomousDispatch.no-reread.expect-fail.cfg`              | Mutation `Reread = FALSE`, cap 1, two ticks                                   | `InFlightWithinCap`         | 4,162 explored  | 8     | < 1 s     |
| `AutonomousDispatch.no-phase-gate.expect-fail.cfg`          | Mutation `PhaseGate = FALSE`                                                  | `PhaseOrder`                | 130 explored    | 4     | < 1 s     |
| `AutonomousDispatch.unassign-while-running.expect-fail.cfg` | Mutation `LiveWorkerGuard = FALSE`, unassign while running                    | `OneLiveWorkerPerCard`      | 703 explored    | 6     | < 1 s     |
| `AutonomousDispatch.phase-cap-above-epic.expect-fail.cfg`   | Mutation `EpicCapBoundsPhases = FALSE`, as `phase-cap`                        | `InFlightWithinCap`         | 322 explored    | 5     | < 1 s     |

The faithful configs roughly halved in size when they switched to the guarded rollback: the
unguarded one could put any card back in To Do, which opened states the code can no longer reach.

The passing configs are not vacuous: a throwaway invariant check confirmed the phases config
reaches a full phase 1 (two cards in flight) and a started phase 2.

Mutations and the fixes are constants in the one spec (`Reread`, `PhaseGate`,
`ManagerForwardsAny`, `GuardedRollback`, `LiveWorkerGuard`, `EpicCapBoundsPhases`,
`HumanReopens`, `UnassignWhileRunning`), not copies of it. Setting
`UnassignWhileRunning = FALSE` and `PhaseCap = Cap` gives back the state spaces the configs
had before those two behaviors were added; `phases`, `integration`, and `mixed` keep that
setting, since allowing unassign there grows `phases` from 300 thousand to a million states
(23 s) and `mixed` past 4 million, which would blow the time budget. The epic config covers
the unassign race, and `unassign-while-running` shows it needs nothing phase-specific.

## Findings

The model has found three real bugs, all fixed. The two below came from adding behaviors
the first version of the model left out; the rollback bug after them was the first.

### Unassigning a card whose worker runs let a second worker start

The unassign route clears the card's assignee and session link and does not stop the
worker. The claim checked only that the card was in To Do and unassigned, so after a person
unassigned a card and dragged it back to To Do, the manager could forward it and a second
worker started on the same card while the first still ran. Unassign alone was not enough:
an unassigned card In Progress fails the column check. With today's code, TLC finds it in
four steps:

```
cap 2, epic scope
2 Forward        card 1 claimed, worker starting       col <<inprogress, todo, todo>>
3 HumanUnassign  card 1 unassigned, worker still live
4 HumanMove      card 1 to To Do                       col <<todo, todo, todo>>
5 Forward        card 1 claimed again                  starting <<2, 0, 0>>
  OneLiveWorkerPerCard: card 1 has two workers
```

**Fixed**: `startWorkerForCard` stamps each worker session's `worker_card_id`, which the
unassign route does not clear, and `cardStartRefusal` refuses a card that still has a worker
session starting (its first turn has not reached the CLI) or busy (an active process or a
running active-task row, as `isSessionChatBusy` reads them). The check runs inside the
`BEGIN IMMEDIATE` claim and in the tick. Only the "starting" set is in memory; a restart kills
a worker in that window for good, so it has nothing to resume. A worker that boot recovery
resumes is found through its session row. Boot recovery deletes every `active_tasks` row and
resumes interrupted turns about 5 seconds later, so `reconcileOrphanedTasks` marks each session
it will resume (`server/boot-resume-pending.ts`) before deleting the rows, and the check counts
a marked session as live until its resume call settles. A resume that throws or starts no turn
clears the mark, so the card is claimable again. `server/autonomous-live-worker-restart.test.ts`
restarts the module over the same database to check all of this. The model's
`LiveWorkerGuard` adds `Workers(c) > 0` to `Refused`, and `unassign-while-running` keeps the
old claim as a mutation that must break `OneLiveWorkerPerCard`.

### A phase cap above the epic cap overran the autonomous epic

A running phase's claim counted only its own phase against its own cap. With the epic
autonomous, epic cap 1, and phase 1 running with cap 2, two phase 1 claims put two cards in
flight in an epic capped at 1:

```
epic cap 1, phase cap 2; phase 1 running, epic autonomous
2 Forward   card 1 claimed (phase 1 scope)            col <<inprogress, todo, todo, todo>>
3 LockSpec
4 Forward   card 2 claimed (phase 1 scope)            col <<inprogress, inprogress, todo, todo>>
  InFlightWithinCap: the epic scope has 2 cards in flight, cap 1
```

The phase API accepts any integer cap and nothing compares it to the epic's, so this was
reachable. The rule is that an autonomous epic's cap bounds every card in the epic, phase
claims included. **Fixed**: when the epic is autonomous, a phase-scope claim also counts the
epic's In Progress + Review cards against the epic's effective cap inside the same
transaction, and the tick offers no more than the smaller of the two rooms. An epic that is
not autonomous does not limit its phases. The model's `EpicCapBoundsPhases` is that check,
`phase-cap` passes with it, and `phase-cap-above-epic` keeps the old claim as a mutation.

The fix also closes the human route to an epic overrun described at the end of the next
section: every claim that can add to the epic's count now checks the epic's cap.

### Worker-start rollback reopened settled cards

The model's first bug, filed as card `1d6fb759` with the trace. **Fixed** in
`6650e7bf0` ("Guard autonomous worker-start rollback with a compare-and-set", #1623): inside
an immediate transaction, `rollbackCard` now restores the card only when it is still In
Progress and still linked to the failing start's session, and otherwise leaves it alone and
logs why. The faithful configs model that guard (`GuardedRollback = TRUE`), and
`unguarded-rollback.expect-fail` keeps the old rollback as a mutation that must still break
`SystemNeverReopensSettled`. The rest of this section is the finding as filed.

Before the fix, `rollbackCard` ran when the worker's first turn failed after the claim. It put the card back
in the column it was claimed from (To Do) and cleared the assignee without checking where the
card was then. The first turn awaits replay context, attachments, and `prepareSessionEnv`, so a
person could move the card in that window. Two consequences, each pinned by a known-violation
config until the fix landed:

- `rollback-reopen` (now `unguarded-rollback`): a card a person moved to Done comes back to
  To Do, unassigned, and is dispatched again.
- `mixed.expect-fail` (deleted; `mixed` now passes at the same bounds): when the epic is
  autonomous while a phase runs, the reopened card is claimed
  under its phase's scope, which does not count in-flight cards in other phases, and the epic
  goes over its cap:

```
cap 2; cards 1-3 in phase 1, card 4 in phase 2; phase 1 running, epic autonomous
 3 Forward    card 1 claimed (phase 1 scope)          col <<inprogress, todo, todo, todo>>
 4 HumanMove  card 1 to Done during its worker start  col <<done, todo, todo, todo>>
 5 HumanMove  card 2 to Done                          col <<done, done, todo, todo>>
 6 LockSpec
 7 Forward    card 3 claimed (phase 1 scope)          col <<done, done, inprogress, todo>>
 8 HumanMove  card 3 to Done during its worker start  col <<done, done, done, todo>>
 9 Forward    card 4 claimed (epic scope)             col <<done, done, done, inprogress>>
10 StartFail  card 1 rolled back to To Do             col <<todo, done, done, inprogress>>
11 Forward    card 1 claimed again (phase 1 scope)    col <<inprogress, done, done, inprogress>>
12 StartFail  card 3 rolled back to To Do             col <<inprogress, done, todo, inprogress>>
13 Forward    card 3 claimed again                    col <<inprogress, done, inprogress, inprogress>>
   InFlightWithinCap: the epic scope has 3 cards in flight, cap 2
```

With the guarded rollback, steps 10 and 12 leave cards 1 and 3 in Done, and `mixed` passes at
the same four-card bounds.

The model has no session ids. A worker start stamps its session synchronously, so the card's
link belongs to the latest claim; when the failing start is the card's only worker it is that
claim, and the guard reduces to "still In Progress". With more than one worker the model allows
either outcome. The faithful configs never reach that case (`OneLiveWorkerPerCard` holds), so
the session half of the guard only matters for link changes the model leaves out.

Before the epic-cap fix, a person could reach the same epic-scope overrun without any failed
start: with the epic autonomous and a phase running, drag Done cards of an earlier phase back
to To Do while a later phase's card is in flight, unassign them, and run the earlier phase.
Phase claims now check the autonomous epic's cap, so that route is closed too. `mixed` still
sets `HumanReopens = FALSE` to stay within the time budget (with reopens and unassign it
passes 4 million states without finishing in two minutes); the single-scope configs allow it
and pass.

### Phase order: Cancelled counts as finished

"Done" in the phase rule means settled: Done or Cancelled, as `isCardSettled` defines it. A
Cancelled card is dropped work; counting only Done would let one Cancelled card hold every
later phase forever, the deadlock `isCardSettled` was written to fix. `PhaseOrder` checks
this rule. Blockers stay stricter: only a Done blocker resolves.

## Mutation traces

`no-reread`: the worker start trusts the tick's offer instead of re-reading the card and the
in-flight count inside `BEGIN IMMEDIATE`. Two ticks snapshot the same empty board and each
offers a different card:

```
cap 1, epic scope
2 TickStart  t1 snapshots 0 in flight, picks card 1   (spec open: only the spike is ready)
3 LockSpec
4 TickStart  t2 snapshots 0 in flight, picks card 2
5 TickOffer  t1 offers card 1                         offered {1}
6 TickOffer  t2 offers card 2                         offered {1, 2}
7 Forward    card 1 claimed                           col <<inprogress, todo, todo, todo>>
8 Forward    card 2 claimed from the stale offer      col <<inprogress, inprogress, todo, todo>>
  InFlightWithinCap: 2 cards in flight, cap 1
```

`no-phase-gate`: `findIncompletePredecessor` removed from ticks, claims, and phase starts.

```
cap 2, epic scope
2 LockSpec
3 Forward    card 4 (phase 2) claimed                 col <<todo, todo, todo, inprogress>>
  PhaseOrder: card 4 started while phase 1 cards 1-3 were all in To Do
```

## Conformance test

`server/autonomous-dispatch-conformance.test.ts` ties the model to the code. TLC checks the
model, not `autonomous.ts`, so a code-only change that breaks a rule would still pass
`verify:formal`. The test runs the real tick, forward, `BEGIN IMMEDIATE` claim, guarded
rollback, and phase completion and advance against a real SQLite board, and checks the same
invariants by name after every step.

- **Board.** The four-card layout of `mixed`: phase 1 holds cards 0 to 2 (card 0 is the spike),
  phase 2 holds card 3, card 2 starts blocked by card 1, and one epic-wide spec decision is
  linked to the spike. Each run picks a mode (`epic`, `phases` with phase 1 running, or
  `mixed`, which like the `mixed` config refuses moves out of Done or Cancelled), the epic's
  cap 1 or 2, a phase cap equal to it or one above, and whether the spec starts open.
- **Interleavings.** better-sqlite3 is synchronous, so the code can only interleave at await
  points: a tick waiting on its offer, and a worker start waiting on environment setup. Both
  go through `fc.scheduler()`, and a `step` command lets fast-check pick which one resumes.
  The other commands: a tick (optionally two entry points at once), a manager forward of any
  card or an offer (`ManagerForwardsAny`) with a start that will succeed or fail, a person
  moving a card to To Do, Done, or Cancelled, Finalize moving In Progress to Review to Done,
  unassign as the route does it (clearing the assignee and the session link, whether or not
  a worker runs, optionally followed by a drag to To Do), adding or removing a blocker,
  locking the spec, Run and Stop phase, and a running worker ending or failing.
- **Checks.** `PhaseOrder`, `NoDispatchWithUnresolvedBlockers`, and
  `NoBuildDispatchWithOpenSpec` run inside the claim transaction, against the board the claim
  commits on. The others run after every step. Column meaning comes from the column names,
  not from the code's helpers, so a change to `isCardSettled` or `isColumnDone` is checked too.
- **Agents.** Three agents, each allowed `cap` workers, so per-agent capacity (which can only
  refuse) never hides the scope cap from the claim.

Two fixed scenarios pin the two bugs in the findings. It runs 1,000 generated scenarios from a
fixed seed in about 4 seconds. On failure, fast-check
prints the seed, the replay path, and a shrunk command list, and the error lists the steps in
words. Replay with `FC_SEED=<seed> FC_PATH=<path>`; raise `FC_RUNS` for a longer local run.

Each mutation below was applied to `autonomous.ts` by hand, caught, and reverted. Run index
is the first failing run out of 1,000, for seeds 20261201, 1, 2, and 3:

| Mutation                                             | Invariant that fails               | First failing run |
| ---------------------------------------------------- | ---------------------------------- | ----------------- |
| Rollback without the In Progress and session guard   | `SystemNeverReopensSettled`        | 80, 8, 118, 20    |
| Claim skips the in-transaction cap check             | `InFlightWithinCap`                | 53, 194, 122, 239 |
| `cardStartRefusal` skips `findIncompletePredecessor` | `PhaseOrder`                       | 6, 20, 26, 29     |
| `cardStartRefusal` skips the blocker check           | `NoDispatchWithUnresolvedBlockers` | 18, 10, 4, 12     |
| `cardStartRefusal` skips the open-spec check         | `NoBuildDispatchWithOpenSpec`      | 4, 12, 28, 1      |
| `cardStartRefusal` skips the To Do column check      | `SystemNeverReopensSettled`        | 5, 7, 20, 16      |
| `cardStartRefusal` skips the live-worker check       | `OneLiveWorkerPerCard`             | 317, 68, 47, 60   |
| Phase claim skips the autonomous epic's cap          | `InFlightWithinCap`                | 404, 273, 266, 41 |
| `cardStartRefusal` skips the assignee check          | none                               | not caught        |

The assignee check no longer guards any invariant: a card assigned to a live worker is
refused by the live-worker check, and one whose worker ended may start again, as a requeue
would. It stays in the code for cards a person assigned by hand.

Moving the cap re-read out of the transaction while keeping it synchronous is not observable
in one process: nothing can run between a synchronous read and the write after it. The
mutation that matters in-process is dropping the re-read and trusting the tick's count, which
is the model's `Reread = FALSE`.

To add a command for a behavior the model leaves out, give `Command` a new variant, generate
it in `commandArb`, apply it in `apply`, and name it in `describeCommand`. A setting the
model fixes goes in `RunConfig` and `buildBoard` instead, as `phaseCap` does. When a new
command breaks an invariant in the current code, fix the code or file the bug and mark the
test with `it.fails` pointing at the card; do not drop the command.

## What the model leaves out

Review these before trusting the rule. Each one is a place the real system can do something
the model cannot.

- **One epic.** Several autonomous epics on one board are not modeled. Their caps and
  per-epic single-flight gates are independent in the code, but no check covers them together.
- **Two caps.** Every phase shares `PhaseCap`; in the code each phase has its own. Phases
  never count each other's cards, so one shared value loses nothing for the phase scopes.
- **Per-agent capacity and routing** (`scopeAgentActiveCounts`, `pickWorkerAgent`,
  `pickAgentForCard`). They can only refuse a start, so they cannot break these invariants.
  "No agent free" is modeled as an offer that lapses.
- **The manager's bookkeeping.** Retry caps, holds, `withdrawOffer`, and offer expiry times are
  reduced to "an offer may lapse". The manager may forward any card, offered or not
  (`ManagerForwardsAny`).
- **The per-epic single-flight gate** (`inflightLoops`). The model lets two ticks overlap
  anyway, which is weaker than the code and covers the epic-key and phase-key gates running
  side by side.
- **SQLite itself.** `BEGIN IMMEDIATE` is one atomic step. Busy timeouts, `SQLITE_BUSY`
  errors, and writers outside this process are not modeled.
- **What the rollback restores.** The model sets the card back to To Do and unassigned. The
  code restores the claimed column and position, the pre-claim assignee and session link, and
  keeps the title and description as they are now (a person may have edited them); the model
  does not track card text, position, or session ids. People relinking a card to another
  session are not modeled either.
- **Failures between the claim and the assignee stamp.** The synchronous part of
  `startWorkerForCard` (claim, session row, assignee) is one step. A throw there runs the same
  rollback as a failed first turn, so it is covered by `StartFail`.
- **Hub restart and boot recovery** (`restoreAutonomousCrons`, `pauseManagerlessRunningEpics`,
  crash-resume of worker sessions), remote workers, and the Finalize, review, and reviewer
  flows. Finalize is reduced to "In Progress to Review" and "Review to Done". A restart is left
  out because, as the live-worker check sees it, it only removes workers: starting workers die
  and interrupted ones stay counted until their resume settles. Removing a worker is already
  a step (`WorkerEnd`, `StartFail`), so a `Restart` action would add states without adding a
  new way to break `OneLiveWorkerPerCard`. The restart Vitest test covers the code side.
- **Workers the live-worker check cannot see.** The check finds worker sessions by
  `sessions.worker_card_id`, which only dispatch sets. A session a person linked to the card
  by hand and then unassigned is invisible to it, so a person can still start a second worker
  on such a card by unassigning it and dragging it to To Do. An idle worker session that
  Finalize wakes again after a second worker started is not modeled either.
- **Humans moving cards into In Progress or Review**, card creation and deletion, moving cards
  between phases or epics, editing blockers, reordering phases, and turning the epic's
  autonomy on or off. The board is fixed at the bounds above.
- **A person starting one card from the epic** (`startedByPerson`, the ticket menu's Start
  session). It uses the same claim transaction, live-worker check, blocker gate and guarded
  rollback, but on purpose skips the caps, phase order and open-spec gate, and runs while
  nothing is dispatching. Its card counts as in flight, so automatic claims wait for it, but
  such starts can take a scope past its cap. `InFlightWithinCap`, `PhaseOrder` and
  `NoBuildDispatchWithOpenSpec` are promises about automatic dispatch only.
- **Column names.** Columns are the five default lanes. The code matches Done and Cancelled
  by substring, so renamed columns are out of scope. A Cancelled blocker never resolves (the
  code treats only Done as resolving), which the model keeps.
- **Liveness.** Only safety is checked: nothing says dispatch eventually makes progress.
- **Bounds.** Three or four cards and one tick for the passing configs, four cards and up to
  two ticks for the mutation configs, two phases, cap 1 or 2. Bugs that need more cards or more
  phases would not show up.
