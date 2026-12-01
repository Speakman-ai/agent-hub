---
name: verify-formal
description: >-
  Run, read, and maintain the TLA+ formal models under formal/ and their
  fast-check conformance tests. Covers the commands, the formal-verify CI job,
  reading a TLC counterexample, telling model drift from a real bug, the
  modelling rules, and bumping covers.json lastVerifiedCommit. TRIGGER when you
  edit formal/**, a file listed in any formal/*/covers.json, server/formal/**,
  scripts/formal/**, or *-conformance.test.ts; when the formal-verify Finalize
  job fails or prints a drift warning; or when asked to "run the formal
  models", "verify:formal", "TLC", "model check", or "add a formal model". DO
  NOT TRIGGER on ordinary Vitest failures unrelated to formal models.
category: tooling
version: 2.0.0
---

# verify-formal

TLA+ models of Agent Hub invariants live in `formal/<model>/`, checked by TLC. Each model has
fast-check conformance tests that drive the real code against the same invariant names.

This skill holds only the guidance that doesn't change per model. For the specifics, read the
repo, which is always current:

- `formal/README.md`: layout, config naming, the CI job, the toolchain.
- `formal/<model>/README.md`: what the model proves, its bounds and runtime, what it leaves
  out, and which conformance tests back it.
- `formal/<model>/covers.json`: the code files the model covers and `lastVerifiedCommit`.

List the models with `ls formal` or `npm run verify:formal -- --list`. To check whether a file
you are editing is covered: `grep -l '<path>' formal/*/covers.json`.

## Run it

```bash
npm run verify:formal                         # every model, all configs
npm run verify:formal -- --model <model>      # one model
npm run verify:formal -- --list               # what would run
npm run verify:formal:ci                      # what CI runs: only models the diff touches
cd server && npx vitest run conformance       # every *-conformance.test.ts
```

Needs Java 11+ (`java` on `PATH` or `JAVA_HOME`). Exit 0 = every config behaved as expected;
1 = a violation, a TLC error, or an expect-fail config that passed; 2 = setup (no Java, jar
checksum).

CI: the Finalize `formal-verify` job runs `verify:formal:ci`. It re-checks a model only when the
diff touches `formal/<model>/`, a file in its `covers.json`, or the shared tooling; otherwise it
skips with exit 0. `FORMAL_VERIFY_ALL=1` forces every model. The conformance tests run in the
normal server test job, on every change.

If you move covered logic into a new file, add that file to the model's `covers.json`.
Otherwise the model silently stops running when that code changes.

## Read a counterexample

On a violation `verify:formal` prints the invariant that broke, then one block per step: the
action TLC took and only the variables that changed. Read it bottom up: the last state breaks
the invariant, the step before it is usually the bug, and the earlier steps are the setup a
person or a concurrent tick has to do. Write the trace up in words (step, action, state) the
way the model READMEs do under "Findings" before you change anything.

## Model drift or real bug?

| TLC                | fast-check | Likely cause                                                                 |
| ------------------ | ---------- | ---------------------------------------------------------------------------- |
| fails              | passes     | The model: it allows a step the code doesn't, or misses a guard the code has |
| passes             | fails      | The code: a change broke an invariant the model still proves                 |
| fails              | fails      | A real bug. File a card with both traces                                     |
| expect-fail passes | any        | A mutation constant no longer does anything; the model lost coverage         |

A `warning: <model>: covered files changed since <sha>` line from the CI job does not fail it.
It means covered code changed since the model was last checked against it: review the model
against the diff and, once it matches, bump `lastVerifiedCommit`.

## Bump lastVerifiedCommit

Finalize squash-merges, so branch commits never reach `main`.

- Change doesn't edit covered files: set it to `git log -1 --format=%H origin/main -- <covered files>`.
- Change edits covered files: bump it in the same change to your branch `HEAD`. After the squash
  the CI job falls back to the commit that last changed `covers.json` and says so in one line.
  Replace it with that squash sha next time you touch the model.

## Rules

- Never loosen an invariant to make it pass. A failing invariant is a finding until a human
  says the rule is wrong.
- Every invariant needs an expect-fail mutation config (`<Spec>.<name>.expect-fail.cfg` with
  `\* expect-violation: <Invariant>`) that still fails. Toggle a constant in the one spec; don't
  copy it.
- Keep the model at least as strict as the code: when the code drops a guard, the model drops
  it too. When the model allows something the code can't, say why in the model README.
- When the code and a card's wording disagree on a rule, ask the human which one is right before
  encoding either.
- A new behavior that breaks an invariant in current code: fix the code or file the bug and
  mark the conformance case `it.fails` with the card. Don't drop the behavior from the model.

## Add a model

1. `formal/<model>/<Spec>.tla` plus `<Spec>.cfg` (must pass) and one
   `<Spec>.<mutation>.expect-fail.cfg` per invariant.
2. `formal/<model>/covers.json`: `{ "files": [...], "lastVerifiedCommit": "<sha on main>" }`.
3. `formal/<model>/README.md`: invariants, bounds and runtime per config, what it leaves out,
   and the conformance tests that back it.
4. A `server/<area>-conformance.test.ts` fast-check test that runs the real code and checks the
   same invariant names after every step, with a fixed seed.
5. Run `npm run verify:formal -- --model <model>`. CI picks the directory up automatically; keep
   the whole suite near a minute on 2 workers (`FORMAL_TLC_WORKERS=2`).

None of this needs a change to this skill.

## Source

The live skill is a project skill stored by the Hub, not read from the repo. The repo copy is
`.agent-hub/skills/verify-formal/SKILL.md`. After editing it, PUT it to the project skill:
`ah-api.sh PUT /api/projects/agent-hub/skills/verify-formal -d "$(jq -nc --rawfile c .agent-hub/skills/verify-formal/SKILL.md '{content:$c}')"`.
