# The formal-verify CI job

Add the `formal-verify` job to the repo's `.agent-hub/ci.yaml` `jobs:` map. It assumes
the scripts were vendored to `scripts/formal/` with `vendor.sh`.

```yaml
jobs:
  formal-verify:
    runs-on: ubuntu-24.04
    steps:
      - name: Model-check changed formal models
        run: |
          if ! command -v java >/dev/null 2>&1 && [ -z "$JAVA_HOME" ]; then
            JAVA_HOME="$(bash scripts/formal/install-jre.sh /tmp/formal-jre)"
            export JAVA_HOME
          fi
          node scripts/formal/verify-formal.mjs --changed --report
```

What it does:

- `--changed` diffs against `FINALIZE_BASE_SHA` (set by Finalize), else the
  merge base with `origin/HEAD`. A model runs when the diff touches its
  `formal/<model>/` directory, a file its `covers.json` lists, or the vendored
  scripts. Otherwise it prints what it skipped and exits 0.
- If the base can't be read (shallow checkout, `FINALIZE_BASE_SHA=unresolved`),
  every model runs. `FORMAL_VERIFY_ALL=1` or `--all` forces a full run.
- It warns, without failing, when a covered file changed since the model's
  `lastVerifiedCommit`.
- `--report` prints one `::formal-verify-report::` line that Finalize reads to
  show a failed check's counterexample as numbered steps, with the broken rule
  in words (`trace-format.md`). Leave it out and the check still fails, with
  the raw log only.
- TLC needs Java 11 or newer. The Agent Hub Finalize runner image
  (`runs-on: ubuntu-24.04`) ships a JRE. On an image without one, or a
  `runs-on: host` job on a Hub without Java, the fallback above downloads a
  pinned, sha256-checked Temurin 21 JRE (Linux x64 only) to `/tmp/formal-jre`.
  TLC itself is the pinned `tla2tools.jar`, fetched and sha256-checked on first
  use and cached under `.cache/formal/`; nothing else needs installing.
- `FORMAL_TLC_WORKERS` caps TLC workers; by default the runner uses the CPUs
  it sees, capped by the container's cgroup quota.

Conformance tests are ordinary tests: they run in the repo's normal test job
on every change, not here.

## Property-based checks only

A repo with no TLA+ model has nothing for this job to run; skip it. Its checks
are property tests in the normal test job. Record what each property covers
and the last verified commit in the repo verify skill instead of a
`formal/<model>/covers.json` (the runner treats a `formal/` directory with no
`.cfg` as malformed).
