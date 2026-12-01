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

## Toolchain

The TLC jar is pinned in `server/formal/tla2tools.ts` (release version and sha256). It is
downloaded from the official tlaplus GitHub release on first use and cached in the gitignored
`.cache/formal/` directory. A checksum mismatch stops the run. Set
`AGENT_HUB_FORMAL_CACHE_DIR` to cache it elsewhere, and `FORMAL_TLC_WORKERS` to override
TLC's `-workers auto`.

TLC needs Java 11 or newer. The Finalize runner image ships `openjdk-21-jre-headless`
(version recorded in `server/finalize/runner-image-versions.ts`). For local runs, install one
and either put `java` on `PATH` or set `JAVA_HOME`:

- Ubuntu/Debian: `sudo apt-get install openjdk-21-jre-headless`
- macOS: `brew install openjdk@21`, or the Temurin 21 JRE from https://adoptium.net
- Anywhere: unpack a Temurin 21 JRE tarball from https://adoptium.net and point `JAVA_HOME` at it

Unit tests for the runner (`server/formal/*.test.ts`) replay recorded TLC output in
`server/formal/fixtures/` and never start Java.
