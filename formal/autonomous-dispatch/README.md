# Autonomous dispatch model

`AutonomousDispatch.tla` models autonomous dispatch for one epic in `server/autonomous.ts`:

- the tick (`runAutonomousLoopInner`) that offers ready cards to the epic manager;
- the slot claim in `startWorkerForCard`, run inside `db.transaction(...).immediate`;
- the asynchronous first turn (`startEpicWorkerTurn`), which can fail and call `rollbackCard`;
- phase ordering (`findIncompletePredecessor`), phase completion, and auto-advance (`maybeAdvanceToNextPhase`);
- blocker gating (`hasUnresolvedBlockers` in `server/kanban-blockers.ts`);
- the open-spec gate.

The tick's snapshot and its offer are separate steps, and two tick processes run at once, so
every offer can be stale by the time the manager forwards it. The claim is the only gate the
invariants rely on. People, Finalize, and the manager act between any two steps: they open
PRs, merge, requeue a card whose worker ended, drag cards to To Do, Done, or Cancelled,
unassign, run and stop phases, and lock spec decisions.

## Invariants

These names are the contract the fast-check conformance test checks against the real code.

| Invariant                          | Rule                                                                                                                                                                               |
| ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `TypeOK`                           | Variables stay in their domains                                                                                                                                                    |
| `InFlightWithinCap`                | Every scope that is dispatching (a running phase, or the autonomous epic) holds at most its effective cap of In Progress + Review cards. An integration branch forces the cap to 1 |
| `OneLiveWorkerPerCard`             | A card never has more than one worker session, starting or running                                                                                                                 |
| `PhaseOrder`                       | No claim commits while an earlier phase holds a card that is neither Done nor Cancelled                                                                                            |
| `NoDispatchWithUnresolvedBlockers` | No claim commits while one of the card's blockers is outside Done                                                                                                                  |
| `NoBuildDispatchWithOpenSpec`      | No non-spike card is claimed while spec decisions are open                                                                                                                         |
| `SystemNeverReopensSettled`        | Only a person moves a card out of Done or Cancelled (checked by the known-violation config)                                                                                        |

`PhaseOrder`, `NoDispatchWithUnresolvedBlockers`, and `NoBuildDispatchWithOpenSpec` are
checked at the moment a claim commits, against the real board state, not against what the
code checked. A person can always drag a Done card back to To Do afterwards, so a version
that holds in every state would fail on legal human moves.

## Bounds and results

The passing configs other than `mixed-fixed` use three cards: phase 1 holds cards 1 and 2 (card 1 is a spike), phase 2
holds card 3, blocked by card 2. A Cancelled card 2 settles phase 1 but leaves the blocker
unresolved, so the blocker gate is not implied by phase order. Spec decisions start open.
Cap 2 unless noted. These configs run one tick process: the manager may forward any card
(`ManagerForwardsAny`) and the claim re-reads everything, so offers cannot change the result,
and the first draft with two ticks and four cards needed 42 million distinct states and 10
minutes on 16 cores.

`mixed-fixed`, the known-violation configs, and the mutation configs use four cards (phase 1:
cards 1 to 3, card 3 blocked by card 2; phase 2: card 4). `mixed-fixed` and
`mixed.expect-fail` differ only in `GuardedRollback`, so the pair isolates the fix. `no-reread` runs two tick processes, since the
mutation is about stale offers.

Numbers are from TLC 1.7.4 with `-workers 2`, the CPU count of the Finalize gate runner.
`npm run verify:formal` runs all ten configs in the repo in about 50 seconds.

| Config                                               | Setup                                                       | Expect                      | Distinct states  | Depth | Wall time |
| ---------------------------------------------------- | ----------------------------------------------------------- | --------------------------- | ---------------- | ----- | --------- |
| `AutonomousDispatch.cfg`                             | Epic-scope dispatch; people may reopen Done cards           | pass                        | 158,376          | 23    | 5 s       |
| `AutonomousDispatch.phases.cfg`                      | Phase-scope dispatch, phase 1 running, both phases armed    | pass                        | 599,520          | 27    | 15 s      |
| `AutonomousDispatch.integration.cfg`                 | As `phases`, with an integration branch (cap 2 forced to 1) | pass                        | 380,640          | 25    | 9 s       |
| `AutonomousDispatch.mixed-fixed.cfg`                 | Same bounds as `mixed`, with the rollback fix               | pass                        | 540,184          | 18    | 13 s      |
| `AutonomousDispatch.mixed.expect-fail.cfg`           | Epic autonomous and phases running at once, code as written | `InFlightWithinCap`         | 209,281 explored | 13    | 4 s       |
| `AutonomousDispatch.rollback-reopen.expect-fail.cfg` | Epic scope, code as written                                 | `SystemNeverReopensSettled` | 209 explored     |       | 1 s       |
| `AutonomousDispatch.no-reread.expect-fail.cfg`       | Mutation `Reread = FALSE`, cap 1, two ticks                 | `InFlightWithinCap`         | 4,749 explored   | 8     | 1 s       |
| `AutonomousDispatch.no-phase-gate.expect-fail.cfg`   | Mutation `PhaseGate = FALSE`                                | `PhaseOrder`                | 144 explored     | 3     | 1 s       |

The passing configs are not vacuous: a throwaway invariant check confirmed the phases config
reaches a full phase 1 (two cards in flight) and a started phase 2.

Mutations and the fix are constants in the one spec (`Reread`, `PhaseGate`,
`ManagerForwardsAny`, `GuardedRollback`, `HumanReopens`), not copies of it.

## Findings

The model found one real bug, filed as card `1d6fb759` with the trace.

`rollbackCard` runs when the worker's first turn fails after the claim. It puts the card back
in the column it was claimed from (To Do) and clears the assignee without checking where the
card is now. The first turn awaits replay context, attachments, and `prepareSessionEnv`, so a
person can move the card in that window. Two consequences, each pinned by a known-violation
config that must keep failing until the fix lands:

- `rollback-reopen`: a card a person moved to Done comes back to To Do, unassigned, and is
  dispatched again.
- `mixed`: when the epic is autonomous while a phase runs, the reopened card is claimed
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

With the rollback limited to a card still in In Progress (`GuardedRollback = TRUE`),
`mixed-fixed` passes at the same four-card bounds. When the fix merges, set `GuardedRollback = TRUE` in the faithful
configs and delete the two known-violation configs.

A person can reach the same epic-scope overrun without any failed start: with the epic
autonomous and a phase running, drag Done cards of an earlier phase back to To Do while a
later phase's card is in flight, unassign them, and run the earlier phase. The model treats
that as a human override, so `mixed-fixed` sets `HumanReopens = FALSE`; the single-scope
configs allow it and still pass.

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

## What the model leaves out

Review these before trusting the rule. Each one is a place the real system can do something
the model cannot.

- **One epic.** Several autonomous epics on one board are not modeled. Their caps and
  per-epic single-flight gates are independent in the code, but no check covers them together.
- **One cap.** The epic and every phase share `Cap`. In the code a phase's
  `autonomous_max_concurrent` can differ from the epic's; a phase-scope claim with a bigger cap
  than the epic's can overrun the epic's cap when both dispatch.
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
- **Failures between the claim and the assignee stamp.** The synchronous part of
  `startWorkerForCard` (claim, session row, assignee) is one step. A throw there runs the same
  rollback as a failed first turn, so it is covered by `StartFail`.
- **Hub restart and boot recovery** (`restoreAutonomousCrons`, `pauseManagerlessRunningEpics`,
  crash-resume of worker sessions), remote workers, and the Finalize, review, and reviewer
  flows. Finalize is reduced to "In Progress to Review" and "Review to Done".
- **Humans unassigning a card whose worker is still running.** The unassign route does not
  stop the session, so a person can do this and a second worker can then start on the card.
  The model treats it as an explicit override and only allows unassign once no worker runs.
- **Humans moving cards into In Progress or Review**, card creation and deletion, moving cards
  between phases or epics, editing blockers, reordering phases, and turning the epic's
  autonomy on or off. The board is fixed at the bounds above.
- **Column names.** Columns are the five default lanes. The code matches Done and Cancelled
  by substring, so renamed columns are out of scope. A Cancelled blocker never resolves (the
  code treats only Done as resolving), which the model keeps.
- **Liveness.** Only safety is checked: nothing says dispatch eventually makes progress.
- **Bounds.** Three or four cards and one tick for the passing configs, four cards and up to
  two ticks for the failing ones, two phases, cap 1 or 2. Bugs that need more cards or more
  phases would not show up.
