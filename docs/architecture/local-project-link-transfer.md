# Local project link and archive contract

Linking a local desktop project uploads its board, epics, wiki and session history through the existing version 1 transfer importer. It preserves the local project row and ID, checkout, saved Hub connection and per-user group membership. The row becomes a gateway to the Hub; no separate archive project is added to the switcher. The Add project / From a Hub flow remains unchanged.

`PUT /api/local/projects/:projectId/remote-link` begins or resumes a transfer to the same Hub and remote project. `GET /api/local/projects/:projectId/remote-link/status` returns `{ transfer: null | { bundleId, phase, remoteLink, check, error } }`. The desktop settings panel polls this endpoint, resumes the idle wait automatically while open, and offers retries after failure or reopening.

The org database owns these durable tables:

- `project_link_transfers`: one JSON state per local `project_id`.
- `project_link_transfer_lines`: the original NDJSON export, ordered by `n`. Retries stream these exact lines, including the original header timestamp and bundle identity. Re-exporting under an old bundle ID is unsafe once the remote importer has begun applying it.
- `project_link_transfer_agents`: original agent IDs mapped to the local project, used by archive write barriers.

Phases:

1. `waiting`: the destination is fixed and new local turns and REST mutations are paused. Already admitted interactions can finish. Host-only, reference-counted admission covers turn preparation, the full CLI exit handler, and scheduled ReAct continuations, recovery retries and engine failover, including the gaps between turns. New messages cannot supply or inherit this admission; the final release makes the interaction eligible for snapshotting. A retry returns `409 sessions_running` until turn preparation, active tasks and running session work are idle.
2. `uploading`: an atomic transaction stores the export and freezes local board, wiki and session writes. The request streams it to the Hub import endpoint.
3. `failed`: no confirmed import. The project remains unlinked and its original data remains intact and read-only. Only retrying the original destination is allowed, because the Hub may have committed before its response was lost.
4. `imported`: the Hub returned `completed` or `already_imported` for this bundle. The local project connection can now be saved with `gateway: true` and `archiveBundleId`. A retry after a failed save skips the upload.
5. `archived`: connection persisted. Original local rows and the export remain read-only. Hub data is served through the existing REST/WebSocket gateway. Database barriers survive process restarts; HTTP and chat admission guards cover local work paths. Harmless no-op database updates remain allowed for startup reconciliation.

The link request captures its database handle before asynchronous operations. Project JSON writes use a flushed temporary file and atomic rename. A crash before local ownership persistence leaves the durable state at `imported`; repeating the same PUT finishes it. A crash after a remote import but before its response replays the saved bundle, so the remote importer returns `already_imported` without duplicate records.

## Unlink with download

`POST /api/local/projects/:projectId/remote-link/unlink` serves every link whose data lives on the Hub: transfer-backed links (state `archived`) and gateway links added from a Hub (no transfer state). `DELETE .../remote-link` stays for links without Hub data and returns `409 download_required` for the others.

1. Close desktop-runner admission for the project for the whole call (`markProjectUnlinking`; `runnerAdmissionClosed` also reads a persisted `restoring` state after a restart), so `ensureSession` and review folders refuse new runner work. Then refuse with `409 sessions_running` while a session of the project is busy on this computer, including runner turns from acceptance on (the runner's `busySessionIds`, registered with `setRunnerBusySessions`), before they reach `handleChat`.
2. Stream `GET /api/projects/:remoteId/transfer/export?bundleId=unlink-<uuid>` from the Hub into the shared importer's staging (`project_transfer_import_lines`) with the end line held back, so no project row changes. A failed or short download discards that staging; the project stays linked.
3. One transaction re-checks idleness, saves the transfer state as `restoring` with `unlink: { bundleId, header }` (creating a state with `check: null` for a project added from a Hub), and deletes every local row of the project: board (cascading), wiki pages, embeddings, and sessions of the project's agents and of `project_link_transfer_agents`. That removes the link archive and the desktop runner's rows for Hub sessions, so nothing exists twice. The barrier triggers allow writes in `waiting` and `restoring`; they are recreated at startup so older databases pick up the phase list.
4. Apply the staged bundle. A retry in `restoring` never downloads again: it resumes the same bundle by its saved header.
5. Delete `remoteLink`, save projects (on failure the link is put back and a retry finishes), then clear the transfer state, lines and agent mapping, forget the gateway project and broadcast `projects_updated`. A state left in `restoring` with no `remoteLink` (crash after the save) is cleared by the next unlink call.

The project row, id, folder and per-user group label are kept. Imported sessions carry no runner, worktree or engine resume fields, and imported epics never dispatch on their own, so downloaded history is not running work. Hub sessions are neither moved nor stopped; after unlink this computer's runner no longer lists the folder for the Hub project, so it takes no new turns for it.

## Migrating links made before uploads

A link saved before linking uploaded data has `remoteLink` without `gateway`; its board, wiki and sessions stayed local and agents reached the Hub board through an allowlisted proxy. That proxy and the local push-and-handoff Finalize are gone. `startLegacyLinkMigration` (`server/legacy-link-migration.ts`) runs a pass at startup in the desktop app and every two minutes after, calling `migrateLegacyLink` (`server/remote-project-link.ts`) for each such project:

1. Ask the Hub for the linked project. Unreachable or signed out: nothing changes and the next pass retries. Gone (404): logged and skipped until it exists again.
2. Ask the Hub about each unmarked local session of the project's agents. A session the Hub has is a row the desktop runner made for a Hub session before runner rows were marked: `adoptLegacyRunnerSessions` marks it (allowed only while the project has no transfer state), so it is left out of the upload and keeps running.
3. Start a transfer whose `remoteLink` is the saved link plus `gateway: true`, with `check: null` (no folder check is redone), then the same waiting, upload and archive steps as linking from settings. `snapshotLinkTransfer` leaves every marked runner row out of the export.
4. `gateway: true` and `archiveBundleId` reach `projects.json` only after the Hub confirms the import, so the gateway takes the project at that step and never earlier.

A plain `DELETE .../remote-link` answers `409 link_in_progress` while a pass is working on the project, and a pass that finds the link removed or changed after its Hub calls stops without starting a transfer, so a migration never restores a link the person removed.

Each pass resumes the saved state, so a restart, a busy session (`sessions_running`) or a failed upload only delays it, and a retry replays the stored bundle, which the Hub imports once. A state left at `imported` after a crash is finished by the next pass. The settings panel shows the waiting and failed phases like any link, and Retry resumes the migration with the saved Hub project.

Agent wrappers in Local sessions keep `AGENT_HUB_BOARD_URL` and `AGENT_HUB_BOARD_PROJECT_ID`, now set to this server and the local project id for every linked project. The Hub gateway forwards agent calls for the project's board, wiki and skills, and reads of notes and memory, to the Hub; every other agent call stays local. Agent calls go to the Hub for a link still waiting for migration too (`agentProjectRoute`), since that project's board and wiki already live there; only the UI keeps reading its local data until the migration finishes. A card or epic a Local session creates is linked to its Hub session id; any other session id is dropped.

Finalize on a Local session goes through the gateway to the Hub, which runs the desktop-runner Finalize with the session's target branch. The Hub keeps `POST /api/projects/:projectId/handoffs` for desktop apps that have not upgraded.

Uploaded history is ordinary Hub history: the importer drops runner fields, so migrated pre-link sessions list as Cloud sessions on the Hub.

Manual desktop checks: link populated data while a session runs, observe automatic continuation after it stops, verify the selected project and group remain stable, restart during upload and retry, then confirm web/phone see the imported history and desktop settings serve Hub data.
