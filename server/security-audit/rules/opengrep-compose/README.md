# Opengrep compose rule pack

Every rule in this directory is original to this repository, like the SAST
pack in `../opengrep`. None is copied or adapted from the Semgrep Registry or
the semgrep-rules repo.

Why a rule pack of our own: Trivy has no docker-compose scanner and no
maintained OSS engine for compose exists, so the epic "Security scanner: code
and infrastructure" chose Opengrep (the proven engine) with compose rules
written here, the same way as the SAST rules. That choice is the epic's spec
decision `compose-gha-engine` (status chosen), which also picks zizmor for
GitHub Actions workflows.

The compose scanner (`server/security-audit/scanners/compose.ts`) runs
Opengrep with this directory as its only config, over compose files only
(`compose*.yml`, `compose*.yaml`, `docker-compose*.yml`, `docker-compose*.yaml`).
Trivy has no docker-compose scanner, so these rules cover what matters most in
one: privileged services, host network and PID namespaces, Docker socket
mounts, dangerous added capabilities and literal secrets in `environment:`.

Each rule carries `metadata.cwe`, `metadata.severity`, `metadata.fix` and
`metadata.controls` (CIS Docker Benchmark section 5 ids where one applies,
plus `SOC2-CC8.1`), the same fields as the SAST pack.

Opengrep's `metavariable-regex` is anchored at the start of the value, and a
quoted YAML scalar keeps its quotes in the value, so every regex here starts
with `^` and allows optional quotes.

`tests/<rule-file>.test.yaml` holds the cases for each rule file, annotated
with `# ruleid: <id>` (must match) and `# ok: <id>` (must not match). Opengrep
does not load `*.test.yaml` as rules. Run them with the pinned engine:

    opengrep scan --test --config server/security-audit/rules/opengrep-compose server/security-audit/rules/opengrep-compose/tests

`server/security-audit/scanners/compose.realengine.test.ts` runs the same
suite in Vitest when the binary is installed.
