---
name: maintain-formal-verification
description: >-
  Bring a repo's formal verification back in line with its code after changes
  that skipped it: find the commits that touched covered files since each
  model's lastVerifiedCommit, update the TLA+ model or property tests to
  describe the code as it is now, rerun with the mutation checks, and say for
  every failure whether it is drift in the model or a bug in the code. Never
  loosens an invariant to pass. TRIGGER when the formal-verify CI job warns
  "covered files changed since", when asked "is the model still true to the
  code", "re-verify the formal models", or "update the TLA+ model after this
  refactor", or after merges that touched covered files. DO NOT TRIGGER to add
  verification to a repo that has none (use create-formal-verification), or
  for a routine rerun during a change (use the repo's own verify skill).
category: workflow
version: 1.0.0
keep-coding-instructions: true
---

# Maintain formal verification

A model that passes while describing code that no longer exists is worse than
no model: it looks like proof. This skill catches up a repo's checks after
merges, refactors, and edits made without its verify skill.

Edit only verification files: models, configs, conformance or property tests,
`covers.json`, READMEs, and the repo verify skill. Do not change product code
unless the user asks. Put the verification update in its own commit, separate
from any product fix.

## Find the checks

Read `formal/README.md`, each `formal/<model>/README.md` and `covers.json`,
and the repo's verify skill if there is one (often
`.agent-hub/skills/verify-formal/SKILL.md`). For each check note: the rule,
the covered files, the bounds, the run command, the conformance tests, and
`lastVerifiedCommit`. If `covers.json` has none, use the last commit that
changed the model directory and say so. If the repo has no formal checks at
all, stop and point the user at `create-formal-verification`.

The runner is `scripts/formal/verify-formal.mjs` (or wherever the repo
vendored it). If the repo has no runner, vendor it with the
`create-formal-verification` skill's `vendor.sh`.

## Give each check one outcome

- **in sync**: nothing since `lastVerifiedCommit` changes what the check
  describes, and it passes.
- **updated**: the code changed shape, the model now describes it, and it
  passes (including its mutation checks).
- **bug**: the model describes the current code and the code breaks the rule.
  A finding about the code, not drift.
- **blocked**: it could not be brought in line or could not run. Say exactly why.

A check can be both updated and bug.

## Steps

1. **Run it as it is**, before changing anything:
   `node scripts/formal/verify-formal.mjs --model <model>` and the
   conformance tests. Record the result. A pass here only says the old
   description still holds.
2. **Read every change to covered code**:
   `git log --oneline <lastVerifiedCommit>..HEAD -- <covered files>` and the
   diffs. Also look for logic that moved (a renamed or split function is still
   covered code; add its new file to `covers.json`) and for new code that
   writes the state an invariant guards. Sort each change into: no effect on
   what the model describes; the model no longer describes the code (an atomic
   step split by a new `await`, a guard added, moved, or removed, a new path to
   the guarded state); the promise changed on purpose (cite the evidence: doc
   comment, test, commit message); or the promise may be broken (no evidence).
3. **Update from the code, not from the result.** Write the model change from
   the diff before you rerun. One atomic step in the code stays one action.
   Change an invariant only for a promise that changed on purpose, and record
   the old wording, the new wording, and the evidence. If the code and the
   rule disagree and the evidence is unclear, ask the human which is right.
   Keep the bounds unless the change makes them wrong; report any reduction.
4. **Rerun and judge:**

   | TLC                | Conformance | Meaning                                                       |
   | ------------------ | ----------- | ------------------------------------------------------------- |
   | fails              | passes      | Undecided until the replay below: sampling may have missed it |
   | passes             | fails       | The code broke the rule                                       |
   | fails              | fails       | A real bug: file a card with both traces                      |
   | expect-fail passes | any         | A mutation stopped mattering; the model lost coverage         |

   For any TLC failure, including one the conformance tests pass, replay the
   counterexample against the real code step by step, as a deterministic test
   that forces that order. A step the code can't take means the model is wrong: fix it and say
   what was wrong. If every step can happen, it is a bug: name the commit that
   introduced it, tell the trace as steps in the code's words, state the
   harm, and keep the replay as a conformance case. Never loosen the invariant to get a pass. For a pass, confirm the
   expect-fail configs still fail and, for a changed guard, add a mutation
   config for it.

5. **Bump `lastVerifiedCommit`** only for in-sync and updated checks, never
   for blocked ones. Finalize squash-merges, so: if the change doesn't edit
   covered files, use `git log -1 --format=%H origin/<default> -- <covered files>`;
   if it does, use your branch `HEAD` and replace it with the squash sha the
   next time the model is touched. The full procedure is in the
   `create-formal-verification` skill's `references/model-layout.md`.
6. **Update the repo verify skill and READMEs**: covered files, commands,
   bounds, leaves-out list, findings. Then follow the verify skill once as
   the next agent would, to confirm its steps still run.

## Report

Per check: the outcome; the commits you read; what changed in the model and
why (code changed shape, or promise changed on purpose with evidence); the
rerun result and the mutation that shows it can still fail; each bug as steps,
harm, and introducing commit; and what is still not covered. Say outright
which failures were drift and which were bugs. A check that passed before
your update and fails after it was passing on a stale description; say so.

_Provenance: shaped in part by the `maintain-formal-verification-skill` in
Cursor's MIT-licensed `pstack` plugin (Copyright (c) 2026 Lauren Tan), and by
Agent Hub's own TLA+ models. No text is copied verbatim._
