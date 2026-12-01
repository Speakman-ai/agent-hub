# Formal models

TLA+ models of Agent Hub invariants, checked with the TLC model checker.

```bash
npm run verify:formal                    # check every model
npm run verify:formal -- --model _smoke  # one model directory
npm run verify:formal -- --list          # show what would run
npm run verify:formal -- --report        # also print the report line Finalize renders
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

Name each invariant in plain words with a comment that starts `\* <Invariant>:` (it may
continue on more `\*` lines). Finalize shows that sentence above the counterexample when the
invariant breaks:

```tla
\* InBounds: the counter never goes past Max.
InBounds == count <= Max
```

`--report` (which `verify:formal:ci` always passes) prints one extra line,
`::formal-verify-report::<json>`, after the summary. Finalize reads it from the failed step's
log to render the trace; the format is the bundled skill's
`server/default-skills/create-formal-verification/references/trace-format.md`.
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

### The bundled copy for other repos

The `create-formal-verification` default skill ships a dependency-free Node port of this
tooling (`server/default-skills/create-formal-verification/scripts/`) that other projects
vendor into their own repo. It pins the same jar and parses TLC output the same way;
`server/default-skills-formal-verification.test.ts` fails when the two parsers disagree on the
recorded fixtures, so a change to `server/formal/tlc-output.ts` or the pin goes in both places.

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

Each run gets its own `java.io.tmpdir`. TLC unpacks its standard modules (`Naturals.tla`, ...)
there, and parallel runs sharing `/tmp` sometimes read each other's half-written copies and
failed with a parse error (exit 150).

On Java 19 or newer, the first run writes a class data sharing archive next to the cached jar,
`.cache/formal/tlc-<TLC version>-java<major>-<hash of java -version>.jsa`, so a JRE or TLC bump
never reuses a stale one. That run starts alone and writes to a temp name that is renamed when
it exits, because concurrent JVMs writing the same archive corrupt it. Every later run maps the
archive read-only. A failed dump makes the JVM exit 1 in place of TLC's own code, so that config
reruns without the archive. A file that is not an archive is deleted and recreated; when the
cache directory is not writable the suite runs without one. `FORMAL_TLC_CDS=0` turns it off.
Older Java launches exactly as before.

### Suite time on 2 CPUs

Measured with `taskset -c 0,1` and `FORMAL_TLC_WORKERS=2`, 30 runs across 3 models, Temurin
21.0.13.1, on a shared host with a 1-minute load average of 2 to 5. "Cold" starts with no
archive, which is what a fresh Finalize runner does; runs alternated.

| Run               | Must-pass (sum) | Expect-fail (CPU sum) | Suite wall |
| ----------------- | --------------- | --------------------- | ---------- |
| cold (creates it) | 78.9s           | 26.4s                 | 92.4s      |
| no archive, 1     | 78.0s           | 29.0s                 | 92.8s      |
| archive, 1        | 79.4s           | 26.0s                 | 92.9s      |
| no archive, 2     | 77.5s           | 29.3s                 | 92.6s      |
| archive, 2        | 79.5s           | 26.2s                 | 93.0s      |

The archive cuts the expect-fail CPU time by about 3s (about 1.5s of wall time on 2 CPUs) and
the creating run costs about 0.2s, so a cold CI run still gains. The must-pass difference is
noise: `AutonomousDispatch.cfg` alone, alternated four times, took 9.3s without and 9.1s with
the archive, each within ±1s. On this host the suite total stays near 93s either way, because
state-space exploration dominates; the archive's saving is below run-to-run noise.

TLC needs Java 11 or newer. The Finalize runner image ships `openjdk-21-jre-headless`
(version recorded in `server/finalize/runner-image-versions.ts`). For local runs, install one
and either put `java` on `PATH` or set `JAVA_HOME`:

- Ubuntu/Debian: `sudo apt-get install openjdk-21-jre-headless`
- macOS: `brew install openjdk@21`, or the Temurin 21 JRE from https://adoptium.net
- Anywhere: unpack a Temurin 21 JRE tarball from https://adoptium.net and point `JAVA_HOME` at it

Unit tests for the runner (`server/formal/*.test.ts`) replay recorded TLC output in
`server/formal/fixtures/` and never start Java.

## Suite time on 2 CPUs

On 2 pinned CPUs (`taskset -c 0,1`, `FORMAL_TLC_WORKERS=2`, Temurin 21, 30 configs) the suite
takes about 92s (90.5s to 92.9s over three runs). The runner before the scheduler took about
105s in the same runs, alternated with these on the same host (load average 3 to 4 on 16 CPUs).

| Phase                         | Before | Now   |
| ----------------------------- | ------ | ----- |
| 7 must-pass configs           | 76.4s  | 76.8s |
| 23 expect-fail configs (wall) | 28.1s  | 14.8s |
| Suite                         | 105.1s | 92.0s |

Per config, median of the three runs each (all six runs per config, with load averages, are in
comment `25ef8788` on card `6dcc23ac`):

| Config                                                                            | Before | Now   |
| --------------------------------------------------------------------------------- | ------ | ----- |
| `_smoke/Counter.unbounded.expect-fail`                                            | 0.8s   | 0.9s  |
| `_smoke/Counter`                                                                  | 0.8s   | 0.7s  |
| `autonomous-dispatch/AutonomousDispatch.integration`                              | 6.5s   | 6.9s  |
| `autonomous-dispatch/AutonomousDispatch.mixed`                                    | 15.3s  | 15.4s |
| `autonomous-dispatch/AutonomousDispatch.no-phase-gate.expect-fail`                | 0.9s   | 1.0s  |
| `autonomous-dispatch/AutonomousDispatch.no-reread.expect-fail`                    | 1.5s   | 1.2s  |
| `autonomous-dispatch/AutonomousDispatch.phase-cap-above-epic.expect-fail`         | 0.9s   | 1.1s  |
| `autonomous-dispatch/AutonomousDispatch.phase-cap`                                | 10.9s  | 10.5s |
| `autonomous-dispatch/AutonomousDispatch.phases`                                   | 9.8s   | 10.1s |
| `autonomous-dispatch/AutonomousDispatch.unassign-while-running.expect-fail`       | 1.0s   | 1.1s  |
| `autonomous-dispatch/AutonomousDispatch.unguarded-rollback.expect-fail`           | 0.9s   | 1.0s  |
| `autonomous-dispatch/AutonomousDispatch`                                          | 8.5s   | 8.3s  |
| `finalize-automation/FinalizeAutomation.auto-push-merges-after-error.expect-fail` | 1.3s   | 1.2s  |
| `finalize-automation/FinalizeAutomation.auto-start-past-dispute.expect-fail`      | 1.0s   | 1.1s  |
| `finalize-automation/FinalizeAutomation.automation-arms-pr.expect-fail`           | 3.8s   | 5.0s  |
| `finalize-automation/FinalizeAutomation.hook-guards-origin-session.expect-fail`   | 1.8s   | 1.9s  |
| `finalize-automation/FinalizeAutomation.hook-ignores-turn-error.expect-fail`      | 1.2s   | 1.3s  |
| `finalize-automation/FinalizeAutomation.no-checks-gate.expect-fail`               | 1.1s   | 1.3s  |
| `finalize-automation/FinalizeAutomation.no-merge-mutex.expect-fail`               | 1.5s   | 1.3s  |
| `finalize-automation/FinalizeAutomation.no-turn-error-gate.expect-fail`           | 1.2s   | 1.1s  |
| `finalize-automation/FinalizeAutomation.reaped-run-revives.expect-fail`           | 1.1s   | 0.9s  |
| `finalize-automation/FinalizeAutomation.resolve-drops-intent.expect-fail`         | 1.0s   | 0.9s  |
| `finalize-automation/FinalizeAutomation.resolve`                                  | 7.7s   | 7.7s  |
| `finalize-automation/FinalizeAutomation.restart-drops-merge.expect-fail`          | 0.9s   | 0.8s  |
| `finalize-automation/FinalizeAutomation.restart-mid-merge.expect-fail`            | 1.6s   | 1.4s  |
| `finalize-automation/FinalizeAutomation.restart-strands-checks.expect-fail`       | 1.0s   | 1.0s  |
| `finalize-automation/FinalizeAutomation.session-check-to-land.expect-fail`        | 1.2s   | 1.1s  |
| `finalize-automation/FinalizeAutomation.silent-boot-skip.expect-fail`             | 0.9s   | 1.0s  |
| `finalize-automation/FinalizeAutomation.unpinned-merge.expect-fail`               | 1.2s   | 0.9s  |
| `finalize-automation/FinalizeAutomation`                                          | 16.8s  | 17.2s |

It misses 90s because of the must-pass configs, not overhead. They spend 76s exploring their
state spaces on both TLC workers, 83% of the suite: `FinalizeAutomation.cfg` about 17s,
`AutonomousDispatch.mixed.cfg` about 15s, then `phase-cap` 11s, `phases` 10s, the base
dispatch config 8.5s, `resolve` 8s and `integration` 7s. That time only falls with faster CPUs
or more of them, or with smaller bounds, and the bounds stay. The expect-fail phase already
sits at its 2-slot floor (28s of single-worker runs in two lanes). JVM startup is about 0.7s
per launch. `automation-arms-pr` is the one expect-fail config that got slower: it explores
before it trips, so with one worker and C1 it takes 5s, against 3.6s with two workers and C2.

The smallest safe next step is a class-data-sharing archive for the TLC jar
(`-XX:+AutoCreateSharedArchive -XX:SharedArchiveFile=...`, cached next to the jar): measured
on one expect-fail config it cuts a launch from 1.23s to 1.10s, roughly 2 to 3s across 30
launches. Running `automation-arms-pr` with the must-pass JVM settings would save about 1s
more. Neither touches an invariant, bound or config.
