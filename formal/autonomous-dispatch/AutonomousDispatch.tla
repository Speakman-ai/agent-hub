---- MODULE AutonomousDispatch ----
(* Autonomous dispatch for one epic: the tick that offers ready cards to the
   epic manager (runAutonomousLoopInner in server/autonomous.ts), the slot
   claim a worker start runs inside db.transaction(...).immediate
   (startWorkerForCard), the asynchronous worker start that can fail and roll
   the card back, phase ordering (findIncompletePredecessor), phase completion
   and auto-advance (maybeAdvanceToNextPhase), blocker gating
   (hasUnresolvedBlockers), and the open-spec gate.

   Everything a person or another subsystem does to the board is an action
   that can happen between any two dispatch steps. README.md lists what the
   model leaves out. *)
EXTENDS Integers, FiniteSets

CONSTANTS
    PhaseOf,            \* card -> phase number; cards are DOMAIN PhaseOf, phases 1..N in board order
    Blocks,             \* set of <<c, b>>: card c is blocked by card b
    Spikes,             \* spike cards, dispatchable while spec decisions are open
    Cap,                \* the epic's autonomous_max_concurrent
    PhaseCap,           \* every phase's autonomous_max_concurrent
    IntegrationBranch,  \* epic.pr_base_branch is set: the effective cap is forced to 1
    Armed,              \* phases with auto-dispatch enabled (phase.autonomous)
    EpicAutoInit,       \* epic.autonomous at start
    RunningInit,        \* phases already running at start
    SpecOpenInit,       \* spec decisions still open at start
    Ticks,              \* concurrent tick processes
    HumanReopens,       \* people may drag a Done or Cancelled card back to To Do
    UnassignWhileRunning, \* people may unassign a card whose worker still runs
    \* Mutation switches. The faithful model sets all six to TRUE.
    Reread,             \* the claim re-reads the card and the in-flight count inside the transaction
    PhaseGate,          \* findIncompletePredecessor gates ticks, claims, and phase starts
    ManagerForwardsAny, \* the manager may forward any card, not only ones it was offered
    GuardedRollback,    \* rollbackCard is a compare-and-set on the column and the session link
    LiveWorkerGuard,    \* the claim refuses a card that still has a live worker
    EpicCapBoundsPhases \* a phase-scope claim also holds the autonomous epic to its cap

Cards == DOMAIN PhaseOf
Phases == {PhaseOf[c] : c \in Cards}
Columns == {"todo", "inprogress", "review", "done", "cancelled"}
\* Scope ids: a phase number, the whole epic, or no running scope.
Epic == 0
Paused == -1

VARIABLES
    col,          \* card -> column
    assigned,     \* card -> assignee set
    starting,     \* card -> worker sessions created whose first turn has not started yet
    live,         \* card -> worker sessions running a turn
    offered,      \* cards the manager holds as live offers
    tick,         \* tick process -> [pc, pending]
    running,      \* phase -> phase.autonomous_running
    epicAuto,     \* epic.autonomous
    specOpen,     \* open spec decisions exist
    badStarts,    \* ghost: rules that did not hold in the state a claim committed in
    reopened      \* ghost: a system action moved a Done or Cancelled card back to To Do

vars == <<col, assigned, starting, live, offered, tick, running, epicAuto, specOpen,
          badStarts, reopened>>

-----------------------------------------------------------------------------
(* Board predicates, as the code reads them. *)

\* isCardSettled: Done or Cancelled. Phase ordering and completion use this.
Settled(c) == col[c] \in {"done", "cancelled"}

\* In Progress + Review: what the tick and the claim count against the cap.
InFlight(c) == col[c] \in {"inprogress", "review"}

\* findIncompletePredecessor: an earlier phase still holds a live card.
IncompletePred(p) == \E c \in Cards : PhaseOf[c] < p /\ ~Settled(c)

\* hasUnresolvedBlockers: a blocker resolves only in a Done column, so a
\* Cancelled blocker stays unresolved.
Unresolved(c) == \E b \in Cards : <<c, b>> \in Blocks /\ col[b] # "done"

SpecHolds(c) == specOpen /\ c \notin Spikes

\* The scope's cap; an integration branch forces every cap to 1.
EffCap(s) == IF IntegrationBranch THEN 1 ELSE IF s = Epic THEN Cap ELSE PhaseCap

Workers(c) == starting[c] + live[c]

\* cardStartRefusal (retry cap and holds left out).
Refused(c) ==
    \/ col[c] # "todo"
    \/ assigned[c]
    \/ (PhaseGate /\ IncompletePred(PhaseOf[c]))
    \/ Unresolved(c)
    \/ SpecHolds(c)
    \/ (LiveWorkerGuard /\ Workers(c) > 0)

ScopeCards(s) == IF s = Epic THEN Cards ELSE {c \in Cards : PhaseOf[c] = s}

ScopeCount(s) == Cardinality({c \in ScopeCards(s) : InFlight(c)})

\* Room the scope has under its cap. A phase scope also has to fit under the
\* autonomous epic's cap, since the epic's cap bounds every card it holds.
Room(s) ==
    LET own == EffCap(s) - ScopeCount(s)
        epicRoom == EffCap(Epic) - ScopeCount(Epic)
    IN IF s # Epic /\ EpicCapBoundsPhases /\ epicAuto /\ epicRoom < own THEN epicRoom ELSE own

\* dispatchScopeForCard: the card's phase if it is running, else the epic if
\* it is autonomous, else nothing runs it.
ScopeOf(c) ==
    IF running[PhaseOf[c]] THEN PhaseOf[c]
    ELSE IF epicAuto THEN Epic ELSE Paused

ScopeComplete(s) == ScopeCards(s) # {} /\ \A c \in ScopeCards(s) : Settled(c)

HasLiveWork(p) == \E c \in ScopeCards(p) : ~Settled(c)

\* maybeAdvanceToNextPhase: the first later phase with live work.
NextLivePhase(p) ==
    LET later == {q \in Phases : q > p /\ HasLiveWork(q)}
    IN IF later = {} THEN 0 ELSE CHOOSE q \in later : \A r \in later : q <= r

DispatchingScopes == {p \in Phases : running[p]} \cup (IF epicAuto THEN {Epic} ELSE {})

-----------------------------------------------------------------------------
Init ==
    /\ col = [c \in Cards |-> "todo"]
    /\ assigned = [c \in Cards |-> FALSE]
    /\ starting = [c \in Cards |-> 0]
    /\ live = [c \in Cards |-> 0]
    /\ offered = {}
    /\ tick = [t \in Ticks |-> [pc |-> "idle", pending |-> {}]]
    /\ running = [p \in Phases |-> p \in RunningInit]
    /\ epicAuto = EpicAutoInit
    /\ specOpen = SpecOpenInit
    /\ badStarts = {}
    /\ reopened = FALSE

-----------------------------------------------------------------------------
(* The tick. Its first step runs synchronously from the scope's completion
   check to the offer count; the offer lands after awaits, so other actions
   can run between the snapshot and the offer. *)

TickComplete(t, s) ==
    /\ ScopeComplete(s)
    /\ IF s = Epic
       THEN /\ epicAuto' = FALSE
            /\ UNCHANGED running
       ELSE LET nxt == NextLivePhase(s)
                advance == nxt # 0 /\ nxt \in Armed /\ ~(PhaseGate /\ IncompletePred(nxt))
            IN /\ running' = [q \in Phases |-> IF q = s THEN FALSE
                                                ELSE IF advance /\ q = nxt THEN TRUE
                                                ELSE running[q]]
               /\ UNCHANGED epicAuto
    /\ UNCHANGED <<col, assigned, starting, live, offered, tick, specOpen, badStarts, reopened>>

\* A running phase whose predecessor is incomplete stops itself.
TickStopWaitingPhase(t, s) ==
    /\ s # Epic
    /\ PhaseGate /\ IncompletePred(s)
    /\ running' = [running EXCEPT ![s] = FALSE]
    /\ UNCHANGED <<col, assigned, starting, live, offered, tick, epicAuto, specOpen, badStarts,
                   reopened>>

TickSnapshot(t, s) ==
    /\ ~ScopeComplete(s)
    /\ ~(s # Epic /\ PhaseGate /\ IncompletePred(s))
    /\ LET stale == {c \in offered : Refused(c)}
           live_offers == {c \in (offered \ stale) : c \in ScopeCards(s)}
           ready == {c \in ScopeCards(s) : ~Refused(c)} \ offered
           slots == Room(s) - Cardinality(live_offers)
       IN \E pick \in SUBSET ready :
            /\ pick # {}
            /\ Cardinality(pick) <= slots
            /\ offered' = offered \ stale
            /\ tick' = [tick EXCEPT ![t] = [pc |-> "offer", pending |-> pick]]
    /\ UNCHANGED <<col, assigned, starting, live, running, epicAuto, specOpen, badStarts,
                   reopened>>

TickStart(t) ==
    /\ tick[t].pc = "idle"
    /\ \E s \in DispatchingScopes :
         \/ TickComplete(t, s)
         \/ TickStopWaitingPhase(t, s)
         \/ TickSnapshot(t, s)

TickOffer(t) ==
    /\ tick[t].pc = "offer"
    /\ offered' = offered \cup tick[t].pending
    /\ tick' = [tick EXCEPT ![t] = [pc |-> "idle", pending |-> {}]]
    /\ UNCHANGED <<col, assigned, starting, live, running, epicAuto, specOpen, badStarts,
                   reopened>>

\* An offer the manager never acted on lapses.
OfferLapse(c) ==
    /\ c \in offered
    /\ offered' = offered \ {c}
    /\ UNCHANGED <<col, assigned, starting, live, tick, running, epicAuto, specOpen, badStarts,
                   reopened>>

-----------------------------------------------------------------------------
(* The manager forwards a card and startWorkerForCard runs. Everything up to
   and including stamping the assignee is synchronous, so it is one step.
   Reread = FALSE is the mutation where the start trusts the tick's offer
   instead of re-reading the card and the count in the transaction. *)

Violations(c) ==
    (IF IncompletePred(PhaseOf[c]) THEN {"phase"} ELSE {})
    \cup (IF Unresolved(c) THEN {"blocker"} ELSE {})
    \cup (IF SpecHolds(c) THEN {"spec"} ELSE {})

Forward(c) ==
    /\ \/ c \in offered
       \/ ManagerForwardsAny
    /\ offered' = offered \ {c}
    /\ LET s == ScopeOf(c)
           claim == /\ s # Paused
                    /\ IF Reread THEN ~Refused(c) /\ Room(s) > 0
                       ELSE c \in offered
       IN IF claim
          THEN /\ col' = [col EXCEPT ![c] = "inprogress"]
               /\ assigned' = [assigned EXCEPT ![c] = TRUE]
               /\ starting' = [starting EXCEPT ![c] = @ + 1]
               /\ badStarts' = badStarts \cup Violations(c)
          ELSE UNCHANGED <<col, assigned, starting, badStarts>>
    /\ UNCHANGED <<live, tick, running, epicAuto, specOpen, reopened>>

\* startEpicWorkerTurn hands the first turn to the CLI.
StartOk(c) ==
    /\ starting[c] > 0
    /\ starting' = [starting EXCEPT ![c] = @ - 1]
    /\ live' = [live EXCEPT ![c] = @ + 1]
    /\ UNCHANGED <<col, assigned, offered, tick, running, epicAuto, specOpen, badStarts,
                   reopened>>

\* startEpicWorkerTurn fails after its awaits and rollbackCard runs. Inside an
\* immediate transaction it puts the card back in the column it was claimed
\* from (To Do) and restores the assignee, but only when the card is still In
\* Progress and still linked to the failing start's session; otherwise it
\* leaves the card alone. Each claim stamps its own session synchronously, so
\* the link belongs to the latest claim. With one worker on the card the
\* failing start is that claim; with more, the counters cannot tell which
\* start is failing, so both outcomes are allowed. GuardedRollback = FALSE is
\* the unguarded rollback the code had before the fix.
StartFail(c) ==
    /\ starting[c] > 0
    /\ starting' = [starting EXCEPT ![c] = @ - 1]
    /\ \E linked \in (IF Workers(c) = 1 THEN {TRUE} ELSE BOOLEAN) :
         IF GuardedRollback /\ ~(col[c] = "inprogress" /\ linked)
         THEN UNCHANGED <<col, assigned, reopened>>
         ELSE /\ col' = [col EXCEPT ![c] = "todo"]
              /\ assigned' = [assigned EXCEPT ![c] = FALSE]
              /\ reopened' = (reopened \/ Settled(c))
    /\ UNCHANGED <<live, offered, tick, running, epicAuto, specOpen, badStarts>>

WorkerEnd(c) ==
    /\ live[c] > 0
    /\ live' = [live EXCEPT ![c] = @ - 1]
    /\ UNCHANGED <<col, assigned, starting, offered, tick, running, epicAuto, specOpen,
                   badStarts, reopened>>

-----------------------------------------------------------------------------
(* Finalize, the manager's requeue, and people. *)

OpenPr(c) ==
    /\ col[c] = "inprogress"
    /\ col' = [col EXCEPT ![c] = "review"]
    /\ UNCHANGED <<assigned, starting, live, offered, tick, running, epicAuto, specOpen,
                   badStarts, reopened>>

Merge(c) ==
    /\ col[c] = "review"
    /\ col' = [col EXCEPT ![c] = "done"]
    /\ UNCHANGED <<assigned, starting, live, offered, tick, running, epicAuto, specOpen,
                   badStarts, reopened>>

\* A worker that ended without shipping is requeued for another try.
Requeue(c) ==
    /\ Workers(c) = 0
    /\ InFlight(c)
    /\ col' = [col EXCEPT ![c] = "todo"]
    /\ assigned' = [assigned EXCEPT ![c] = FALSE]
    /\ UNCHANGED <<starting, live, offered, tick, running, epicAuto, specOpen, badStarts,
                   reopened>>

\* A person drags a card to To Do, Done, or Cancelled. The move route keeps
\* the assignee. HumanReopens = FALSE keeps settled cards settled.
HumanMove(c, to) ==
    /\ to \in {"todo", "done", "cancelled"}
    /\ col[c] # to
    /\ HumanReopens \/ ~Settled(c)
    /\ col' = [col EXCEPT ![c] = to]
    /\ UNCHANGED <<assigned, starting, live, offered, tick, running, epicAuto, specOpen,
                   badStarts, reopened>>

\* Unassign from the card menu. The route clears the assignee and the session
\* link and does not stop the worker, so with UnassignWhileRunning a person can
\* detach a live worker from the card.
HumanUnassign(c) ==
    /\ assigned[c]
    /\ UnassignWhileRunning \/ Workers(c) = 0
    /\ assigned' = [assigned EXCEPT ![c] = FALSE]
    /\ UNCHANGED <<col, starting, live, offered, tick, running, epicAuto, specOpen, badStarts,
                   reopened>>

\* startAutonomousPhase.
RunPhase(p) ==
    /\ p \in Armed
    /\ ~running[p]
    /\ ~(PhaseGate /\ IncompletePred(p))
    /\ running' = [running EXCEPT ![p] = TRUE]
    /\ UNCHANGED <<col, assigned, starting, live, offered, tick, epicAuto, specOpen, badStarts,
                   reopened>>

StopPhase(p) ==
    /\ running[p]
    /\ running' = [running EXCEPT ![p] = FALSE]
    /\ UNCHANGED <<col, assigned, starting, live, offered, tick, epicAuto, specOpen, badStarts,
                   reopened>>

LockSpec ==
    /\ specOpen
    /\ specOpen' = FALSE
    /\ UNCHANGED <<col, assigned, starting, live, offered, tick, running, epicAuto, badStarts,
                   reopened>>

-----------------------------------------------------------------------------
Next ==
    \/ \E t \in Ticks : TickStart(t) \/ TickOffer(t)
    \/ \E c \in Cards :
         \/ OfferLapse(c) \/ Forward(c) \/ StartOk(c) \/ StartFail(c) \/ WorkerEnd(c)
         \/ OpenPr(c) \/ Merge(c) \/ Requeue(c) \/ HumanUnassign(c)
         \/ \E to \in Columns : HumanMove(c, to)
    \/ \E p \in Phases : RunPhase(p) \/ StopPhase(p)
    \/ LockSpec

Spec == Init /\ [][Next]_vars

-----------------------------------------------------------------------------
(* Invariants. The names are the contract the conformance test checks. *)

\* TypeOK: every variable holds a value of its declared type.
TypeOK ==
    /\ col \in [Cards -> Columns]
    /\ assigned \in [Cards -> BOOLEAN]
    /\ starting \in [Cards -> Nat]
    /\ live \in [Cards -> Nat]
    /\ offered \subseteq Cards
    /\ \A t \in Ticks : tick[t].pc \in {"idle", "offer"} /\ tick[t].pending \subseteq Cards
    /\ running \in [Phases -> BOOLEAN]
    /\ epicAuto \in BOOLEAN
    /\ specOpen \in BOOLEAN
    /\ badStarts \subseteq {"phase", "blocker", "spec"}
    /\ reopened \in BOOLEAN

\* InFlightWithinCap: every scope that is dispatching holds at most its
\* effective cap of In Progress + Review cards.
InFlightWithinCap == \A s \in DispatchingScopes : ScopeCount(s) <= EffCap(s)

\* OneLiveWorkerPerCard: a card never has more than one live worker session.
OneLiveWorkerPerCard == \A c \in Cards : Workers(c) <= 1

\* PhaseOrder: no card starts while an earlier phase of its epic still holds
\* a card that is neither Done nor Cancelled.
PhaseOrder == "phase" \notin badStarts

\* NoDispatchWithUnresolvedBlockers: no card starts while a card blocking it
\* is unresolved.
NoDispatchWithUnresolvedBlockers == "blocker" \notin badStarts

\* NoBuildDispatchWithOpenSpec: no build card starts while its epic still
\* has an open spec card.
NoBuildDispatchWithOpenSpec == "spec" \notin badStarts

\* SystemNeverReopensSettled: only a person may take a card out of Done or
\* Cancelled (Done means merged).
SystemNeverReopensSettled == ~reopened

-----------------------------------------------------------------------------
(* Bounds used by the configs. *)

\* Passing configs. Phase 1: cards 1 and 2 (card 1 is a spike). Phase 2:
\* card 3, blocked by card 2. A Cancelled card 2 settles phase 1 but leaves
\* the blocker unresolved, so the blocker gate is not implied by phase order.
Small == <<1, 1, 2>>
SmallBlocks == {<<3, 2>>}

\* Known-violation and mutation configs. Phase 1: cards 1-3 (card 3 blocked
\* by card 2). Phase 2: card 4.
Layout == <<1, 1, 1, 2>>
LayoutBlocks == {<<3, 2>>}

SpikeOne == {1}
NoBlocks == {}
====
