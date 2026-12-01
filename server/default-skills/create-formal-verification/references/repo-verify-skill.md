# The repo verify skill

Leave the next agent a skill (or a README section) that lets it, reading cold
and mid-change: tell whether a change touches verified code, run the check,
read a failure, tell drift from a bug, and update the verification. Fill in
every `<...>` with this repo's real values before committing.

```markdown
---
name: verify-formal
description: >-
  Run and maintain this repo's formal models under formal/ and their
  conformance tests. TRIGGER when you edit formal/**, a file listed in any
  formal/*/covers.json, scripts/formal/**, or <conformance test glob>; when the
  formal-verify CI job fails or warns about drift; or when asked to run the
  formal models. DO NOT TRIGGER on ordinary test failures unrelated to them.
category: tooling
version: 1.0.0
---

# verify-formal

<One line per model: name, the rule in one sentence, the conformance test.>

Is my file covered? `grep -l '<path>' formal/*/covers.json`

## Run

    node scripts/formal/verify-formal.mjs                 # every model
    node scripts/formal/verify-formal.mjs --model <model>
    node scripts/formal/verify-formal.mjs --changed       # what CI runs
    <command that runs the conformance tests>

Needs Java 11+. Exit 0 ok, 1 violation or TLC error, 2 setup.

## Read a counterexample

Bottom up: the last state breaks the invariant, the step before it is usually
the bug. Write it up as steps in the code's words before changing anything.

## Drift or bug

TLC fails + conformance passes: undecided, since the sampled test may have
missed the interleaving. Replay the counterexample against the real code as a
deterministic test: a step the code can't take means the model is wrong; if
every step happens, it is a bug, keep the replay as a test and file a card.
Conformance fails: the code. Expect-fail config passes: the model lost coverage.

## Rules

Never loosen an invariant to pass. The model stays at least as strict as the
code. If code and rule disagree on purpose, ask the human. New covered logic
in a new file: add the file to covers.json.

## Bump lastVerifiedCommit

<Copy the squash-safe procedure from formal/README.md.>
```

Also add `formal/README.md` with the layout, the run commands, the CI job
description, and a table of models. Each model's own README holds the rule,
invariants, bounds and runtime per config, what it leaves out, findings (as
step-by-step traces), and its conformance tests.
