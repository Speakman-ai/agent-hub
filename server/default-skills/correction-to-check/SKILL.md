---
name: correction-to-check
description: >-
  Turn a user's correction of an agent mistake into a check that fails, not a
  new line in a rules file. Walks a fixed ladder: change the code so the
  mistake cannot be written, else catch it with a lint rule, type, or script
  check, else verify it by running the app, and only then write a prose rule.
  For a static check it writes the rule, an error message that names the fix,
  a test for the rule, backtests it, and removes existing copies in the same
  change. Detects the project's linter (eslint, ruff, golangci-lint, rubocop,
  clippy, ...) or falls back to a script step in `.agent-hub/ci.yaml`.
  TRIGGER when the user corrects a mistake an agent has made before ("you keep
  doing X", "stop doing X", "again?", "I told you not to"), when a review
  finding names a pattern that will recur, or when launched with a correction
  as input. DO NOT TRIGGER on a one-off bug with no repeatable pattern, on
  style preferences the formatter already owns, or on questions about how an
  existing lint rule works.
category: workflow
version: 1.0.0
keep-coding-instructions: true
---

# Correction to Check

A correction written as prose gets read, agreed with, and repeated. A check
that fails cannot be skipped. Your job is to move the correction as far down
this ladder as it will go and ship it, with tests, in one change.

## Input contract

You get a correction either from the conversation or from a launcher (a
"Turn into a check" action on a message or review finding). A launcher passes
a fenced `json` block with these fields; read them as-is:

```json
{
  "correction": "Stop calling setTimeout(fn, 0) in components to wait for state.",
  "file": "client/src/components/Composer.tsx",
  "line": 118,
  "category": "correctness"
}
```

| Field        | Required | Meaning                                                                                 |
| ------------ | -------- | --------------------------------------------------------------------------------------- |
| `correction` | yes      | The user's words, or the finding summary. Quote it back verbatim in your report.        |
| `file`       | no       | Repo-relative path where the mistake was seen. Start reading there.                     |
| `line`       | no       | 1-indexed line in `file`.                                                               |
| `category`   | no       | Review finding category slug (`correctness`, `security`, `test-coverage`, ...). A hint. |

A launched session is recorded as a correction check. Once the check has a
name (lint rule id, script step, or test), record it with
`ah-api.sh PATCH "/api/sessions/$AGENT_HUB_SESSION_ID/correction-check" -d '{"ruleName":"<name>"}'`.
The record is marked shipped when your change merges.

When you were loaded from chat with no block, fill the same fields from the
conversation yourself and write them down before starting.

## Step 1: Name the pattern

Write three lines before touching code:

- **Bad shape:** the code (or command) that was written. Concrete, greppable.
- **Good shape:** what should have been written instead.
- **Why:** the failure the bad shape causes.

If you cannot write a bad shape that a machine could recognise, the
correction is about judgement, not a pattern. Say so, and go to rung 3 or 4.

## Step 2: Walk the ladder, in order

Answer each rung in your report, even the ones you skip. Stop at the first
"yes" and build that.

1. **Can the code change so the mistake cannot be written?** Delete or make
   private the API that invites it, give the right thing a single entry point,
   make the safe value the default, narrow a type (branded ids, a union
   instead of `string`, a required parameter instead of an optional one). This
   is the best outcome: there is nothing left to check. Add a test that pins
   the new invariant.
2. **Can a lint rule, type, or script check catch it?** A custom lint rule in
   the project's linter, a compiler setting, a config-only rule (banned API,
   forbidden import), or a script that greps added lines. See Step 3 and 4.
3. **Can the agent verify it by running the app?** A Vitest/pytest/go test
   that exercises the behavior, an e2e step, or a smoke script the CI runs.
   Use this when the mistake is about behavior a static check cannot see.
4. **Only then: a prose rule.** Write it as a project rule file,
   `.agent-hub/rules/<name>.md`, not as a new line appended to `CLAUDE.md`,
   `AGENTS.md` or another always-loaded file. Scope it with `globs` to the
   code it is about, so it loads only when that code is in play. Set
   `alwaysApply: true` only when the rule truly applies to every change. The
   body states the bad shape, the good shape, and which rung failed and why,
   in a few lines at most:

   ```markdown
   ---
   description: Server code logs through the request logger
   globs:
     - 'server/**/*.ts'
   alwaysApply: false
   ---

   Bad: `console.log(...)` in server code. Good: `logger.info(...)` from the
   logger module, so each line carries the request id. Rung 2 failed: test
   fixtures print on purpose, so a lint rule would flag correct code.
   ```

   When the correction is one person's preference rather than a team rule
   (their tone, their workflow), suggest a personal rule in Project settings >
   Rules instead of committing anything. It applies only to their sessions.

A design-shaped correction ("you keep building the URL by hand in three
places", "this state belongs in the store, not in each component") usually
lands on rung 1. A lint-shaped correction ("stop using `console.log` in
server code") usually lands on rung 2. Do not jump to rung 2 when rung 1 is
possible: a lint rule against a helper you could have deleted is a check on
a problem you chose to keep.

## Step 3: Find the project's checker

This skill ships two scripts. Their absolute directory is the `Directory:`
line under "Available scripts" in the loaded-skill block; call it `$SCRIPTS`
below. Run the detector from the repo root:

```bash
"$SCRIPTS"/detect-linters.sh .
```

It prints JSON: the linters it found by config file, whether `.agent-hub/ci.yaml`
exists, and `fallback: "ci-script"` when no linter was found.

Where the rule goes, by linter:

| Linter          | Custom rule mechanism                                                                                                                    |
| --------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| eslint          | A rule in a local plugin (`no-restricted-syntax` / `no-restricted-imports` for simple shapes). Test with `RuleTester` or a fixture file. |
| biome           | `noRestrictedImports` / `noRestrictedGlobals` config; otherwise a script check.                                                          |
| ruff            | No custom-rule API. Use `flake8-tidy-imports.banned-api` / `banned-module-level-imports` config when it fits, else a script check.       |
| flake8 / pylint | A local plugin (flake8 entry point, pylint checker) with a pytest test.                                                                  |
| golangci-lint   | `forbidigo` patterns or `depguard` for imports; `gocritic` ruleguard for AST shapes. Add a `testdata/` case.                             |
| rubocop         | A custom cop under `lib/rubocop/cop/`, with an RSpec spec using `expect_offense`.                                                        |
| clippy          | `disallowed-methods` / `disallowed-types` in `clippy.toml`.                                                                              |
| semgrep         | A rule in the repo's semgrep config, with a `# ruleid:` / `# ok:` test file.                                                             |
| none found      | A script check (Step 4b) wired into `.agent-hub/ci.yaml`.                                                                                |

A type-level fix (stricter compiler flag, a narrower type) counts as rung 2
and beats a lint rule when it covers the same shape.

## Step 4: Build the static check

Every static check ships with all four of these in the same change:

1. **The rule.** Match the bad shape and nothing else. Prefer an AST match
   over a regex; when you must use a regex, anchor it.
2. **An error message written for an agent.** The reader is usually another
   agent that will copy whatever makes the check pass. Say what is wrong in
   one clause, then say exactly what to write instead. Never end with
   "consider" or "avoid": name the replacement. Example:
   `Zero-delay setTimeout hides an ordering bug. Derive the value during render or move the work into the effect that owns the state.`
3. **A test for the rule.** At least one input that must fail and one
   near-miss that must pass. The near-miss is what keeps the pattern narrow.
4. **Cleanup.** Fix every existing copy of the bad shape in the current tree
   in this change, so the check lands green with no exceptions.

Then wire it into the path that already runs on every change (`npm run lint`,
`make lint`, the Finalize `ci.yaml`). A check nothing runs is a prose rule.

### Rollout rule (required)

Before you call the check done, backtest it:

```bash
"$SCRIPTS"/backtest-pattern.sh --pattern '<POSIX ERE for the bad shape>' \
  --path '<pathspec>' -n 30
```

It reports hits in the current tree and in lines added by the last N
first-parent commits on the base branch (`origin/main` by default). For an
AST rule, run the real linter on the tree as well; the regex backtest is the
history approximation.

- **Current tree hits** are your cleanup list. After cleanup, the check must
  report zero.
- **History hits** show how often the mistake really recurs. Read each one: a
  hit that is not the mistake is a false positive, and the pattern is too
  broad. Narrow it (path scope, anchoring, AST context) and rerun until every
  history hit is a real instance.
- The backtest only counts when it exits 0. Exit 3 means a shallow clone cut
  the history short: run the `git fetch --deepen` command it prints and rerun.
  Exit 2 means git could not run the scan (usually a bad regex); fix it.
- Put both counts in your report.

### Step 4b: Script check fallback

When the project has no linter that can express the rule, write a small
script that exits non-zero with the agent-facing message, add a test for it,
and add a step to `.agent-hub/ci.yaml` so Finalize runs it:

```yaml
jobs:
  checks:
    runs-on: host
    steps:
      - name: No raw SQL string building
        run: scripts/check-no-raw-sql.sh
```

If a `checks` (or `lint`) job already exists, add the step to it instead of a
new job. If the repo has no `ci.yaml`, create one with `version: 2`,
`on: [finalize, manual]`, and this job; the `finalize-setup` skill has the
full schema.

## Never

- No suppressions. Do not add disable comments, a baseline file, an allowlist
  of grandfathered paths, or a "warn" level so the check lands green. Fix the
  copies instead. If a copy cannot be fixed in this change, the pattern is too
  broad or the correction belongs on a different rung.
- No broad patterns. A rule that flags correct code teaches agents to work
  around it.
- No prose rule when a lower rung works, no prose rule longer than a few
  lines, and no prose rule appended to `CLAUDE.md` or `AGENTS.md`.

## In this repo (agent-hub)

Worked examples to copy:

- `eslint-rules/agent-guardrails.js`: custom rules in a local plugin, one
  exported message constant per rule, each written for an agent. New guarded
  rules go in `GUARDED_RULES`.
- `scripts/check-agent-guardrails.mjs`: reruns the guarded rules with inline
  config ignored, so a disable comment cannot make lint pass. It runs at the
  end of `npm run lint`.
- `eslint-rules/agent-guardrails.test.js` with `eslint-rules/fixtures/`:
  fixture tests, run by `npm run test:eslint-rules`.
- `npm run check:added-lines` (when present): checks only lines a change adds,
  for patterns that are too costly to clean up across the whole tree at once.
  Use it only when cleanup is genuinely out of scope and say why.

## Report

End with a short report:

- The correction, quoted.
- Bad shape / good shape.
- Each rung: yes or no, with one reason.
- What shipped: files, the rule id or script, the error message text.
- Backtest: tree hits before and after cleanup, history hits and how many
  were real.
