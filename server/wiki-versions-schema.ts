import type Database from 'better-sqlite3';

/** Earlier versions kept per wiki page. The oldest go first. */
export const WIKI_VERSIONS_KEPT = 50;

/**
 * Version history of wiki pages. A trigger writes it, so every update keeps the
 * text it replaced, whichever code runs the UPDATE. Deleting a page deletes its
 * history.
 */
export function ensureWikiVersionsSchema(db: Database.Database): void {
  const columns = db.prepare('PRAGMA table_info(wiki_pages)').all() as { name: string }[];
  if (!columns.some((c) => c.name === 'version')) {
    db.exec('ALTER TABLE wiki_pages ADD COLUMN version INTEGER NOT NULL DEFAULT 1');
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS wiki_page_versions (
      page_id TEXT NOT NULL REFERENCES wiki_pages(id) ON DELETE CASCADE,
      version INTEGER NOT NULL,
      title TEXT NOT NULL,
      slug TEXT NOT NULL,
      content TEXT NOT NULL,
      category TEXT NOT NULL,
      saved_by TEXT NOT NULL,
      saved_at TEXT NOT NULL,
      PRIMARY KEY (page_id, version)
    );
    DROP TRIGGER IF EXISTS trg_wiki_pages_keep_version;
    CREATE TRIGGER trg_wiki_pages_keep_version
    AFTER UPDATE OF title, slug, content, category ON wiki_pages
    WHEN OLD.title IS NOT NEW.title OR OLD.slug IS NOT NEW.slug
      OR OLD.content IS NOT NEW.content OR OLD.category IS NOT NEW.category
    BEGIN
      INSERT OR REPLACE INTO wiki_page_versions
        (page_id, version, title, slug, content, category, saved_by, saved_at)
      VALUES (OLD.id, OLD.version, OLD.title, OLD.slug, OLD.content, OLD.category,
              OLD.updated_by, OLD.updated_at);
      UPDATE wiki_pages SET version = OLD.version + 1 WHERE id = NEW.id;
      DELETE FROM wiki_page_versions
      WHERE page_id = OLD.id AND version <= OLD.version - ${WIKI_VERSIONS_KEPT};
    END;
  `);
}
