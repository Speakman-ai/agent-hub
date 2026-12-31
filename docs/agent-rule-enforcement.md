# Agent rule enforcement audit

Every rule an Agent Hub dev agent is given, from two sources, sorted by how it
is enforced:

- **Prompt**: the injected dev system prompt (`buildEnrichedPrompt` in
  `server/chat.ts`, `server/writing-style-prompt.ts`, the onboarding shipping
  contract in `server/finalize/shipping-prompt.ts`).
- **CLAUDE.md**: the repo instructions.

Classes:

- **design**: the code makes the wrong thing impossible or pointless.
- **static**: a lint rule, repo check, or git guard fails the action.
- **verify**: a test, Finalize step, runtime guard, or human review catches it
  after the fact.
- **prose**: only the instruction text stands behind it.

A rule a check covers keeps at most one line of prose, naming the check. Add
new enforceable rules to the existing mechanisms: ESLint rules in
`eslint-rules/agent-guardrails.js`, added-line rules in
`scripts/lib/added-lines-rules.mjs`, git rules in
`server/finalize/spawn-guards/git` (never a repo git hook, so platform git
calls are unaffected).

A rule that stays prose goes in `.agent-hub/rules/<name>.md`, scoped with
`globs` to the code it covers, not appended to CLAUDE.md, which every turn
pays for. The Hub inlines such a rule only when its files are in play and
lists it in the Rules index otherwise (`server/rules-resolver.ts`).

## Git and shipping

| Rule                                                               | Source                    | Class  | Enforced by                                                 |
| ------------------------------------------------------------------ | ------------------------- | ------ | ----------------------------------------------------------- |
| Do not add a second worktree in a session                          | Prompt, CLAUDE.md         | static | git guard section 1 (exit 3)                                |
| Branch switches are followed, never onto the base branch           | Prompt, CLAUDE.md         | design | `server/session-branch-follow.ts` at turn end               |
| Do not `git push` / `gh pr create` / `gh pr merge`                 | Prompt, CLAUDE.md         | static | git guard and gh guard ship gate (exit 2)                   |
| Do not skip commit hooks (`--no-verify`, `-n`, hooksPath override) | Prompt (lint before done) | static | git guard section 1b (exit 6)                               |
| No code changes in Orchestrate / Scoping sessions                  | Prompt (Planning Only)    | static | git guard section 2 (exit 4)                                |
| Never commit directly to `main`                                    | Prompt, CLAUDE.md         | static | Finalize push refuses the base branch (`push_base_branch`)  |
| Commit in the session worktree, not the project checkout           | Prompt, CLAUDE.md         | design | per-session worktree; Finalize only sees the session branch |
| Rebase on `origin/main` before committing                          | Prompt, CLAUDE.md         | verify | Finalize rebase phase                                       |
| Never merge your own PR                                            | Prompt, CLAUDE.md         | design | merge runs through Finalize automation and human review     |
| Do not ask permission to push or open a PR                         | Prompt                    | prose  |                                                             |
| Use `ah-api.sh` for Hub PRs, not `gh pr create` on the mirror      | CLAUDE.md                 | static | ship gate blocks `gh pr create`                             |
| Existing PRs: fix and commit, no duplicate PRs                     | Prompt                    | design | Finalize updates the session's PR                           |

## Code conventions

| Rule                                                                                    | Source                   | Class           | Enforced by                                                                                                                                 |
| --------------------------------------------------------------------------------------- | ------------------------ | --------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `.js` extensions on relative server imports                                             | CLAUDE.md, persona       | verify          | `tsc` with `module: nodenext` (`npm run typecheck`)                                                                                         |
| Server is strict TypeScript, ESM                                                        | CLAUDE.md, persona       | verify          | `tsc --noEmit`, `"type": "module"`                                                                                                          |
| Never hardcode CLI binary paths                                                         | CLAUDE.md, persona       | static          | ESLint `agent-guardrails/no-hardcoded-cli-path`                                                                                             |
| Failed docker calls never show their command line                                       | server/docker-cli.ts     | static          | ESLint `agent-guardrails/no-raw-docker-exec`                                                                                                |
| No lookup of the active organization or its database after an await                     | eslint-rules             | static          | ESLint `agent-guardrails/no-org-lookup-after-await`; reports whenever control may reach the lookup from a wait in the same function (ESLint code paths). Cannot see a lookup hidden inside a helper the function calls; other limits at the top of `eslint-rules/org-lookup.js` |
| Never hardcode ports or keys                                                            | CLAUDE.md, persona       | design + prose  | `server/config.ts` and injected env; port literals not checked (legit uses in regexes and doc URLs)                                         |
| Every route has a Zod schema; `openapi.yaml` is fresh                                   | CLAUDE.md, persona       | static          | Finalize `openapi` job (`npm run check:openapi`)                                                                                            |
| client/mobile never import server; shared imports none of them                          | CLAUDE.md                | static          | ESLint `no-restricted-imports` guardrail                                                                                                    |
| No zero-delay `setTimeout` in components                                                | eslint-rules             | static          | ESLint `agent-guardrails/no-zero-delay-timer`                                                                                               |
| No guardrail disabled by comment                                                        | eslint-rules             | static          | ESLint `no-guardrail-disable` + strict pass                                                                                                 |
| No new mirrored client/mobile modules                                                   | CLAUDE.md                | static          | `check:mirrored-modules`                                                                                                                    |
| No bare `npx tsc` in typecheck scripts                                                  | CLAUDE.md                | verify          | `server/typecheck-scripts-hermetic.test.ts`                                                                                                 |
| Root `lint` script stays `node scripts/run-eslint.mjs .`                                | MEMORY.md                | verify          | `server/repo-meta.test.ts`                                                                                                                  |
| Prettier and ESLint clean                                                               | CLAUDE.md, persona       | static          | pre-commit lint-staged + Finalize lint job                                                                                                  |
| No ticket / PR / spec references in code comments                                       | Prompt (writing style 8) | static          | `check:added-lines` breadcrumb (added lines only)                                                                                           |
| No em/en dashes in user-facing copy                                                     | Prompt (writing style 1) | static          | `check:added-lines` copy-dash (added lines only, client/mobile)                                                                             |
| No version labels or "legacy" in identifiers                                            | Prompt (writing style 8) | prose           | too noisy to check: real domain names use these words                                                                                       |
| No bloated comments                                                                     | Prompt (writing style 7) | prose           |                                                                                                                                             |
| Shared types live in `server/types.ts`                                                  | CLAUDE.md                | prose           |                                                                                                                                             |
| Flat agent model, no `<delegate>` / `<handoff>`                                         | CLAUDE.md, persona       | design          | dispatch modules removed                                                                                                                    |
| Agents start sessions only through a forward card                                       | Prompt                   | design          | `sessions.sh dispatch` removed (server endpoint still open)                                                                                 |
| Mobile keeps 1:1 parity with web                                                        | CLAUDE.md, persona       | prose           |                                                                                                                                             |
| Background jobs state what a second Hub may do; Hub settings are not handed to children | CLAUDE.md                | static + verify | `HUB_JOBS` typing plus `server/hub-jobs.test.ts` (reads `index.ts` and every module); `server/second-hub.test.ts` checks child environments |

## Tests

| Rule                                                           | Source             | Class           | Enforced by                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| -------------------------------------------------------------- | ------------------ | --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Tests never spawn real CLIs                                    | CLAUDE.md, persona | static + verify | ESLint `agent-guardrails/no-real-cli-in-tests` reports any call to a `child_process` / `execa` spawn function on a CLI name in a test, mocked or not (the rule resolves where each call comes from but does not try to prove a mock is safe: spy and passthrough mocks run the real thing). Supported pattern: the code under test spawns and the test asserts with `expect(spawn).toHaveBeenCalledWith(...)`. Runtime guard in `server/test/setup.ts` is the backstop. |
| Tests never hit a live deployment                              | CLAUDE.md          | verify          | runtime network guard (`server/test/network-guard.ts`); a static check cannot tell a mocked `fetch` from a real one                                                                                                                                                                                                                                                                                                                                                     |
| Every change ships with a test; regression test before the fix | CLAUDE.md, persona | verify          | Reviewer agent                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Run only targeted tests in-session                             | Prompt             | prose           |                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Test placement and patterns                                    | CLAUDE.md          | prose           |                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |

`check:added-lines` resolves its base with the same function as the deferral
check (`resolveDiffBase` in `server/deferral-comments.ts`; contract table in
`docs/architecture/deferral-comment-check.md`): `--base` or the
`FINALIZE_BASE_SHA` the Hub exports is authoritative and the check exits 2 when
it does not resolve or is `unresolved`; otherwise `origin/main`, then `main`.
The one pass without a diff is a Finalize step on a Hub built before
`FINALIZE_BASE_SHA` existed, whose fleet runner has no base ref; it prints NOT
CHECKED, and a current Hub always sets the variable.

## Session behaviour and communication

| Rule                                                          | Source                   | Class  | Enforced by                     |
| ------------------------------------------------------------- | ------------------------ | ------ | ------------------------------- |
| No preambles, recaps, hedges, buzzwords, forced triads, emoji | Prompt (writing style)   | prose  |                                 |
| No em/en dashes in chat replies, cards, wiki                  | Prompt (writing style 1) | prose  | the check covers code copy only |
| Answer at the scale of the question                           | Prompt                   | prose  |                                 |
| Draw diagrams as Mermaid fences, not ASCII box art            | Prompt                   | prose  |                                 |
| Do not surface CLI malware / TodoWrite reminders              | Prompt, CLAUDE.md        | prose  |                                 |
| Web search before opinions; read live external API docs       | Prompt, CLAUDE.md        | prose  |                                 |
| Bias to action: build without asking                          | Prompt                   | prose  |                                 |
| Answer research questions inline, no card                     | Prompt                   | prose  |                                 |
| Recite a plan block before the first edit                     | Prompt                   | prose  |                                 |
| User has no shell: run commands yourself                      | Prompt                   | prose  |                                 |
| Deliver files as artifacts                                    | Prompt                   | prose  |                                 |
| Long-running commands via `bg.sh`                             | Prompt                   | prose  |                                 |
| Secrets via `agenthub:credential-request`, never chat         | Prompt                   | prose  |                                 |
| Recurring checks via `agenthub:poller`                        | Prompt                   | prose  |                                 |
| Control-block shapes (naked tag vs fence)                     | Prompt, CLAUDE.md        | design | parser ignores the wrong shape  |
| Use the bundled wrappers, not raw curl                        | CLAUDE.md                | prose  |                                 |
| AWS: check SSO status, never start a login                    | Prompt                   | prose  |                                 |

## Kanban and wiki

| Rule                                                                                     | Source                                      | Class  | Enforced by                                                        |
| ---------------------------------------------------------------------------------------- | ------------------------------------------- | ------ | ------------------------------------------------------------------ |
| Linked card: do not create another                                                       | Prompt                                      | prose  |                                                                    |
| Do not move a card to Done yourself                                                      | Prompt                                      | design | platform closes the card on merge                                  |
| Done-state contract (`[Spec]` / `[Partial]` + follow-up IDs)                             | CLAUDE.md                                   | prose  |                                                                    |
| End-of-session user-visible delta statement                                              | CLAUDE.md, persona                          | prose  |                                                                    |
| Every epic spec requirement maps to a card; a gap gets a follow-up card, not a wiki note | Prompt (scoping, epic worker, epic manager) | prose  | `server/epic-spec-coverage.ts`; epic-complete wake audits the spec |
| Search the wiki first, update instead of duplicating                                     | Prompt                                      | prose  |                                                                    |

## Prompt size

Measured with `buildEnrichedPrompt` for a first-turn dev session on a
Finalize-configured worktree with a linked card, with `server/chat.ts` before
and after the cut on the same base. The test "dev prompt size for rules the git
guard enforces" in `server/finalize/finalize-prompt.test.ts` pins the budget.
It measures only the text that stated git-guarded rules (the No Direct Ship
section, the lifecycle Branch and Commit steps, the Bias to Action steps), so
unrelated additions to those sections do not trip it.

|                                      | Before       | After                                            |
| ------------------------------------ | ------------ | ------------------------------------------------ |
| Git-guarded shipping and branch text | 1,788 bytes  | 1,296 bytes                                      |
| Whole prompt                         | 35,164 bytes | 34,672 bytes                                     |
| CLAUDE.md                            | 39,996 bytes | 36,680 bytes (includes the pointer to this file) |

The writing-style block is unchanged: it also governs chat, cards and wiki
pages, which no check covers.
