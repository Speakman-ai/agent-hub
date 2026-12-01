# Formal models

TLA+ models of Agent Hub invariants, checked with the TLC model checker.

```bash
npm run verify:formal                    # check every model
npm run verify:formal -- --model _smoke  # one model directory
npm run verify:formal -- --list          # show what would run
npm run formal:fetch                     # only download and verify the jar
```

`verify:formal` exits 0 when every run behaves as expected, 1 on any violation, TLC error,
expect-fail config that passed, or malformed model directory, and 2 on setup problems (no
Java, download or checksum failure). On a violation it prints the counterexample: each step,
the action taken, and the variables that changed.

## Layout

One directory per model:

| File                                 | Meaning                                                       |
| ------------------------------------ | ------------------------------------------------------------- |
| `<Spec>.tla`                         | The spec                                                      |
| `<Spec>.cfg`, `<Spec>.<variant>.cfg` | TLC configs that must find no violation                       |
| `<Spec>.<variant>.expect-fail.cfg`   | Mutation checks: must produce a real counterexample           |
| `covers.json`                        | Optional: `{ "files": [...], "lastVerifiedCommit": "<sha>" }` |

A config pairs with the spec named by its first dot-separated segment. A parse or TLC error
never satisfies an expect-fail config, and neither does a false `ASSUME` (TLC stops before exploring any state). Add `\* expect-violation: <Name>` to an expect-fail
config to also require which invariant or property trips (use `deadlock` for deadlocks).
TLC configs can swap a definition for a mutated one, for example `NEXT BuggyNext`, so a
mutation usually needs no copy of the spec. `_smoke/` shows both kinds.

## CI

The Finalize `formal-verify` job (`.agent-hub/ci.yaml`) runs `npm run verify:formal:ci`.
It diffs the change against `FINALIZE_BASE_SHA` (locally: the merge base with
`origin/main`) and re-checks a model only when the diff touches:

- the model's directory, `formal/<model>/`;
- a file listed in its `covers.json` (exact paths, directories ending in `/`, or globs);
- the shared tooling: `server/formal/**`, `scripts/formal/**`, or the `formal:fetch`,
  `verify:formal` and `verify:formal:ci` scripts in `package.json`, which re-checks every model.

Otherwise it prints one line naming the skipped models and exits 0. A re-checked model runs
all its configs, expect-fail ones included, through `verify:formal`, so a broken invariant
fails the job with the counterexample in the step log. If the base can't be read (a shallow
checkout it can't fetch from `origin`, or `FINALIZE_BASE_SHA=unresolved`), every model runs.
`FORMAL_VERIFY_ALL=1` or `--all` forces a full run. On a runner image without Java, the job downloads a
pinned, sha256-checked Temurin JRE and logs a warning; republishing the runner image removes
that download. The selection logic is
`server/formal/change-detection.ts`.

### `lastVerifiedCommit`

`covers.json`'s `lastVerifiedCommit` is the commit whose covered files the model was last
checked against. The CI job prints it and warns, without failing, when a covered file differs
from that commit. A commit can't name its own sha, so it is never required to equal `HEAD`.

Finalize squash-merges, so session-branch commits never reach `main`. Record a sha that is
on `main`:

1. Review the model against the covered code as it now stands and run
   `npm run verify:formal -- --model <model>`.
2. If your change does not edit the covered files, set `lastVerifiedCommit` to
   `git log -1 --format=%H origin/main -- <covered files>`.
3. If it does, bump `lastVerifiedCommit` in the same change anyway (to your branch `HEAD`).
   That sha disappears in the squash, and the CI job then diffs from the commit that last
   changed `covers.json` instead, which is the squash commit carrying both the code and the
   bump. It prints one line saying so. Replace the sha with that squash commit the next time
   you touch the model.

If neither commit can be read (a shallow checkout), the drift check is skipped with a note.

## Toolchain

The TLC jar is pinned in `server/formal/tla2tools.ts` (release version and sha256). It is
downloaded from the official tlaplus GitHub release on first use and cached in the gitignored
`.cache/formal/` directory. A checksum mismatch stops the run. Set
`AGENT_HUB_FORMAL_CACHE_DIR` to cache it elsewhere.

## Scheduling

Configs that must pass explore their whole state space, which keeps every CPU busy, so each
one runs alone with `-workers <CPUs>` and the parallel collector. Expect-fail configs stop at
the first counterexample and spend most of their time starting the JVM and parsing, so they
run side by side after the must-pass ones, one TLC worker each, with the serial collector and
only the C1 JIT (about half the CPU time of a short run). Each config's result, trace
included, prints whole and in that order with its wall time, followed by the suite total.

The CPU count is `FORMAL_TLC_WORKERS` when it is a positive integer, otherwise the CPUs Node
sees, capped by the cgroup quota in `/sys/fs/cgroup/cpu.max` (what docker `--cpus` sets on a
Finalize runner). Set `FORMAL_TLC_WORKERS=2` to reproduce the gate locally, and pin the
process too (`taskset -c 0,1`) when timing it.

TLC needs Java 11 or newer. The Finalize runner image ships `openjdk-21-jre-headless`
(version recorded in `server/finalize/runner-image-versions.ts`). For local runs, install one
and either put `java` on `PATH` or set `JAVA_HOME`:

- Ubuntu/Debian: `sudo apt-get install openjdk-21-jre-headless`
- macOS: `brew install openjdk@21`, or the Temurin 21 JRE from https://adoptium.net
- Anywhere: unpack a Temurin 21 JRE tarball from https://adoptium.net and point `JAVA_HOME` at it

Unit tests for the runner (`server/formal/*.test.ts`) replay recorded TLC output in
`server/formal/fixtures/` and never start Java.
