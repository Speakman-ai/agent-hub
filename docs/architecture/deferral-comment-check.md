# Deferral-comment check

`npm run check:deferral-comments` fails a change that adds a comment explaining
why the correct fix was skipped. The next agent reads such a comment as
permission to skip it too. It runs as a step in the Finalize `lint` job.

- Code: `server/deferral-comments.ts` (detector), `scripts/check-deferral-comments.ts` (CLI).
- Card: `5b67f0b7`.

## What it matches

Phrases, case-insensitive, whitespace-tolerant, matched across the lines of one
comment:

| Phrase | Pattern |
| --- | --- |
| real fix would | `real fix would` |
| proper fix requires | `proper fix (would) require(s)` |
| larger change needed | `larger change (is) needed` |

Only comment tokens on added lines count. TS/JS files are read with the
TypeScript parser, so string literals, template literals, regex literals and
JSX text never match. Shell, YAML, Python and Markdown are not scanned: a line
starting with `#` can sit inside a heredoc, a triple-quoted string or a block
scalar, and telling those apart needs a parser per language.

Softer wording ("for now", "temporary") is left to the reviewer agent.

## Which lines count as added

The working tree is diffed against `FINALIZE_BASE_SHA`, which Finalize sets on
every job step to the merge base of HEAD and the base branch, or to
`unresolved` when it found none. A fleet runner clones a bundle of HEAD that
has no `origin/main`, so this env var is what lets the check run there.

| Situation | Result |
| --- | --- |
| `FINALIZE_BASE_SHA` or `--base` resolves | diff against it |
| `FINALIZE_BASE_SHA` commit is present but `git merge-base` fails (its parents are missing from a truncated runner history) | diff against the commit directly |
| `FINALIZE_BASE_SHA` is `unresolved`, or does not resolve | exit 2 |
| Not set, `origin/main` or `main` exists | diff against it |
| Finalize step (`FINALIZE_HEAD_SHA` set), variable absent, no local base ref | `NOT CHECKED`, exit 0 |
| Outside Finalize, no base | exit 2 |

The `NOT CHECKED` row exists only for Hubs built before base injection, whose
fleet runners have nothing to compare against. A current Hub always sets the
variable, so once it is deployed that row cannot occur. `ci.yaml` handles Hubs
that predate `FINALIZE_JUNIT_DIR` the same way.

## Backtest before enforcement

Run on 2026-11-30 with
`npx tsx scripts/check-deferral-comments.ts --backtest 300`, which samples
first-parent commits whose subject ends in `(#N)` and exits 3 if history runs
out first.

- **Sample:** 300 merged PRs, #1606 (`4c1692cf5a`) back to #1289
  (`acb00be0c2`), 2026-11-30 to 2026-10-15. 88 release-bump commits in that
  range were skipped. History complete, no shallow cutoff.
- **Shipped phrases:** 0 comment hits, 0 raw hits on added lines in any token.
  **False positives: 0.** True positives: 0.
- **Is the zero real?** The same run with phrase `TODO` found 230 added lines
  containing it. The tokenizer kept 6, all genuine comments:
  `server/proactive/check.ts:679`, `:767`, `server/proactive/check.test.ts:1177`,
  `server/proactive/facts-extra.ts:84`, `server/proactive/facts-extra.test.ts:2`,
  `mobile/src/screens/DashboardScreen.tsx:639`. The other 224 were identifiers,
  string literals and test ids.
- **Rejected candidate:** bare `real fix`. It had 0 added hits, but
  `server/finalize/` uses it about a dozen times as a domain term ("a real fix
  from a laundered flake"), and each of those would be a false positive.

Adding a phrase means rerunning the backtest with `--phrase <regex>` and
updating this section. If false positives are not near zero, narrow the phrase.
Do not add an allowlist.
