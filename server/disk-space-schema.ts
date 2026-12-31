/**
 * Table in orgs.db behind the disk space notifications. Leaf module so `orgs.ts`
 * can apply it.
 *
 * One row per disk and level, open until `resolved_at`. `title` and `body` are kept
 * so an admin who could not be reached at first gets the same text later.
 * `settled_users` is a JSON array of the admins who need no other try;
 * `notified_at` is set once that is all of them. Times are epoch ms.
 */
export const DISK_SPACE_SCHEMA = `
  CREATE TABLE IF NOT EXISTS disk_space_alerts (
    disk          TEXT NOT NULL,
    level         TEXT NOT NULL CHECK(level IN ('warning','critical')),
    source_key    TEXT NOT NULL,
    title         TEXT NOT NULL,
    body          TEXT NOT NULL,
    raised_at     INTEGER NOT NULL,
    notified_at   INTEGER,
    resolved_at   INTEGER,
    settled_users TEXT NOT NULL DEFAULT '[]',
    PRIMARY KEY (disk, level)
  );
`;
