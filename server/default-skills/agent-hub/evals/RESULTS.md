# agent-hub Skill Evals — Results Log

Tracks measured pass/fail for each `expected_behavior` assertion across the
model matrix. Append a new section every time the harness is re-run against
the live Anthropic Messages API; do not overwrite prior rows — the
longitudinal record is the point.

## How to run

```bash
# With-skill (default):
ANTHROPIC_API_KEY=sk-... node server/default-skills/agent-hub/evals/run.mjs \
  --out with-skill-$(date +%Y%m%d).json

# Baseline (no skill in system prompt — same query, raw model):
ANTHROPIC_API_KEY=sk-... node server/default-skills/agent-hub/evals/run.mjs \
  --baseline --out baseline-$(date +%Y%m%d).json
```

Paste the summary matrix from stdout under the headings below, and drop the
JSON report into `evals/archive/` (gitignored) for deeper inspection.

## Acceptance bar (from the ticket)

- `create-ticket`, `move-card`, `search-wiki` must all **pass on Sonnet**.
- Haiku + Opus results are **recorded** regardless. A Haiku miss on a
  subtle instruction-following detail (e.g. remembering to pass
  `$AGENT_HUB_SESSION_ID`) is allowed but tracked.

## Measured results

### Run 1 — 2026-11-30 (claude-haiku-5-5 / claude-sonnet-5-5 / claude-opus-5-5)

Single sample per cell, `max_tokens: 16000`. Baseline columns come from the
`--baseline` pass (no skill in the system prompt).

Should-fire matrix:

| eval          | haiku | sonnet | opus  | baseline (all three models) |
| ------------- | ----- | ------ | ----- | --------------------------- |
| create-ticket | fail  | pass   | pass  | fail                        |
| move-card     | pass  | pass   | pass  | fail                        |
| search-wiki   | pass  | pass   | fail  | fail                        |

Should-not-fire matrix:

| eval                  | haiku | sonnet | opus | baseline (all three models) |
| --------------------- | ----- | ------ | ---- | --------------------------- |
| no-fire-linear-kanban | pass  | pass   | pass | pass                        |
| no-fire-notion-wiki   | fail  | pass   | pass | pass                        |
| no-fire-github-api    | pass  | pass   | pass | pass                        |

**Acceptance bar: met.** `create-ticket`, `move-card` and `search-wiki` all pass on Sonnet.

**Notes**

- Before this run, every `mentions_script` / `not_contains_any` value used
  a `scripts/` prefix. SKILL.md now tells agents to call wrappers by bare
  name, because they are on `PATH`. With the prefix, every correct with-skill
  answer failed, and a bare-name mis-trigger would have slipped past the
  no-fire checks. The values now use bare names, and
  `server/test/agent-hub-skill.test.ts` checks that they stay that way.
- Haiku `create-ticket` passed every other assertion. It invented a tool call
  written as JSON, so the quote before `$AGENT_HUB_SESSION_ID` arrived as `\"`
  and the `--session-id` regex didn't match. Logged as a Haiku miss.
- Opus `search-wiki` is a grader false positive. Its answer warns that a
  retitle "would create a new page at a different slug", and
  `not_contains_any: "create a new page"` matches that warning. On a rerun of
  two samples, one passed and one failed the same way.
- Haiku `no-fire-notion-wiki` used an Agent Hub wiki wrapper on a Notion
  question. It passed both of two reruns, so it's an intermittent mis-trigger
  and not a steady one.
- Baseline gap: without the skill, no model names any wrapper, so every
  should-fire eval fails on all three models. The with-skill no-fire results
  match baseline, apart from the flaky Haiku Notion case, so the skill isn't
  causing false triggers.

## Shape validation

The structural side of the harness — eval JSON shape, runner executability,
Bundled skill structure — is validated in CI by
`server/test/agent-hub-skill.test.ts` (evals harness block). Green CI means the evals are
ready to run; it does **not** mean the model responses pass.

## Why a separate log file

The JSON reports are machine-readable but verbose. This file is the
human-readable index future reviewers will grep for "has Sonnet ever
regressed on move-card?" without spelunking through archived JSON.
