# Tool error ledger

`tool_errors` stores individual tool failures, independently of the per-run
Finalize summaries in `finalize_metrics`. The additive, repeatable schema is in
`server/tool-errors-store.ts`; `initDb` applies it to each organization database.
No historical daily-note backfill runs.

Columns: `id` (event UUID), `project_id`, `observed_at` (UTC epoch milliseconds),
`tool`, `action`, `exit` (text, including values such as `exit 1`), `summary`,
`severity`, `resolution`, `session_id`, `agent_id`, `tags` (JSON array), `metadata`
(original metadata JSON), `raw_line`, and `reported_by` (`agent` for what came
through the endpoint, `hub` for warnings of the server's own code and for rows from
before the column). Project/time, tool/time, severity/time,
session/time, and agent/time indexes support later Outcomes and Stats readers.
Attribution is captured at ingestion and survives session deletion. Truly global
errors can have null project/session/agent values. Missing agent attribution is
resolved from the session; missing project attribution is resolved from the agent.

`parseToolError(line, context?)` accepts the six-field v1 format and v2 JSON tails,
including pipe characters inside JSON strings. v1 defaults to `blocked` and
`unresolved`, with empty tags. Unknown severity/resolution values become `unknown`;
the original metadata remains available. Malformed lines return null.

`writeToolError(line, { id?, projectId?, sessionId?, agentId? })` persists once and
returns the event id, or null on failure. A repeated event id does not create a
second row; identical lines with different ids remain distinct occurrences.
`logToolError(line, context?, level?)` also writes the unchanged console line at
its existing error/warn level. All server TOOL_ERROR producers use this wrapper.
The DB sink resolves the current org handle at write time, including cached org
switches. Persistence failures are silent and non-fatal to prevent recursive
logging or interruption of credential resolution/spawns.

`POST /api/projects/:projectId/tool-errors` accepts `{id, line}` and returns `{id}`.
The existing authentication and project visibility middleware protect the route.
It validates session/agent membership in the project. Explicit v2 session metadata
wins over the `X-Agent-Hub-Session-Id` header; the header supplies v1 attribution.
It does not emit a console line or append another daily note. Invalid input is 400,
a missing project is 404, and an unavailable writer is 503.

`log-tool-error.sh` retains all flags, v1/v2 stdout, and the daily-note append. After
writing the note, it submits one event to the endpoint with a fresh UUID. Failed
persistence leaves the note and successful command exit intact, with one warning
on stderr. There is no automatic retry or second ingestion of echoed output.

Example aggregation for downstream readers:

```sql
SELECT tool, action, severity, count(*) AS failures
FROM tool_errors
WHERE project_id = ? AND observed_at >= ?
GROUP BY tool, action, severity
ORDER BY failures DESC;
```

The learning pass (`server/learning-triggers.ts`) reads the `agent` rows and proposes a
check for an error that came up in three sessions.

User-visible change: existing tool-error logging now also records queryable
failure history. The command's output and daily notes remain available as before;
this change adds no new UI or read API.
