# Model layout

```
formal/
  README.md                         how to run, CI, what each model proves
  <model>/
    <Spec>.tla                      the spec
    <Spec>.cfg                      must pass
    <Spec>.<variant>.cfg            must pass (other bounds or modes)
    <Spec>.<mutation>.expect-fail.cfg   must produce a counterexample
    covers.json                     covered files + lastVerifiedCommit
    README.md                       rule, invariants, bounds, leaves-out, findings
```

A config pairs with the spec named by its first dot-separated segment.

## Mutation (expect-fail) configs

Toggle a constant in the one spec instead of copying it:

```tla
CONSTANT GuardOn          \* TRUE in the real model, FALSE in the mutation

Claim(c) ==
  /\ (GuardOn => liveWorkers[c] = {})
  /\ ...
```

```
\* expect-violation: OneLiveWorkerPerCard
\* Mutation: dropping the live-worker check must let two workers claim a card.
CONSTANT GuardOn = FALSE
INIT Init
NEXT Next
INVARIANT OneLiveWorkerPerCard
```

The runner treats an expect-fail config as passing only when TLC reports a
real counterexample for the named invariant (`deadlock` for a deadlock). A
parse error, a TLC crash, or a false `ASSUME` never satisfies it. Each
invariant needs at least one; the runner fails a model with none at all.

## Modelling rules

- One atomic step in the code is one action. Every `await` (or lock release,
  or separate transaction) between a read and a write splits it into two
  actions, with everything else allowed to run in between.
- Model the actors that really act concurrently: other processes, cron ticks,
  people clicking, retries, restarts. Say in the README which ones you left
  out and why.
- Keep bounds small enough that the must-pass config finishes in well under a
  minute on 2 CPUs. Report bounds and runtime in the README.
- Name invariants after the rule (`InFlightWithinCap`), and reuse those names
  in the conformance test.
- Add `TypeOK` so a bad state is caught as a type error, not a confusing trace.

## covers.json and lastVerifiedCommit

```json
{
  "files": ["src/queue/claim.ts", "src/queue/"],
  "lastVerifiedCommit": "<sha on the default branch>"
}
```

Entries are exact paths, directories ending in `/`, or globs (`**` crosses
directories). The CI job reruns the model when any of them changes, and warns
(without failing) when a covered file changed since `lastVerifiedCommit`.

Agent Hub's Finalize squash-merges, so a commit on the session branch never
reaches the default branch. Bump it like this:

1. Review the model against the covered code and run it.
2. If your change does not edit covered files, set `lastVerifiedCommit` to
   `git log -1 --format=%H origin/<default> -- <covered files>`.
3. If it does, set it to your branch `HEAD` in the same change. That sha
   disappears in the squash; the CI job then compares from the commit that
   last changed `covers.json` (the squash commit) and prints one line saying
   so. Replace it with the squash sha the next time you touch the model.
