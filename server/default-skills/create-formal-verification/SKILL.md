---
name: create-formal-verification
description: >-
  Add formal verification to a project repo: find the promise where a bug is
  costly and tests rarely reach the bad case (interleavings, retries, restarts,
  concurrent requests), confirm the rule with the human, pick the tool by the
  question (TLA+ with TLC for event ordering; a code-level checker such as Kani
  where one exists; property-based tests in the repo's language otherwise),
  write the model, a conformance test on the real code, an expect-fail mutation
  check per invariant and a covers.json manifest, wire a formal-verify job into
  .agent-hub/ci.yaml, and leave a repo-local verify skill. Ships portable
  scripts (pinned TLC fetch, runner, trace printer). TRIGGER when asked to
  "add formal verification", "model-check this race", "prove this invariant",
  "write a TLA+ model", or when concurrency, retries, or a state machine need
  more than example tests. DO NOT TRIGGER for a routine rerun of models a repo
  already has (use that repo's own verify skill, or maintain-formal-verification
  when the code drifted), or for ordinary unit-test work.
category: workflow
version: 1.0.0
keep-coding-instructions: true
---

# Create formal verification

A test checks the cases someone thought of. A model checker checks every order
of steps in a model; a property-based test checks many generated inputs on the
real code. Your job: find the one rule in this repo where that matters most,
check it, show the check can fail, wire it into CI, and leave instructions the
next agent can follow cold.

Work in the session worktree and commit like any change. Edit only
verification files (models, tests, manifests, ci.yaml, the repo verify skill).
Do not change product code unless the user asks; a bug you find is a finding.

## Step 1: pick the rule

Read the code before asking anything. A good target is a promise where:

- a break is costly (money, data loss, a double merge, two workers on one job,
  a stuck queue), and
- tests rarely reach the bad case, because it needs a specific interleaving,
  a retry, a restart mid-operation, or two requests at once.

Look at locks, compare-and-set updates, job claims, schedulers, retry loops,
state machines with status columns, and anything that reads, awaits, then
writes. Pick the strongest target, not the easiest to model.

Write the rule as **one sentence** in the code's own nouns ("a card never has
two live workers"), name the harm in one more, and list what the model will
leave out (other processes, timeouts, the network, the UI). Then ask the human
to confirm with an `agenthub:ask` picker. Confirming the rule and the
leaves-out list is the human's job, not yours; do not start modelling until
they answer. If code and the stated rule disagree on purpose (a comment, a
test, or a commit says the code does it deliberately), ask which one is right.

## Step 2: pick the tool by the question

| The question                                                                                     | Tool                                                                                                                                                  |
| ------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| Can events happen in a bad order? Retries, restarts, concurrent requests, ticks racing people    | TLA+ model checked with TLC, plus a conformance test on the real code                                                                                 |
| Does this function behave for every input (overflow, memory safety, a data-structure invariant)? | A checker that runs on the real code, where the language has one: Kani for Rust, CBMC for C, Dafny or SPARK where the code is already written in them |
| Anything else, or no code-level checker exists                                                   | Property-based tests in the repo's language                                                                                                           |

Property-based libraries: fast-check (TypeScript/JavaScript), Hypothesis
(Python), proptest (Rust), jqwik (Java/Kotlin), rapid or gopter (Go). Say
plainly in the hand-off that these **sample** inputs rather than exhaust them:
a pass means no counterexample in N runs at seed S. Details, examples, and how
to drive interleavings from a test are in
[references/choosing-the-tool.md](references/choosing-the-tool.md) and
[references/conformance-tests.md](references/conformance-tests.md).

Tell the user which tool you chose and why.

## Step 3: write the check

For a TLA+ model, follow [references/model-layout.md](references/model-layout.md):

1. `formal/<model>/<Spec>.tla` with one invariant per rule, named the same as
   the conformance test checks (for example `OneLiveWorkerPerCard`). Each
   action points at the code it models (a comment with `file:function`). One
   atomic step in the code (a transaction, a held lock) is one action; every
   `await` between a read and a write is a place another action can run.
2. `<Spec>.cfg` that must pass, with small bounds that finish in seconds.
3. At least one `<Spec>.<mutation>.expect-fail.cfg` **per invariant**, with
   `\* expect-violation: <Invariant>`, that switches off the guard the
   invariant depends on (a constant toggled in the one spec, not a copy). A
   check you have never seen fail proves nothing. The runner fails a model
   that has no expect-fail config, and one that has only expect-fail configs.
4. `formal/<model>/covers.json`: `{ "files": [...], "lastVerifiedCommit": "<sha>" }`
   listing every file whose logic the model describes.
5. `formal/<model>/README.md`: the rule, the invariants, bounds and runtime,
   what it leaves out, findings, and which conformance test backs it.
6. A conformance test that drives the **real code** with generated operation
   sequences (and, for concurrency, generated interleavings) and checks the
   same invariant names after every step, with a fixed seed.

For the property-based route, steps 1 to 3 collapse into the property test
plus a mutation check: break the guarded code on a scratch edit, confirm the
property fails with a shrunk counterexample, and record that in the README.
Record the covered files and the last verified commit in the repo verify
skill (step 6), since there is no model directory.

## Step 4: run it

Vendor the scripts into the repo so CI never depends on Agent Hub:

```bash
bash "<this skill's scripts dir>/vendor.sh" . scripts/formal
node scripts/formal/verify-formal.mjs --model <model>
```

`vendor.sh` copies `formal-lib.mjs`, `verify-formal.mjs`, `fetch-tla2tools.mjs`,
`print-trace.mjs` and `install-jre.sh`, and gitignores `.cache/formal/`. The
runner downloads the pinned TLC jar (sha256-checked) on first use. It needs
Java 11+; `install-jre.sh` downloads a pinned JRE on Linux x64 when none is
installed. Exit codes: 0 all as expected, 1 a violation, an expect-fail config
that passed, or a TLC error, 2 setup (no Java, checksum). Output format:
[references/trace-format.md](references/trace-format.md).

Then prove the check against the code: make a scratch edit that breaks the
rule in the real code (drop the guard, reorder the write), confirm the
conformance test fails, and revert it.

## Step 5: wire CI

Add a `formal-verify` job to the repo's `.agent-hub/ci.yaml` that reruns only
when the model, a covered file, or the vendored scripts change. Copy the job
from [references/ci-job.md](references/ci-job.md); it falls back to the pinned
JRE when the runner image has no Java.

## Step 6: leave a repo verify skill

Write `formal/README.md` and a repo-local skill (`.agent-hub/skills/verify-formal/SKILL.md`
or the repo's skill location) from
[references/repo-verify-skill.md](references/repo-verify-skill.md). Fill in
this repo's real commands, models, and covered files; leave no placeholders.
Offer to register it as a project skill.

## Rules

- **Never loosen an invariant to make it pass.** If the code breaks the rule,
  report it: the trace in the code's words, the harm, and the commit that
  introduced it. Mark the conformance case as an expected failure linked to a
  bug card; do not drop the behavior from the model.
- **The model is at least as strict as the code.** When the code drops a
  guard, the model drops it too. Anything the model allows that the code
  cannot do gets a sentence in the README saying why.
- **Code and rule disagree on purpose: ask.** Do not encode either side until
  the human picks.
- **Drift or bug: replay before you decide.** A passing conformance test does
  not clear a TLC counterexample, because sampled tests can miss exactly the
  interleaving TLC found. Replay the trace against the real code, step by step,
  as a deterministic test that forces that order. If a step cannot happen in
  the code, the model is wrong: fix it and say what was wrong. If every step
  happens, it is a bug: keep the replay as a conformance case and file a card
  with the trace. A failing conformance test is a code bug whatever TLC says.
- **An expect-fail config that passes** means a mutation no longer does
  anything; the model lost coverage. Fix the model.

## Hand off

Tell the user: the rule and harm in one sentence each, the tool and why, the
bounds, what the check found (in plain words, as steps), how to run it, and
what it leaves out. Point them at `maintain-formal-verification` for bringing
the check back in line after changes that skipped it.

_Provenance: shaped in part by the `create-formal-verification-skill` in
Cursor's MIT-licensed `pstack` plugin (Copyright (c) 2026 Lauren Tan), and by
Agent Hub's own TLA+ models. No text is copied verbatim._
