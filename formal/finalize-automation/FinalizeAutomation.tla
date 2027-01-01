------------------------------ MODULE FinalizeAutomation ------------------------------
(***************************************************************************)
(* Finalize automation for one session, its kanban card, and its native   *)
(* PR: auto-start, the turn-error gate, auto-push, the three automated    *)
(* merge paths, a person's merge, Hub restarts with boot re-trigger, the  *)
(* stuck-run reaper, infra retries, and the auto-resolve hand-off of a    *)
(* PR that went stale. See README.md for the mapping to                  *)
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
    AutoResolve,               \* the base can move under the open PR and a resolve session takes over
    ResolveKeepsIntent,        \* the resolve session's push carries the PR's Auto Merge intent
    HookGuardsHeadSession,     \* the checks-passed retry's land guard reads the head's session at land time
    BootRecoversMerge,         \* boot retries the merge of an Auto Merge PR whose head automation pushed
    BootRerunsChecks,          \* boot re-runs push/PR CI the restart interrupted on the PR head
    FixTurns,                  \* a restart can cut off a fix turn of the active run
    TurnGoesFirst,             \* Finalize waits for a turn the restart interrupted
    QaRequired,                \* the project requires Finalize QA, so a parked run may be held back
    \* Mutations; TRUE is the code.
    ChecksGate,                \* branch protection checks the head's checks
    TurnErrorGate,             \* auto-start and auto-push skip after an errored turn
    AutoStartReusesTerminal,   \* agent_block kickoff reuses a finished run for the head
    HeldRunAdvances,           \* the start after that turn gets past the interrupted run
    FailedResumeReleasesRun,   \* a turn that cannot be resumed stops holding Finalize back
    RestartInheritsStarter,    \* a restart of a parked run keeps who started that run
    QaPushGate,                \* auto-push reads the run's stored QA outcome
    QaLandGuard                \* automated merges read it for the commit that lands

Heads == 1..MaxHead
\* The resolve session's rebased head: a commit the original session never made.
R == MaxHead + 1
AllHeads == 1..R
RunIds == 1..MaxRuns
Actors == {"auto", "hook", "armed", "human", "resolve"}
RunStatus == {"none", "active", "ready", "pushed", "failed", "infra", "reaped", "disputed"}
NoRun == [h |-> 0, st |-> "none", gen |-> 0, by |-> "auto"]

VARIABLES
    head,        \* session branch tip
    turnErr,     \* sessions.last_turn_error is set
    runs,        \* finalize_runs rows, 1..nRuns in insert order
    nRuns,
    pr,          \* "none" | "open" | "merged"
    prHead,      \* hosted PR branch tip (0 = no branch)
    prAuto,      \* the push that set prHead was automation's (auto-push or the resolve push)
    branchGone,  \* head branch deleted by a merge
    checks,      \* push CI per head: "none" | "pending" | "pass" | "fail" | "infra"
    validated,   \* a Finalize run validated the head (review + checks on that sha)
    armed,       \* PR-level auto-merge: "no" | "human" | "auto"
    apc,         \* auto-push: "idle" | "pushed" (pushed, merge not yet attempted)
    hook,        \* a checks-passed event waits for maybeAutoMergeAfterChecks
    mpc,         \* per merge path: "idle" | "checked" | "gated" | "landed"
    mhead,       \* head the gate judged; 0 unless the path is "gated" (read only then)
    mergeCount,  \* git merges landed per head
    badMerge,    \* history: a merge landed a head without passing checks
    errMerge,    \* history: an automated merge landed while the turn had errored
    disputePush, \* history: automation pushed a head an upheld dispute stopped
    col,         \* card column: "inprogress" | "review" | "done"
    silent,      \* the latest run was reaped, not re-run, and the card says nothing
    restarts,
    intent,      \* native_pr_merge_intents: the landed head, 0 = no row
    zombies,     \* reaped runs whose orchestrator is still awaiting a step
    revived,     \* reaped runs their own orchestrator later parked at ready_to_push
    reapPush,    \* history: automation pushed a run the reaper had ended
    stale,       \* the PR no longer merges cleanly with its base
    rs,          \* resolve session: "none" | "working" | "ready" | "pushed"
    rErr,        \* the resolve session's last_turn_error is set
    rapc,        \* the resolve session's auto-push: "idle" | "pushed" (merge not yet attempted)
    dropped,     \* history: a resolve push of an Auto Merge PR left no merge to follow it
    hookSeen,    \* PR head when the checks-passed retry bound its land guard
    qaHeld,      \* runs that parked with a QA outcome that holds automation back
    resume,      \* the turn a restart interrupted: "none" | "waiting" | "turn" (running again)
    early,       \* history: automation started a run before that turn was settled
    qaBypass     \* history: automation pushed or merged what required QA held back

vars == <<head, turnErr, runs, nRuns, pr, prHead, prAuto, branchGone, checks, validated, armed,
          apc, hook, mpc, mhead, mergeCount, badMerge, errMerge, disputePush,
          col, silent, restarts, intent, zombies, revived, reapPush,
          stale, rs, rErr, rapc, dropped, hookSeen, resume, early, qaHeld, qaBypass>>
qaVars == <<qaHeld, qaBypass>>
resumeVars == <<resume, early>>
resolveVars == <<stale, rs, rErr, rapc, dropped, hookSeen>>
reapVars == <<zombies, revived, reapPush>>
mergeVars == <<mpc, mhead, mergeCount, badMerge, errMerge, intent>>

ChecksOK(h) == h \in AllHeads /\ (validated[h] \/ checks[h] = "pass")
Used == 1..nRuns
LiveRun == \E r \in Used : runs[r].st = "active"
LiveOrParked == \E r \in Used : runs[r].st \in {"active", "ready"}
Pushed == \E r \in Used : runs[r].st = "pushed"
Disputed(h) == \E r \in Used : runs[r].h = h /\ runs[r].st = "disputed"
\* Which merges the turn-error gate is about: everything but a person's click
\* and a PR a person armed.
Automated(a) == a \in {"auto", "hook", "resolve"} \/ (a = "armed" /\ armed = "auto")
\* A Finalize run published the head, and none that did has a QA outcome that
\* lets automation go on. A head no run published was never up for QA.
QaWithheld(h) ==
    LET published == {r \in Used : runs[r].h = h /\ runs[r].st = "pushed"}
    IN published # {} /\ published \subseteq qaHeld
\* The turn error of the session whose push produced the PR head.
HeadErr == IF prHead = R THEN rErr ELSE turnErr
\* prAuto for an automated push. Only Restart reads prAuto, so once no restart
\* is left it stays FALSE: states that differ only in it would check the same.
AutoPushed == restarts < MaxRestarts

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
    /\ resume = "none"                  \* the interrupted turn's own end starts the run
    /\ (TurnErrorGate => ~turnErr)
    /\ ~Pushed                          \* post-push session lock
    /\ ~LiveRun                         \* in_flight
    /\ ~\E r \in Used : runs[r].h = head /\ runs[r].st = "ready"   \* goes to auto-push instead
    /\ AutoStartReusesTerminal => ~\E r \in Used : runs[r].h = head  \* agent_block reuses
    /\ StartRun(head, "auto")
    /\ UNCHANGED <<head, turnErr, pr, prHead, prAuto, branchGone, checks, validated, armed,
                   apc, hook, mergeVars, disputePush, restarts>>

\* A person clicks Finalize (ui_button): a fresh attempt even for a finished head.
HumanRerun ==
    /\ ~Pushed
    /\ ~LiveRun
    /\ StartRun(head, "human")
    /\ UNCHANGED <<head, turnErr, pr, prHead, prAuto, branchGone, checks, validated, armed,
                   apc, hook, mergeVars, disputePush, restarts>>

SetSt(r, s) == runs' = [runs EXCEPT ![r].st = s]

RunReady(r) ==
    /\ runs[r].st = "active"
    /\ SetSt(r, "ready")
    /\ validated' = [validated EXCEPT ![runs[r].h] = TRUE]
    /\ UNCHANGED <<head, turnErr, nRuns, pr, prHead, prAuto, branchGone, checks, armed, apc, hook,
                   mergeVars, disputePush, col, silent, restarts>>

\* failed and disputed both reach onTerminalFailed, which comments on the card.
RunEnds(r, s) ==
    /\ runs[r].st = "active"
    /\ SetSt(r, s)
    /\ silent' = FALSE
    /\ UNCHANGED <<head, turnErr, nRuns, pr, prHead, prAuto, branchGone, checks, validated, armed,
                   apc, hook, mergeVars, disputePush, col, restarts>>

RunFails(r) == RunEnds(r, "failed")

\* review-dispute.ts, qa-dispute.ts: the reviewer, or required QA, upheld a
\* disputed finding; a person decides.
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
    /\ UNCHANGED <<head, turnErr, pr, prHead, prAuto, branchGone, checks, validated, armed,
                   apc, hook, mergeVars, disputePush, col, restarts>>

\* boot-retrigger.ts after the boot sweep or the stuck-run reaper marked run r
\* infra_error. tbl is the run table with r already reaped. The crash-loop
\* count includes r itself, as the query runs after the sweep.
Retrigger(r, tbl) ==
    LET interrupted == Cardinality({q \in Used : tbl[q].h = tbl[r].h /\ tbl[q].st = "reaped"})
        quiet == /\ runs' = tbl
                 /\ UNCHANGED <<nRuns, col>>
                 /\ silent' = ~BootNotifiesCard
    IN IF interrupted >= CrashCap \/ Pushed \/ nRuns = MaxRuns
       THEN quiet
       ELSE \/ quiet   \* the kickoff declined (no worktree, nothing to commit, ...)
            \/ /\ runs' = [tbl EXCEPT ![nRuns + 1] = [h |-> head, st |-> "active", gen |-> 0,
                                                     by |-> tbl[r].by]]
               /\ nRuns' = nRuns + 1
               /\ col' = "inprogress"
               /\ silent' = FALSE

\* restart-resumes.ts: the turn a restart interrupted holds the run it was fixing,
\* which is the latest one, as nothing but a person's click starts another.
ResumeTurn ==
    /\ resume = "waiting"
    /\ resume' = "turn"
    /\ UNCHANGED <<head, turnErr, runs, nRuns, pr, prHead, prAuto, branchGone, checks, validated, armed,
                   apc, hook, mergeVars, disputePush, col, silent, restarts, early>>

\* The turn ends clean, or the resume was dropped because another turn ran. The
\* tail's auto-start opens a run for the head the session is on now, past the
\* interrupted one, below the crash-loop cap; otherwise the card is told.
ResumedTurnEnds ==
    /\ resume # "none"
    /\ resume' = "none"
    /\ turnErr' = FALSE
    /\ \E h \in {head, IF head < MaxHead /\ ~Pushed THEN head + 1 ELSE head} :
         LET interrupted == Cardinality({q \in Used : runs[q].h = h /\ runs[q].st = "reaped"})
             known == \E q \in Used : runs[q].h = h
         IN /\ head' = h
            /\ IF known /\ ~HeldRunAdvances
               THEN UNCHANGED <<runs, nRuns, col, silent>>
               ELSE IF interrupted >= CrashCap \/ Pushed \/ nRuns = MaxRuns
               THEN silent' = FALSE /\ UNCHANGED <<runs, nRuns, col>>
               ELSE StartRun(h, runs[nRuns].by)
    /\ UNCHANGED <<pr, prHead, prAuto, branchGone, checks, validated, armed,
                   apc, hook, mergeVars, disputePush, restarts, early>>

\* It cannot start within the limit, fails, or was resumed too often: the session
\* is told, and the run starts again the way it does without an interrupted turn.
ResumeFails ==
    /\ resume # "none"
    /\ resume' = "none"
    /\ turnErr' \in {turnErr, TRUE}
    /\ IF FailedResumeReleasesRun THEN Retrigger(nRuns, runs)
                                  ELSE UNCHANGED <<runs, nRuns, col, silent>>
    /\ UNCHANGED <<head, pr, prHead, prAuto, branchGone, checks, validated, armed,
                   apc, hook, mergeVars, disputePush, restarts, early>>

\* A person stops the resumed turn, or the one that took its place while it
\* waited: what happens next is theirs to say.
ResumeStopped ==
    /\ resume # "none"
    /\ resume' = "none"
    /\ silent' = FALSE
    /\ UNCHANGED <<head, turnErr, runs, nRuns, pr, prHead, prAuto, branchGone, checks, validated, armed,
                   apc, hook, mergeVars, disputePush, col, restarts, early>>

\* What any other step does to the interrupted turn: a run a person starts
\* replaces the one it was working for, and its resume is dropped.
ResumeUntouched ==
    LET started == nRuns' > nRuns /\ resume # "none"
    IN /\ resume' = IF started THEN "none" ELSE resume
       /\ early' = (early \/ (started /\ runs'[nRuns'].by # "human"))

\* stuck-run-reaper.ts: a running run with no live progress becomes infra_error.
Reap(r) ==
    /\ runs[r].st = "active"
    /\ Retrigger(r, [runs EXCEPT ![r].st = "reaped"])
    /\ UNCHANGED <<head, turnErr, pr, prHead, prAuto, branchGone, checks, validated, armed,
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
    /\ UNCHANGED <<head, turnErr, nRuns, pr, prHead, prAuto, branchGone, checks, armed, apc, hook,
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
    /\ (QaPushGate => r \notin qaHeld)
    /\ qaBypass' = (qaBypass \/ r \in qaHeld)
    /\ UNCHANGED qaHeld
    /\ runs[r].st = "ready"
    /\ (TurnErrorGate => ~turnErr)
    /\ apc = "idle"
    /\ Push(r)
    /\ prAuto' = AutoPushed
    /\ apc' = IF Level = "merge" THEN "pushed" ELSE "idle"
    /\ disputePush' = (disputePush \/ (runs[r].by = "auto" /\ Disputed(runs[r].h)))
    /\ reapPush' = (reapPush \/ r \in revived)
    /\ UNCHANGED <<head, turnErr, nRuns, validated, armed, hook, mergeVars, restarts, zombies,
                   revived>>

\* A person clicks Push: overrides the turn-error, flake and QA gates. At
\* Merge Automatically the click stands in for auto-push (pushReadyRunAsPerson),
\* so the same merge step follows, with its own gates.
HumanPush ==
    LET r == nRuns IN
    /\ nRuns > 0
    /\ runs[r].st = "ready"
    /\ Push(r)
    /\ prAuto' = (Level = "merge" /\ AutoPushed)
    /\ apc' = IF Level = "merge" THEN "pushed" ELSE "idle"
    /\ UNCHANGED <<head, turnErr, nRuns, validated, armed, hook, mergeVars,
                   disputePush, restarts>>

\* autoPushReadyFinalizeRun when the push of the latest parked run is refused
\* because the base or HEAD moved (the base is not modeled, so any parked run
\* may be refused): a new run for the same head, past the parked one
\* (supersedeParked), credited to whoever started the parked run.
AutoRestartParked ==
    LET r == nRuns IN
    /\ nRuns > 0
    /\ runs[r].st = "ready"
    /\ (TurnErrorGate => ~turnErr)
    /\ apc = "idle"
    /\ ~Pushed
    /\ ~LiveRun
    /\ StartRun(runs[r].h, IF RestartInheritsStarter THEN runs[r].by ELSE "auto")
    /\ UNCHANGED <<head, turnErr, pr, prHead, prAuto, branchGone, checks, validated, armed,
                   apc, hook, mergeVars, disputePush, restarts>>

\* A person pushes the session branch, or Update branch moves the PR head.
ExternalPush ==
    /\ pr = "open"
    /\ ~branchGone
    /\ prHead < head
    /\ prHead' = head
    /\ prAuto' = FALSE
    /\ checks' = [checks EXCEPT ![head] = IF @ = "none" THEN "pending" ELSE @]
    /\ UNCHANGED <<head, turnErr, runs, nRuns, pr, branchGone, validated, armed, apc, hook,
                   mergeVars, disputePush, col, silent, restarts>>

\* Push CI finishes for a head, in any order; success fires the checks-passed hook.
CheckDone(h) ==
    /\ checks[h] = "pending"
    /\ \E res \in {"pass", "fail"} :
        /\ checks' = [checks EXCEPT ![h] = res]
        /\ hook' = (hook \/ (res = "pass" /\ pr = "open"))
    /\ UNCHANGED <<head, turnErr, runs, nRuns, pr, prHead, prAuto, branchGone, validated, armed, apc,
                   mergeVars, disputePush, col, silent, restarts>>

HumanArm ==
    /\ pr = "open"
    /\ armed = "no"
    /\ armed' = "human"
    /\ UNCHANGED <<head, turnErr, runs, nRuns, pr, prHead, prAuto, branchGone, checks, validated,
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
      [] a = "resolve" -> rapc = "pushed"

\* The hook reads the PR's merge intent from the levels its pushes were made
\* at, and judges the turn error of the session that pushed the live head.
SessionGate(a) ==
    CASE a = "auto"  -> AutoPushRechecksTurnError => ~turnErr
      [] a = "hook"  -> armed = "no" /\ Level = "merge" /\ (HookTurnErrorGate => ~HeadErr)
      [] a = "armed" -> TRUE
      [] a = "human" -> TRUE
      [] a = "resolve" -> AutoPushRechecksTurnError => ~rErr

Consume(a) ==
    /\ apc' = IF a = "auto" THEN "idle" ELSE apc
    /\ hook' = IF a = "hook" THEN FALSE ELSE hook
    /\ rapc' = IF a = "resolve" THEN "idle" ELSE rapc

\* Paths whose caller passes the turn-error land guard.
Guarded(a) == a \in {"auto", "hook", "resolve"}

\* The session whose turn error the land guard reads, right before update-ref.
\* The hook bound it once, to the session that pushed the head it saw first.
LandErr(a, seen) ==
    CASE a = "auto"    -> turnErr
      [] a = "resolve" -> rErr
      [] a = "hook"    -> IF HookGuardsHeadSession THEN HeadErr
                          ELSE IF seen = R THEN rErr ELSE turnErr
      [] OTHER         -> FALSE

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
    \* The head whose session the hook bound its land guard to.
    /\ hookSeen' = IF a = "hook" /\ ~HookGuardsHeadSession THEN prHead ELSE hookSeen
    /\ UNCHANGED <<head, turnErr, runs, nRuns, pr, prHead, prAuto, branchGone, checks, validated, armed,
                   mhead, mergeCount, badMerge, errMerge, disputePush, col, silent, restarts,
                   intent, stale, rs, rErr, dropped>>

\* NativePrService.merge: takes the per-PR lock, re-reads the row, and judges
\* branch protection on the live head. A leftover merge intent is reconciled
\* first (Reconcile), so the gate never runs while one is pending.
MergeGate(a) ==
    /\ IF Guarded(a) THEN mpc[a] = "checked"
                     ELSE mpc[a] = "idle" /\ pr = "open" /\ Triggered(a)
    /\ intent = 0
    /\ MergeMutex => \A b \in Actors \ {a} : mpc[b] \in {"idle", "checked"}
    /\ IF pr = "open" /\ stale
       THEN \* Not mergeable: a conflict with the base, refused without arming.
            /\ mpc' = [mpc EXCEPT ![a] = "idle"]
            /\ UNCHANGED <<armed, mhead>>
       ELSE IF pr = "open" /\ (ChecksOK(prHead) \/ ~ChecksGate)
       THEN /\ mpc' = [mpc EXCEPT ![a] = "gated"]
            /\ mhead' = [mhead EXCEPT ![a] = prHead]
            /\ UNCHANGED armed
       ELSE \* Blocked on running checks: the merge arms PR auto-merge.
            /\ mpc' = [mpc EXCEPT ![a] = "idle"]
            /\ armed' = IF pr = "open" /\ armed = "no" /\ checks[prHead] # "fail"
                           /\ (a = "human" \/ (a \in {"auto", "hook", "resolve"} /\ AutomationArmsPr))
                        THEN IF a = "human" THEN "human" ELSE "auto"
                        ELSE armed
            /\ UNCHANGED mhead
    /\ UNCHANGED <<head, turnErr, runs, nRuns, pr, prHead, prAuto, branchGone, checks, validated,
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
          \/ (LandRechecksTurnError /\ Guarded(a) /\ LandErr(a, hookSeen))
          \/ (QaLandGuard /\ a # "human" /\ QaWithheld(prHead))
       THEN /\ mpc' = [mpc EXCEPT ![a] = "idle"]     \* missing_ref / head_moved / refused
            /\ UNCHANGED <<mergeCount, badMerge, errMerge, intent, qaBypass>>
       ELSE /\ mpc' = [mpc EXCEPT ![a] = "landed"]
            /\ mergeCount' = [mergeCount EXCEPT ![prHead] = IF @ < 2 THEN @ + 1 ELSE 2]
            /\ badMerge' = (badMerge \/ ~ChecksOK(prHead))
            /\ errMerge' = (errMerge \/ (Automated(a) /\ HeadErr))
            /\ intent' = IF MergeIntent THEN prHead ELSE intent
            \* A PR a person armed counts too: arming is not a look at the result.
            /\ qaBypass' = (qaBypass \/ (a # "human" /\ QaWithheld(prHead)))
    /\ UNCHANGED <<qaHeld, head, turnErr, runs, nRuns, pr, prHead, prAuto, branchGone, checks, validated, armed,
                   apc, hook, disputePush, col, silent, restarts>>
    /\ mhead' = [mhead EXCEPT ![a] = 0]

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
    /\ UNCHANGED <<head, turnErr, runs, nRuns, prHead, prAuto, checks, validated, armed, apc, hook,
                   mhead, mergeCount, badMerge, errMerge, disputePush, restarts>>

----------------------------------------------------------------------------
\* The session

TurnClean ==
    /\ turnErr' = FALSE
    /\ UNCHANGED <<head, runs, nRuns, pr, prHead, prAuto, branchGone, checks, validated, armed, apc,
                   hook, mergeVars, disputePush, col, silent, restarts>>

\* An errored turn; its tail may still commit work in progress (Commit).
TurnError ==
    /\ turnErr' = TRUE
    /\ UNCHANGED <<head, runs, nRuns, pr, prHead, prAuto, branchGone, checks, validated, armed, apc,
                   hook, mergeVars, disputePush, col, silent, restarts>>

Commit ==
    /\ head < MaxHead
    /\ ~Pushed     \* the post-push lock puts the session in ask mode
    /\ head' = head + 1
    /\ UNCHANGED <<turnErr, runs, nRuns, pr, prHead, prAuto, branchGone, checks, validated, armed, apc,
                   hook, mergeVars, disputePush, col, silent, restarts>>

\* An automated merge of an Auto Merge PR whose head automation pushed is
\* queued or in flight (not landed: Reconcile finishes a landed one).
MergeOwed ==
    /\ pr = "open"
    /\ Level = "merge"
    /\ armed = "no"
    /\ prAuto
    /\ \/ apc = "pushed" \/ rapc = "pushed" \/ hook
       \/ \E a \in {"auto", "hook", "resolve"} : mpc[a] \in {"checked", "gated"}

\* A merge waits on the PR head's pending checks: the checks-passed hook or
\* PR-level auto-merge will try it once they pass. A validated head needs no
\* push CI to merge.
ChecksMergeOwed ==
    /\ pr = "open"
    /\ checks[prHead] = "pending"
    /\ ~validated[prHead]
    /\ (Level = "merge" \/ armed # "no")

\* Boot re-runs the PR head's interrupted CI below the crash-loop cap. The
\* cap counts restarts that interrupted the head, at most restarts'.
ChecksRerun(h) == BootRerunsChecks /\ pr = "open" /\ h = prHead /\ restarts' < CrashCap

\* Hub restart: in-flight awaits die, boot-recovery sweeps every active run to
\* infra_error and re-triggers one per session. ready_to_push survives.
\* Push CI runs are swept to infra_error too. With BootRerunsChecks,
\* rerunInterruptedCiOnBoot starts a fresh run for the PR head (the model keeps
\* it pending), so its CheckDone still fires the checks-passed hook; a head the
\* PR no longer points at stays failed. With BootRecoversMerge,
\* recoverDroppedMergesOnBoot retries the merge of an open Auto Merge PR whose
\* head automation pushed, through the checks-passed retry's path and gates
\* (the hook actor).
Restart ==
    /\ restarts < MaxRestarts
    /\ RestartMidMerge \/ \A a \in Actors : mpc[a] # "landed"
    /\ restarts' = restarts + 1
    /\ zombies' = {}
    /\ UNCHANGED <<revived, reapPush>>
    /\ apc' = "idle"
    /\ hook' = (BootRecoversMerge /\ pr = "open" /\ Level = "merge" /\ armed = "no" /\ prAuto)
    /\ checks' = [h \in AllHeads |-> IF checks[h] = "pending" /\ ~ChecksRerun(h)
                                     THEN "infra" ELSE checks[h]]
    \* A merge waiting on checks the restart failed and nothing re-runs is
    \* dropped too; one stopped by the crash-loop cap is logged instead.
    /\ dropped' = (dropped \/ (MergeOwed /\ ~hook')
                   \/ (ChecksMergeOwed /\ checks'[prHead] = "infra" /\ restarts' < CrashCap))
    /\ rapc' = "idle"
    /\ mpc' = [a \in Actors |-> "idle"]
    /\ prAuto' = (prAuto /\ AutoPushed')
    /\ mhead' = [a \in Actors |-> 0]
    /\ UNCHANGED <<head, turnErr, pr, prHead, branchGone, validated, armed,
                   mergeCount, badMerge, errMerge, disputePush, intent, stale, rs, rErr,
                   hookSeen>>
    /\ IF \E r \in Used : runs[r].st = "active"
       THEN LET swept == [q \in RunIds |-> IF runs[q].st = "active"
                                            THEN [runs[q] EXCEPT !.st = "reaped"]
                                            ELSE runs[q]]
            IN \/ \* No agent turn was running.
                  /\ \E r \in Used : runs[r].st = "active" /\ Retrigger(r, swept)
                  /\ UNCHANGED resumeVars
               \/ \* A fix turn was: it is resumed, and the run waits for it.
                  /\ FixTurns
                  /\ resume' = "waiting"
                  /\ IF TurnGoesFirst
                     THEN /\ runs' = swept
                          /\ silent' = TRUE
                          /\ UNCHANGED <<nRuns, col, early>>
                     ELSE /\ \E r \in Used : runs[r].st = "active" /\ Retrigger(r, swept)
                          /\ early' = (early \/ nRuns' > nRuns)
       ELSE /\ UNCHANGED <<runs, nRuns, col, silent, early>>
            \* restart_resumes survives, so a second restart resumes it again.
            /\ resume' = IF resume = "none" THEN "none" ELSE "waiting"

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
    /\ UNCHANGED <<head, turnErr, runs, nRuns, prHead, prAuto, checks, validated, armed, apc, hook,
                   mpc, mhead, mergeCount, badMerge, errMerge, disputePush, restarts>>

----------------------------------------------------------------------------
\* Auto-resolve (server/native-pr/auto-resolve.ts). The base moves onto the
\* files the PR touches, so the PR stops merging cleanly, and a
\* "[Resolve PR #N]" session at Build and Push rebases it. Its runs are
\* abstracted to one validated head R; its turns error and clear on their own.

BaseMoves ==
    /\ AutoResolve
    /\ pr = "open"
    /\ rs = "none"
    /\ ~stale
    /\ stale' = TRUE
    /\ UNCHANGED <<rs, rErr, rapc, dropped, hookSeen>>

ResolveStart ==
    /\ stale
    /\ rs = "none"
    /\ pr = "open"
    /\ rs' = "working"
    /\ UNCHANGED <<stale, rErr, rapc, dropped, hookSeen>>

ResolveTurn ==
    /\ rs # "none"
    /\ rErr' = ~rErr
    /\ UNCHANGED <<stale, rs, rapc, dropped, hookSeen>>

\* Its run rebases onto the moved base and passes review and checks.
ResolveReady ==
    /\ rs = "working"
    /\ (TurnErrorGate => ~rErr)
    /\ rs' = "ready"
    /\ UNCHANGED <<stale, rErr, rapc, dropped, hookSeen>>

\* autoPushReadyFinalizeRun for the resolve run. The landing lock the original
\* auto-push held across its push and merge has been released.
ResolvePush ==
    /\ rs = "ready"
    /\ pr = "open"
    /\ (TurnErrorGate => ~rErr)
    /\ apc = "idle"
    /\ mpc["auto"] = "idle"
    /\ rs' = "pushed"
    /\ stale' = FALSE
    /\ rapc' = IF Level = "merge" /\ ResolveKeepsIntent THEN "pushed" ELSE "idle"
    /\ dropped' = (dropped \/ (Level = "merge" /\ rapc' = "idle"))
    /\ UNCHANGED <<rErr, hookSeen>>

\* What ResolveReady and ResolvePush do to the shared PR state.
ResolveValidates ==
    /\ validated' = [validated EXCEPT ![R] = TRUE]
    /\ UNCHANGED <<head, turnErr, runs, nRuns, pr, prHead, prAuto, branchGone, checks, armed,
                   apc, hook, mergeVars, disputePush, col, silent, restarts>>

ResolvePushes ==
    /\ prHead' = R
    /\ prAuto' = AutoPushed
    /\ branchGone' = FALSE
    /\ checks' = [checks EXCEPT ![R] = IF @ = "none" THEN "pending" ELSE @]
    /\ UNCHANGED <<head, turnErr, runs, nRuns, pr, validated, armed, apc, hook, mergeVars,
                   disputePush, col, silent, restarts>>

NoSharedChange ==
    UNCHANGED <<head, turnErr, runs, nRuns, pr, prHead, prAuto, branchGone, checks, validated, armed,
                apc, hook, mergeVars, disputePush, col, silent, restarts>>

----------------------------------------------------------------------------

Init ==
    /\ head = 1
    /\ turnErr = FALSE
    /\ runs = [r \in RunIds |-> NoRun]
    /\ nRuns = 0
    /\ pr = "none"
    /\ prHead = 0
    /\ prAuto = FALSE
    /\ branchGone = FALSE
    /\ checks = [h \in AllHeads |-> "none"]
    /\ validated = [h \in AllHeads |-> FALSE]
    /\ armed = "no"
    /\ apc = "idle"
    /\ hook = FALSE
    /\ mpc = [a \in Actors |-> "idle"]
    /\ mhead = [a \in Actors |-> 0]
    /\ mergeCount = [h \in AllHeads |-> 0]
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
    /\ stale = FALSE
    /\ rs = "none"
    /\ rErr = FALSE
    /\ rapc = "idle"
    /\ dropped = FALSE
    /\ hookSeen = 0
    /\ resume = "none"
    /\ early = FALSE
    /\ qaHeld = {}
    /\ qaBypass = FALSE

\* qa-phase.ts stores the outcome before the run parks. Which one it is does
\* not matter here, only whether it holds automation back.
QaJudges ==
    LET parked == {r \in Used : runs[r].st # "ready" /\ runs'[r].st = "ready"}
    IN /\ qaHeld' \in IF QaRequired THEN {qaHeld, qaHeld \cup parked} ELSE {qaHeld}
       /\ UNCHANGED qaBypass

\* Actions that never touch the reaped-orchestrator bookkeeping.
Other ==
    \/ AutoStart \/ HumanRerun \/ AutoRestartParked
    \/ \E r \in Used : RunReady(r)
    \/ \E r \in Used : RunFails(r)
    \/ \E r \in Used : RunDisputed(r)
    \/ \E r \in Used : RunInfra(r)
    \/ HumanPush \/ ExternalPush \/ HumanArm
    \/ \E h \in AllHeads : CheckDone(h)
    \/ \E a \in Actors : MergeGate(a)
    \/ \E a \in Actors : Settle(a)
    \/ TurnClean \/ TurnError \/ Commit \/ Reconcile

Next ==
    \/ /\ \/ Other /\ UNCHANGED reapVars /\ UNCHANGED resolveVars /\ QaJudges
          \/ (\E r \in Used : Reap(r) \/ ReapedRunWakes(r)) /\ UNCHANGED resolveVars /\ QaJudges
          \/ AutoPush /\ UNCHANGED resolveVars
          \/ (\E a \in Actors : Land(a)) /\ UNCHANGED reapVars /\ UNCHANGED resolveVars
          \/ (\E a \in Actors : SessionCheck(a)) /\ UNCHANGED reapVars /\ UNCHANGED qaVars
          \/ (BaseMoves \/ ResolveStart \/ ResolveTurn) /\ NoSharedChange /\ UNCHANGED reapVars /\ UNCHANGED qaVars
          \/ ResolveReady /\ ResolveValidates /\ UNCHANGED reapVars /\ UNCHANGED qaVars
          \/ ResolvePush /\ ResolvePushes /\ UNCHANGED reapVars /\ UNCHANGED qaVars
       /\ ResumeUntouched
    \/ Restart /\ UNCHANGED qaVars
    \/ (ResumeTurn \/ ResumedTurnEnds \/ ResumeFails \/ ResumeStopped)
       /\ UNCHANGED reapVars /\ UNCHANGED resolveVars /\ UNCHANGED qaVars

Spec == Init /\ [][Next]_vars

----------------------------------------------------------------------------
\* Invariants. The conformance test checks the real code against these names.

\* TypeOK: every variable holds a value of its declared type.
TypeOK ==
    /\ head \in Heads
    /\ turnErr \in BOOLEAN
    /\ nRuns \in 0..MaxRuns
    /\ \A r \in RunIds : runs[r].st \in RunStatus /\ runs[r].h \in 0..MaxHead
    /\ pr \in {"none", "open", "merged"}
    /\ prHead \in 0..R
    /\ prAuto \in BOOLEAN
    /\ \A h \in AllHeads : checks[h] \in {"none", "pending", "pass", "fail", "infra"}
    /\ armed \in {"no", "human", "auto"}
    /\ apc \in {"idle", "pushed"}
    /\ \A a \in Actors : mpc[a] \in {"idle", "checked", "gated", "landed"}
    /\ col \in {"inprogress", "review", "done"}
    /\ intent \in 0..R
    /\ rs \in {"none", "working", "ready", "pushed"}
    /\ rapc \in {"idle", "pushed"}
    /\ zombies \subseteq RunIds /\ revived \subseteq RunIds /\ reapPush \in BOOLEAN
    /\ resume \in {"none", "waiting", "turn"} /\ early \in BOOLEAN
    /\ qaHeld \subseteq RunIds /\ qaBypass \in BOOLEAN

\* NoMergeWithFailedOrPendingChecks: an automated merge never lands while
\* checks on the head it merges are failed or still pending.
\*
\* Judged on the head the merge actually lands, at the moment it lands.
NoMergeWithFailedOrPendingChecks == ~badMerge

\* NoMergeAfterErroredTurn: no automated merge lands while the session's last
\* turn is errored.
NoMergeAfterErroredTurn == ~errMerge

\* AtMostOneMergePerHead: a head is merged at most once.
AtMostOneMergePerHead == \A h \in AllHeads : mergeCount[h] <= 1

\* ReapedRunNeverStrandsCard: a card In Progress with nothing live or parked
\* always says why its last run ended, unless the interrupted turn is still to
\* come or running.
ReapedRunNeverStrandsCard ==
    ~(col = "inprogress" /\ nRuns > 0 /\ ~LiveOrParked /\ silent /\ resume = "none")

\* InterruptedTurnGoesFirst: after a Hub restart cut off a fix turn, automation
\* starts no Finalize run before that turn has ended or was given up.
InterruptedTurnGoesFirst == ~early

\* NoAutoPushPastDispute: automation never pushes a head whose review or
\* required QA ended in an upheld dispute; only a person's re-run of that head may.
NoAutoPushPastDispute == ~disputePush

\* NoAutoPushOfReapedRun: automation never pushes a run the stuck-run reaper
\* ended.
\*
\* The reap already re-triggered the head; the reaped run's own orchestrator
\* waking up later must not park it again for auto-push.
NoAutoPushOfReapedRun == ~reapPush

\* RequiredQaNeverBypassed: automation never pushes a run whose required QA
\* held it back, and never merges a commit only such runs published.
RequiredQaNeverBypassed == ~qaBypass

\* MergeIntentPreserved: an automated merge an Auto Merge PR is owed is
\* never dropped.
\*
\* A resolve push always leaves one to follow, and so does a Hub restart while
\* one is queued or in flight or waiting on the PR head's checks. It still goes
\* through the same gates as any other.
MergeIntentPreserved == ~dropped

=============================================================================
