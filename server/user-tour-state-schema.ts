/**
 * user_tour_state DDL, applied by `initOrgsDb`. Kept apart from
 * `user-tour-state.ts` so `orgs.ts` can apply it without importing the store.
 *
 * One row per (user, tour). `status` is `completed` or `dismissed`;
 * `completed_parts_json` lists the tour parts the user finished, so a tour
 * split into parts (the main tour shows part `a` before any project exists and
 * part `b` on the first project) can resume. `version` is the tour version the
 * row was written for: a client whose tour is newer shows it again.
 *
 * No foreign key to `users`: on a local desktop install nobody signed in to,
 * the caller is the synthetic `local` owner, which has no users row.
 */
export const USER_TOUR_STATE_SCHEMA = `
  CREATE TABLE IF NOT EXISTS user_tour_state (
    user_id              TEXT NOT NULL,
    tour_id              TEXT NOT NULL,
    status               TEXT NOT NULL CHECK(status IN ('completed','dismissed')),
    version              INTEGER NOT NULL DEFAULT 1,
    completed_parts_json TEXT NOT NULL DEFAULT '[]',
    updated_at           TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (user_id, tour_id)
  );
`;
