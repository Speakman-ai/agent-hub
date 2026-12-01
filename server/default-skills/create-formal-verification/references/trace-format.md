# Runner output format

`verify-formal.mjs` prints line-oriented text that other tools (Finalize trace
rendering) may parse. Treat this as a contract: change it only together with
this file.

## Lines

```
PASS <model>/<config>: <message> (<seconds>s)
FAIL <model>/<config>: <message> (<seconds>s)
Counterexample (<repo-relative spec path>):
Trace up to the TLC error (<repo-relative spec path>):
  Step <n>: <Action>
    <var> = <value>
    <var>: <old> -> <new>
    (no variables changed)
  Loops back to step <k> (<Action>) forever
  Step <n>: stutters forever (no further action is taken)
FAIL formal/<model>: <discovery problem>
verify-formal: <n> run(s) across <m> model(s) behaved as expected in <s>s on <c> CPU(s) (TLC v<version>).
verify-formal: <f> of <t> check(s) failed (<s>s on <c> CPU(s)).
```

- One `PASS`/`FAIL` line per config, in a fixed order (must-pass configs
  first, then expect-fail), whatever order they finish in.
- A trace block follows only a `FAIL` line with a trace. Step lines are
  indented two spaces, variable lines four, continuation lines of a multi-line
  value six.
- Step 1 lists every variable as `name = value`. Later steps list only the
  variables that changed, as `name: old -> new` (or `name = value` for a
  variable new at that step).
- TLC error details follow, indented two spaces.
- `--changed` adds `verify-formal: diffing against ...`, one `  run <model>: ...`
  or `  skip <model>: ...` line per model, `warning: <model>: covered files changed ...`
  drift lines, and on a full skip `verify-formal: skipped ...`.

## JSON

`--json <file>` writes the same results as one object:

```json
{
  "schema": 1,
  "tlcVersion": "1.7.4",
  "ok": false,
  "problems": [],
  "runs": [
    {
      "model": "queue",
      "config": "Queue.no-guard.expect-fail.cfg",
      "spec": "Queue.tla",
      "expectFail": true,
      "expectedViolation": "OneWorkerPerJob",
      "ok": true,
      "message": "violation found as expected (invariant OneWorkerPerJob)",
      "seconds": 1.4,
      "descriptions": {
        "OneWorkerPerJob": "a job never has more than one worker at a time."
      },
      "result": {
        "kind": "invariant",
        "violated": "OneWorkerPerJob",
        "summary": "Invariant OneWorkerPerJob is violated.",
        "exitCode": 12,
        "trace": [
          {
            "step": 1,
            "action": "Initial predicate",
            "variables": [{ "name": "owner", "value": "<<>>" }]
          },
          {
            "step": 2,
            "action": "Claim",
            "location": "line 9, col 3 to line 12, col 20 of module Queue",
            "variables": []
          }
        ],
        "unparsedTrace": [],
        "errors": []
      }
    }
  ]
}
```

`result.kind` is one of `pass`, `invariant`, `action-property`, `deadlock`,
`temporal-property`, `assumption`, `error`. `result.ending`, when present, is
`{ "kind": "loop", "backToStep": n, "action": "..." }` or
`{ "kind": "stuttering", "step": n }`. `schema` increases only on an
incompatible change.

`descriptions`, present when the spec has any, maps the rules a run names
(`result.violated` and `expectedViolation`) to their plain-words sentence (see
below).

`print-trace.mjs --json` prints the `result` object alone for raw TLC output.

## Finalize report line

`--report` prints the same object as `--json`, on one line, after the summary
line:

```
::formal-verify-report::{"schema":1,"tlcVersion":"1.7.4","ok":false,...}
```

Agent Hub Finalize looks for the last line starting with
`::formal-verify-report::` in a failed step's log, whatever the job is called.
It shows each failed run: the rule in plain words, then the numbered steps with
only the variables that changed, or "mutation check passed unexpectedly" for an
expect-fail config TLC found no violation in. The line goes at the end, so it
survives Finalize trimming a long log to its head and tail. Pass `--report`
in the `formal-verify` CI job (see `ci-job.md`).

## Rule descriptions

Name each invariant or property in plain words with a comment in the spec that
starts `\* <Name>:`. Following `\*` lines continue the sentence, up to a blank
comment line or a non-comment line:

```tla
\* OneWorkerPerJob: a job never has more than one worker at a time.
OneWorkerPerJob == \A j \in Jobs : Cardinality(workers[j]) <= 1
```

Write the rule as the property that must hold, not as what went wrong. Finalize
prints it under "Rule broken". A rule with no such comment shows by name.
