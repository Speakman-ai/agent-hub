# Opengrep rule pack

Every rule in this directory is original to this repository. None is copied
or adapted from the Semgrep Registry or the semgrep-rules repo, whose license
forbids use in a product offered to others.

The SAST scanner (`server/security-audit/scanners/sast.ts`) runs Opengrep
with this directory as its only config. Each rule carries:

- `metadata.cwe`: one `CWE-<n>` id.
- `metadata.severity`: the finding severity (`critical`, `high`, `medium`, `low`).
- `metadata.fix`: a one-line fix hint shown with the finding.
- `metadata.controls`: control ids in the `<framework>-<control>` format.

Sanitizers and exclusions must be safe by construction: a transform whose
output cannot carry the attack for any input (a number from `Number()`,
`secure_filename`), or a library guarantee (`res.sendFile` with `root`).
A check that only looks like validation (a helper's name, a prefix test, a
regex, an encoding call, a `verify` somewhere in the function) never clears
a finding, because the rule cannot prove what it enforces. Those findings
are reported and dismissed in triage instead. Each rule's tests include
such look-alike guards as `ruleid:` cases.

`tests/` holds one target file per rule file and language, annotated with
`// ruleid: <id>` (must match) and `// ok: <id>` (must not match). Run them
with the pinned engine:

    opengrep scan --test --config server/security-audit/rules/opengrep server/security-audit/rules/opengrep/tests

`server/security-audit/scanners/sast.realengine.test.ts` runs the same suite
in Vitest when the binary is installed.
