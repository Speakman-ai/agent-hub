------------------------------ MODULE FinalizeAutomation ------------------------------
(***************************************************************************)
(* Finalize automation for one session, its kanban card, and its native   *)
(* PR: auto-start, the turn-error gate, auto-push, the three automated    *)
(* merge paths, a person's merge, Hub restarts with boot re-trigger, the  *)
(* stuck-run reaper, and infra retries. See README.md for the mapping to  *)
(* server/finalize/automation-runner.ts, server/native-pr/service.ts and  *)
(* the rest.                                                               *)
(*                                                                         *)
(* Heads are the session's commits, numbered in order. A run validates   *)
(* the head it started on; the PR head moves when a run pushes or a       *)
(* person pushes the branch. Each merge path is two steps, as in the      *)
(* code: the gate (session gates plus the branch-protection check of the  *)
(* live head) and the git landing, with awaits between them.              *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets

CONSTANTS
    MaxHead,        \* session commits 1..MaxHead
    MaxRuns,        \* Finalize run rows
    InfraCap,       \* infra retry generations per run
    CrashCap,       \* boot re-trigger stops once a head was interrupted this often
    MaxRestarts,    \* Hub restarts
    Level,          \* session automation level: "push" or "merge"
    DeleteBranchOnMerge,
    \* Behaviors of the code; TRUE is the code as fixed.
    PinMergeHead,              \* the merge lands only the head its gate judged
    MergeMutex,                \* one native merge per PR at a time
    HookTurnErrorGate,         \* the checks-passed retry honors the turn-error gate
    AutoPushRechecksTurnError, \* auto-push re-reads the turn error before merging
    LandRechecksTurnError,     \* automation's land guard re-reads it right before update-ref
    AutomationArmsPr,          \* an automated merge blocked on checks arms PR auto-merge
    BootNotifiesCard,          \* a reaped run that is not re-run says so on the card
    RestartMidMerge,           \* a restart can land between the git merge and the row update
    MergeIntent,               \* a merge intent written before update-ref, reconciled after a restart
    ReapIsTerminal,            \* a reaped run's late writes cannot take its row back from infra_error
    \* Mutations; TRUE is the code.
    ChecksGate,                \* branch protection checks the head's checks
    TurnErrorGate,             \* auto-start and auto-push skip after an errored turn
    AutoStartReusesTerminal    \* agent_block kickoff reuses a finished run for the head

Heads == 1..MaxHead
RunIds == 1..MaxRuns
Actors == {"auto", "hook", "armed", "human"}
RunStatus == {"none", "active", "ready", "pushed", "failed", "infra", "reaped", "disputed"}
NoRun == [h |-> 0, st |-> "none", gen |-> 0, by |-> "auto"]

VARIABLES
    head,        \* session branch tip
    turnErr,     \* sessions.last_turn_error is set
    runs,        \* finalize_runs rows, 1..nRuns in insert order
    nRuns,
    pr,          \* "none" | "open" | "merged"
    prHead,      \* hosted PR branch tip (0 = no branch)
    branchGone,  \* head branch deleted by a merge
    checks,      \* push CI per head: "none" | "pending" | "pass" | "fail"
    validated,   \* a Finalize run validated the head (review + checks on that sha)
    armed,       \* PR-level auto-merge: "no" | "human" | "auto"
    apc,         \* auto-push: "idle" | "pushed" (pushed, merge not yet attempted)
    hook,        \* a checks-passed event waits for maybeAutoMergeAfterChecks
    mpc,         \* per merge path: "idle" | "checked" | "gated" | "landed"
    mhead,       \* head the gate judged
    mergeCount,  \* git merges landed per head
    badMerge,    \* history: a merge landed a head without passing checks
    errMerge,    \* history: an automated merge landed while the turn had errored
    disputePush, \* history: automation pushed a head a reviewer dispute stopped
    col,         \* card column: "inprogress" | "review" | "done"
    silent,      \* the latest run was reaped, not re-run, and the card says nothing
    restarts,
    intent,      \* native_pr_merge_intents: the landed head, 0 = no row
    zombies,     \* reaped runs whose orchestrator is still awaiting a step
    revived,     \* reaped runs their own orchestrator later parked at ready_to_push
    reapPush     \* history: automation pushed a run the reaper had ended

vars == <<head, turnErr, runs, nRuns, pr, prHead, branchGone, checks, validated, armed,
          apc, hook, mpc, mhead, mergeCount, badMerge, errMerge, disputePush,
          col, silent, restarts, intent, zombies, revived, reapPush>>
mergeVars == <<mpc, mhead, mergeCount, badMerge, errMerge, intent>>

ChecksOK(h) == h \in Heads /\ (validated[h] \/ checks[h] = "pass")
Used == 1..nRuns
LiveRun == \E r \in Used : runs[r].st = "active"
LiveOrParked == \E r \in Used : runs[r].st \in {"active", "ready"}
Pushed == \E r \in Used : runs[r].st = "pushed"
Disputed(h) == \E r \in Used : runs[r].h = h /\ runs[r].st = "disputed"
\* Which merges the turn-error gate is about: everything but a person's click
\* and a PR a person armed.
Automated(a) == a \in {"auto", "hook"} \/ (a = "armed" /\ armed = "auto")

----------------------------------------------------------------------------
\* Run rows

\* trigger-run.ts kickoff; card-lifecycle onStarted moves the card to In Progress.
StartRun(h, by) ==
    /\ nRuns < MaxRuns
    /\ runs' = [runs EXCEPT ![nRuns + 1] = [h |-> h, st |-> "active", gen |-> 0, by |-> by]]
    /\ nRuns' = nRuns + 1
    /\ col' = "inprogress"
    /\ silent' = FALSE

\* maybeAutoStartFinalizeForSession at a turn end (or the reconciler).
AutoStart ==
    /\ (TurnErrorGate => ~turnErr)
    /\ ~Pushed                          \* post-push session lock
    /\ ~LiveRun                         \* in_flight
    /\ ~\E r \in Used : runs[r].h = head /\ runs[r].st = "ready"   \* goes to auto-push instead
    /\ AutoStartReusesTerminal => ~\E r \in Used : runs[r].h = head  \* agent_block reuses
    /\ StartRun(head, "auto")
    /\ UNCHANGED <<head, turnErr, pr, prHead, branchGone, checks, validated, armed,
                   apc, hook, mergeVars, disputePush, restarts>>

\* A person clicks Finalize (ui_button): a fresh attempt even for a finished head.
HumanRerun ==
    /\ ~Pushed
    /\ ~LiveRun
    /\ StartRun(head, "human")
    /\ UNCHANGED <<head, turnErr, pr, prHead, branchGone, checks, validated, armed,
                   apc, hook, mergeVars, disputePush, restarts>>

SetSt(r, s) == runs' = [runs EXCEPT ![r].st = s]

RunReady(r) ==
    /\ runs[r].st = "active"
    /\ SetSt(r, "ready")
    /\ validated' = [validated EXCEPT ![runs[r].h] = TRUE]
    /\ UNCHANGED <<head, turnErr, nRuns, pr, prHead, branchGone, checks, armed, apc, hook,
                   mergeVars, disputePush, col, silent, restarts>>

\* failed and disputed both reach onTerminalFailed, which comments on the card.
RunEnds(r, s) ==
    /\ runs[r].st = "active"
    /\ SetSt(r, s)
    /\ silent' = FALSE
    /\ UNCHANGED <<head, turnErr, nRuns, pr, prHead, branchGone, checks, validated, armed,
                   apc, hook, mergeVars, disputePush, col, restarts>>

RunFails(r) == RunEnds(r, "failed")

\* review-dispute.ts: the reviewer upheld a disputed finding; a person decides.
RunDisputed(r) == RunEnds(r, "disputed")

\* infra-retry.ts: an infra failure (container_unavailable, a reaped container)
\* opens a retry run on the same head until the generation cap, then parks
\* the run with a card comment.
RunInfra(r) ==
    /\ runs[r].st = "active"
    /\ IF runs[r].gen < InfraCap /\ nRuns < MaxRuns
       THEN /\ runs' = [runs EXCEPT ![r].st = "infra",
                                    ![nRuns + 1] = [h |-> runs[r].h, st |-> "active",
                                                    gen |-> runs[r].gen + 1, by |-> runs[r].by]]
            /\ nRuns' = nRuns + 1
       ELSE /\ SetSt(r, "infra")
            /\ UNCHANGED nRuns
    /\ silent' = FALSE
    /\ UNCHANGED <<head, turnErr, pr, prHead, branchGone, checks, validated, armed,
                   apc, hook, mergeVars, disputePush, col, restarts>>

\* boot-retrigger.ts after the boot sweep or the stuck-run reaper marked run r
\* infra_error. rs is the run table with r already reaped. The crash-loop
\* count includes r itself, as the query runs after the sweep.
Retrigger(r, rs) ==
    LET interrupted == Cardinality({q \in Used : rs[q].h = rs[r].h /\ rs[q].st = "reaped"})
        quiet == /\ runs' = rs
                 /\ UNCHANGED <<nRuns, col>>
                 /\ silent' = ~BootNotifiesCard
    IN IF interrupted >= CrashCap \/ Pushed \/ nRuns = MaxRuns
       THEN quiet
       ELSE \/ quiet   \* the kickoff declined (no worktree, nothing to commit, ...)
            \/ /\ runs' = [rs EXCEPT ![nRuns + 1] = [h |-> head, st |-> "active", gen |-> 0,
                                                     by |-> rs[r].by]]
               /\ nRuns' = nRuns + 1
               /\ col' = "inprogress"
               /\ silent' = FALSE

\* stuck-run-reaper.ts: a running run with no live progress becomes infra_error.
Reap(r) ==
    /\ runs[r].st = "active"
    /\ Retrigger(r, [runs EXCEPT ![r].st = "reaped"])
    /\ UNCHANGED <<head, turnErr, pr, prHead, branchGone, checks, validated, armed,
                   apc, hook, mergeVars, disputePush, restarts, revived, reapPush>>
    \* With ReapIsTerminal every write the orchestrator makes after waking is
    \* refused, so the model does not track it.
    /\ zombies' = IF ReapIsTerminal THEN zombies ELSE zombies \cup {r}

\* The reaped run's orchestrator was only awaiting a step, not dead. When the
\* step returns green it writes ready_to_push. markFinalizeRunReadyToPush is a
\* compare-and-set on in-flight statuses, so the write only lands when
\* ReapIsTerminal is FALSE (the old `status != 'cancelled'` guard). A Hub
\* restart kills the orchestrator, so only zombies wake.
ReapedRunWakes(r) ==
    /\ r \in zombies
    /\ runs[r].st = "reaped"
    /\ zombies' = zombies \ {r}
    /\ SetSt(r, "ready")
    /\ validated' = [validated EXCEPT ![runs[r].h] = TRUE]
    /\ revived' = revived \cup {r}
    /\ UNCHANGED <<head, turnErr, nRuns, pr, prHead, branchGone, checks, armed, apc, hook,
                   mergeVars, disputePush, col, silent, restarts, reapPush>>

----------------------------------------------------------------------------
\* Pushes

Push(r) ==
    /\ pr # "merged"
    /\ SetSt(r, "pushed")
    /\ pr' = "open"
    /\ prHead' = runs[r].h
    /\ branchGone' = FALSE
    /\ checks' = [checks EXCEPT ![runs[r].h] = IF @ = "none" THEN "pending" ELSE @]
    /\ col' = "review"
    /\ silent' = FALSE

\* autoPushReadyFinalizeRun for the latest run, parked at ready_to_push.
AutoPush ==
    LET r == nRuns IN
    /\ nRuns > 0
    /\ runs[r].st = "ready"
    /\ (TurnErrorGate => ~turnErr)
    /\ apc = "idle"
    /\ Push(r)
    /\ apc' = IF Level = "merge" THEN "pushed" ELSE "idle"
    /\ disputePush' = (disputePush \/ (runs[r].by = "auto" /\ Disputed(runs[r].h)))
    /\ reapPush' = (reapPush \/ r \in revived)
    /\ UNCHANGED <<head, turnErr, nRuns, validated, armed, hook, mergeVars, restarts, zombies,
                   revived>>

\* A person clicks Push: overrides the turn-error and flake gates.
HumanPush ==
    LET r == nRuns IN
    /\ nRuns > 0
    /\ runs[r].st = "ready"
    /\ Push(r)
    /\ UNCHANGED <<head, turnErr, nRuns, validated, armed, apc, hook, mergeVars,
                   disputePush, restarts>>

\* A person pushes the session branch, or Update branch moves the PR head.
ExternalPush ==
    /\ pr = "open"
    /\ ~branchGone
    /\ prHead < head
    /\ prHead' = head
    /\ checks' = [checks EXCEPT ![head] = IF @ = "none" THEN "pending" ELSE @]
    /\ UNCHANGED <<head, turnErr, runs, nRuns, pr, branchGone, validated, armed, apc, hook,
                   mergeVars, disputePush, col, silent, restarts>>

\* Push CI finishes for a head, in any order; success fires the checks-passed hook.
CheckDone(h) ==
    /\ checks[h] = "pending"
    /\ \E res \in {"pass", "fail"} :
        /\ checks' = [checks EXCEPT ![h] = res]
        /\ hook' = (hook \/ (res = "pass" /\ pr = "open"))
    /\ UNCHANGED <<head, turnErr, runs, nRuns, pr, prHead, branchGone, validated, armed, apc,
                   mergeVars, disputePush, col, silent, restarts>>

HumanArm ==
    /\ pr = "open"
    /\ armed = "no"
    /\ armed' = "human"
    /\ UNCHANGED <<head, turnErr, runs, nRuns, pr, prHead, branchGone, checks, validated,
                   apc, hook, mergeVars, disputePush, col, silent, restarts>>

----------------------------------------------------------------------------
\* Merges: four paths into NativePrService.merge
\*   auto  : autoPushReadyFinalizeRun after its push (Merge Automatically)
\*   hook  : maybeAutoMergeAfterChecks, PR not armed, originating session at merge
\*   armed : tryAutoMergeArmedNativePr (checks-passed hook, scheduled sweep)
\*   human : the Merge button

Triggered(a) ==
    CASE a = "auto"  -> apc = "pushed"
      [] a = "hook"  -> hook
      [] a = "armed" -> armed # "no"
      [] a = "human" -> TRUE

SessionGate(a) ==
    CASE a = "auto"  -> AutoPushRechecksTurnError => ~turnErr
      [] a = "hook"  -> armed = "no" /\ Level = "merge" /\ (HookTurnErrorGate => ~turnErr)
      [] a = "armed" -> TRUE
      [] a = "human" -> TRUE

Consume(a) ==
    /\ apc' = IF a = "auto" THEN "idle" ELSE apc
    /\ hook' = IF a = "hook" THEN FALSE ELSE hook

\* Paths whose caller passes the turn-error land guard.
Guarded(a) == a \in {"auto", "hook"}

\* The caller's own gates (automation-runner.ts), before it calls merge. Git
\* awaits separate this from the branch-protection gate and from the landing.
\* The armed path and the Merge button have no caller-side gate and go
\* straight to MergeGate.
SessionCheck(a) ==
    /\ Guarded(a)
    /\ pr = "open"
    /\ mpc[a] = "idle"
    /\ Triggered(a)
    /\ Consume(a)
    /\ mpc' = [mpc EXCEPT ![a] = IF SessionGate(a) THEN "checked" ELSE "idle"]
    /\ UNCHANGED <<head, turnErr, runs, nRuns, pr, prHead, branchGone, checks, validated, armed,
                   mhead, mergeCount, badMerge, errMerge, disputePush, col, silent, restarts,
                   intent>>

\* NativePrService.merge: takes the per-PR lock, re-reads the row, and judges
\* branch protection on the live head. A leftover merge intent is reconciled
\* first (Reconcile), so the gate never runs while one is pending.
MergeGate(a) ==
    /\ IF Guarded(a) THEN mpc[a] = "checked"
                     ELSE mpc[a] = "idle" /\ pr = "open" /\ Triggered(a)
    /\ intent = 0
    /\ MergeMutex => \A b \in Actors \ {a} : mpc[b] \in {"idle", "checked"}
    /\ IF pr = "open" /\ (ChecksOK(prHead) \/ ~ChecksGate)
       THEN /\ mpc' = [mpc EXCEPT ![a] = "gated"]
            /\ mhead' = [mhead EXCEPT ![a] = prHead]
            /\ UNCHANGED armed
       ELSE \* Blocked on running checks: the merge arms PR auto-merge.
            /\ mpc' = [mpc EXCEPT ![a] = "idle"]
            /\ armed' = IF pr = "open" /\ armed = "no" /\ checks[prHead] # "fail"
                           /\ (a = "human" \/ (a \in {"auto", "hook"} /\ AutomationArmsPr))
                        THEN IF a = "human" THEN "human" ELSE "auto"
                        ELSE armed
            /\ UNCHANGED mhead
    /\ UNCHANGED <<head, turnErr, runs, nRuns, pr, prHead, branchGone, checks, validated,
                   apc, hook, mergeCount, badMerge, errMerge, disputePush, col, silent, restarts,
                   intent>>

\* merge.ts tryMergeOnce re-reads the head branch, runs the land guard, and
\* moves the base with update-ref (one step: the guard is synchronous and
\* runs immediately before the ref update). With MergeIntent the service
\* writes the intent row in that same synchronous stretch. An intent whose
\* update-ref never ran is dropped on boot and changes nothing, so the model
\* only keeps intents that landed.
Land(a) ==
    /\ mpc[a] = "gated"
    /\ IF branchGone \/ (PinMergeHead /\ prHead # mhead[a])
          \/ (LandRechecksTurnError /\ Guarded(a) /\ turnErr)
       THEN /\ mpc' = [mpc EXCEPT ![a] = "idle"]     \* missing_ref / head_moved / refused
            /\ UNCHANGED <<mergeCount, badMerge, errMerge, intent>>
       ELSE /\ mpc' = [mpc EXCEPT ![a] = "landed"]
            /\ mergeCount' = [mergeCount EXCEPT ![prHead] = IF @ < 2 THEN @ + 1 ELSE 2]
            /\ badMerge' = (badMerge \/ ~ChecksOK(prHead))
            /\ errMerge' = (errMerge \/ (Automated(a) /\ turnErr))
            /\ intent' = IF MergeIntent THEN prHead ELSE intent
    /\ UNCHANGED <<head, turnErr, runs, nRuns, pr, prHead, branchGone, checks, validated, armed,
                   apc, hook, mhead, disputePush, col, silent, restarts>>

\* Branch delete, markMerged with the intent delete in one transaction, and
\* card-on-merge moving the card to Done.
Settle(a) ==
    /\ mpc[a] = "landed"
    /\ mpc' = [mpc EXCEPT ![a] = "idle"]
    /\ intent' = 0
    /\ pr' = "merged"
    /\ branchGone' = (branchGone \/ DeleteBranchOnMerge)
    /\ col' = "done"
    /\ silent' = FALSE
    /\ UNCHANGED <<head, turnErr, runs, nRuns, prHead, checks, validated, armed, apc, hook,
                   mhead, mergeCount, badMerge, errMerge, disputePush, restarts>>

----------------------------------------------------------------------------
\* The session

TurnClean ==
    /\ turnErr' = FALSE
    /\ UNCHANGED <<head, runs, nRuns, pr, prHead, branchGone, checks, validated, armed, apc,
                   hook, mergeVars, disputePush, col, silent, restarts>>

\* An errored turn; its tail may still commit work in progress (Commit).
TurnError ==
    /\ turnErr' = TRUE
    /\ UNCHANGED <<head, runs, nRuns, pr, prHead, branchGone, checks, validated, armed, apc,
                   hook, mergeVars, disputePush, col, silent, restarts>>

Commit ==
    /\ head < MaxHead
    /\ ~Pushed     \* the post-push lock puts the session in ask mode
    /\ head' = head + 1
    /\ UNCHANGED <<turnErr, runs, nRuns, pr, prHead, branchGone, checks, validated, armed, apc,
                   hook, mergeVars, disputePush, col, silent, restarts>>

\* Hub restart: in-flight awaits die, boot-recovery sweeps every active run to
\* infra_error and re-triggers one per session. ready_to_push survives.
Restart ==
    /\ restarts < MaxRestarts
    /\ RestartMidMerge \/ \A a \in Actors : mpc[a] # "landed"
    /\ restarts' = restarts + 1
    /\ zombies' = {}
    /\ UNCHANGED <<revived, reapPush>>
    /\ apc' = "idle"
    /\ hook' = FALSE
    /\ mpc' = [a \in Actors |-> "idle"]
    /\ UNCHANGED <<head, turnErr, pr, prHead, branchGone, checks, validated, armed, mhead,
                   mergeCount, badMerge, errMerge, disputePush, intent>>
    /\ IF \E r \in Used : runs[r].st = "active"
       THEN \E r \in Used :
               /\ runs[r].st = "active"
               /\ Retrigger(r, [q \in RunIds |-> IF runs[q].st = "active"
                                                 THEN [runs[q] EXCEPT !.st = "reaped"]
                                                 ELSE runs[q]])
       ELSE UNCHANGED <<runs, nRuns, col, silent>>

\* reconcileMergeIntents on boot, or the next merge of the PR under its lock:
\* the intent's commit is in main, so finish what Settle would have done,
\* hooks included, without landing anything. Holds the PR lock, so it never
\* runs beside a merge that is mid-landing.
Reconcile ==
    /\ intent # 0
    /\ \A a \in Actors : mpc[a] # "landed"
    /\ intent' = 0
    /\ pr' = "merged"
    /\ branchGone' = (branchGone \/ DeleteBranchOnMerge)
    /\ col' = "done"
    /\ silent' = FALSE
    /\ UNCHANGED <<head, turnErr, runs, nRuns, prHead, checks, validated, armed, apc, hook,
                   mpc, mhead, mergeCount, badMerge, errMerge, disputePush, restarts>>

----------------------------------------------------------------------------

Init ==
    /\ head = 1
    /\ turnErr = FALSE
    /\ runs = [r \in RunIds |-> NoRun]
    /\ nRuns = 0
    /\ pr = "none"
    /\ prHead = 0
    /\ branchGone = FALSE
    /\ checks = [h \in Heads |-> "none"]
    /\ validated = [h \in Heads |-> FALSE]
    /\ armed = "no"
    /\ apc = "idle"
    /\ hook = FALSE
    /\ mpc = [a \in Actors |-> "idle"]
    /\ mhead = [a \in Actors |-> 0]
    /\ mergeCount = [h \in Heads |-> 0]
    /\ badMerge = FALSE
    /\ errMerge = FALSE
    /\ disputePush = FALSE
    /\ col = "inprogress"
    /\ silent = FALSE
    /\ restarts = 0
    /\ intent = 0
    /\ zombies = {}
    /\ revived = {}
    /\ reapPush = FALSE

\* Actions that never touch the reaped-orchestrator bookkeeping.
Other ==
    \/ AutoStart \/ HumanRerun
    \/ \E r \in Used : RunReady(r)
    \/ \E r \in Used : RunFails(r)
    \/ \E r \in Used : RunDisputed(r)
    \/ \E r \in Used : RunInfra(r)
    \/ HumanPush \/ ExternalPush \/ HumanArm
    \/ \E h \in Heads : CheckDone(h)
    \/ \E a \in Actors : SessionCheck(a)
    \/ \E a \in Actors : MergeGate(a)
    \/ \E a \in Actors : Land(a)
    \/ \E a \in Actors : Settle(a)
    \/ TurnClean \/ TurnError \/ Commit \/ Reconcile

Next ==
    \/ Other /\ UNCHANGED <<zombies, revived, reapPush>>
    \/ \E r \in Used : Reap(r)
    \/ \E r \in Used : ReapedRunWakes(r)
    \/ AutoPush
    \/ Restart

Spec == Init /\ [][Next]_vars

----------------------------------------------------------------------------
\* Invariants. The conformance test checks the real code against these names.

TypeOK ==
    /\ head \in Heads
    /\ turnErr \in BOOLEAN
    /\ nRuns \in 0..MaxRuns
    /\ \A r \in RunIds : runs[r].st \in RunStatus /\ runs[r].h \in 0..MaxHead
    /\ pr \in {"none", "open", "merged"}
    /\ prHead \in 0..MaxHead
    /\ armed \in {"no", "human", "auto"}
    /\ apc \in {"idle", "pushed"}
    /\ \A a \in Actors : mpc[a] \in {"idle", "checked", "gated", "landed"}
    /\ col \in {"inprogress", "review", "done"}
    /\ intent \in 0..MaxHead
    /\ zombies \subseteq RunIds /\ revived \subseteq RunIds /\ reapPush \in BOOLEAN

\* Judged on the head the merge actually lands, at the moment it lands.
NoMergeWithFailedOrPendingChecks == ~badMerge

\* No automated merge lands while the session's last turn is errored.
NoMergeAfterErroredTurn == ~errMerge

AtMostOneMergePerHead == \A h \in Heads : mergeCount[h] <= 1

\* A card In Progress with nothing live or parked always says why its last
\* run ended.
ReapedRunNeverStrandsCard == ~(col = "inprogress" /\ nRuns > 0 /\ ~LiveOrParked /\ silent)

\* Automation never pushes a head whose review ended in an upheld dispute;
\* only a person's re-run of that head may.
NoAutoPushPastDispute == ~disputePush

\* Automation never pushes a run the stuck-run reaper ended. The reap already
\* re-triggered the head; the reaped run's own orchestrator waking up later
\* must not park it again for auto-push.
NoAutoPushOfReapedRun == ~reapPush

=============================================================================
