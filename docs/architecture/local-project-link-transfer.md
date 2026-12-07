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

The unlink/download card `f44f4668` must restore current Hub data before releasing these barriers or clearing `remoteLink`; the legacy clear-link endpoint deliberately returns `409 download_required` for any transfer-backed project. Restore/download must reconcile or remove the old local rows and transfer-agent mapping before admitting local writes, and retain the saved archive until restoration succeeds. Migration card `27efd1b7` must distinguish legacy links without transfer state from links with this contract. Neither flow is implemented by this link/upload card.

Manual desktop checks: link populated data while a session runs, observe automatic continuation after it stops, verify the selected project and group remain stable, restart during upload and retry, then confirm web/phone see the imported history and desktop settings serve Hub data.
