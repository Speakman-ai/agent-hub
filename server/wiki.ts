import { db, stmts } from './db.js';
import crypto from 'crypto';
import type Database from 'better-sqlite3';
import type { WikiPageRow, WikiPageVersionRow, Stmts } from './types.js';
import { scheduleEmbedPage, deletePageEmbeddings } from './wiki-embeddings.js';

const CATEGORIES = [
  'general',
  'api-docs',
  'architecture',
  'conventions',
  'test-patterns',
  'troubleshooting',
  'onboarding',
  'documents',
] as const;

type WikiCategory = (typeof CATEGORIES)[number];

interface CreatePageOptions {
  title: string;
  content: string;
  category?: string;
  updatedBy?: string;
}

interface UpdatePageOptions {
  title?: string;
  content?: string;
  category?: string;
  updatedBy?: string;
  /** The version the change was made to. A page that has moved on refuses the save. */
  baseVersion?: number;
}

interface CreatedPage {
  id: string;
  slug: string;
  title: string;
  content: string;
  category: string;
  updatedBy: string;
  version: number;
}

interface WikiSearchResult extends Omit<WikiPageRow, 'content'> {
  snippet?: string;
  rank?: number;
}

/**
 * A page generated from an uploaded wiki file. Its title and content are
 * rendered from the `wiki_files` row, so direct edits would be silently
 * overwritten on the next move or re-upload; every page writer refuses them.
 */
export interface WikiPageSourceFile {
  id: string;
  path: string;
}

export class FileBackedPageError extends Error {
  readonly sourceFile: WikiPageSourceFile;
  constructor(slug: string, sourceFile: WikiPageSourceFile) {
    super(
      `Page "${slug}" is generated from the uploaded file "${sourceFile.path}" and cannot be edited. Re-upload the file to change its text.`,
    );
    this.name = 'FileBackedPageError';
    this.sourceFile = sourceFile;
  }
}

/** The page changed after the version a save was based on. */
export class WikiVersionConflictError extends Error {
  readonly current: Pick<WikiPageRow, 'version' | 'updated_by' | 'updated_at'>;
  constructor(page: WikiPageRow, baseVersion: number) {
    super(
      `Page "${page.slug}" changed since version ${baseVersion}, which this save is based on. It is now at version ${page.version}, saved by ${page.updated_by} at ${page.updated_at} UTC. Nothing was saved. Read the page again and apply the change to its current text.`,
    );
    this.name = 'WikiVersionConflictError';
    this.current = {
      version: page.version,
      updated_by: page.updated_by,
      updated_at: page.updated_at,
    };
  }
}

export const BLANK_WIKI_CONTENT_MESSAGE =
  'Page content is blank. Nothing was saved. To remove a page, delete it.';

export class BlankWikiContentError extends Error {
  constructor() {
    super(BLANK_WIKI_CONTENT_MESSAGE);
    this.name = 'BlankWikiContentError';
  }
}

/** The uploaded file a page is generated from, or null for a normal page. */
export function getPageSourceFile(pageId: string): WikiPageSourceFile | null {
  try {
    const row = (db as Database.Database)
      .prepare('SELECT id, folder, filename FROM wiki_files WHERE page_id = ?')
      .get(pageId) as { id: string; folder: string; filename: string } | undefined;
    if (!row) return null;
    return { id: row.id, path: row.folder ? `${row.folder}/${row.filename}` : row.filename };
  } catch {
    return null; // wiki_files absent in narrow test schemas
  }
}

function slugify(title: string): string {
  return title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
}

export function listPages(projectId: string): WikiPageRow[] {
  return (stmts as Stmts).getWikiPages.all(projectId) as WikiPageRow[];
}

export function getPage(projectId: string, slug: string): WikiPageRow | null {
  return ((stmts as Stmts).getWikiPage.get(projectId, slug) as WikiPageRow | undefined) || null;
}

/**
 * Re-sync the `wiki_pages_fts` FTS5 index for a single wiki page. Idempotent:
 * deletes any prior FTS row for the page's rowid and inserts a fresh one.
 *
 * The FTS index is maintained out-of-band (no triggers — see `db.ts` where
 * the table is created with `content_rowid='rowid'` but no `INSERT/UPDATE`
 * triggers on `wiki_pages`). `createPage` / `updatePage` keep it in sync
 * inline, but the project-import path writes directly to `stmts.createWikiPage`
 * for batching reasons. That import path calls this helper to keep imported
 * pages searchable from the moment they land — otherwise FTS search returns
 * zero hits until the page is edited through the normal CRUD path.
 *
 * Failures are swallowed (logged via console.warn) so a malformed FTS table
 * on an older deploy never aborts the calling write — the row is already in
 * `wiki_pages` either way, and re-syncing on any subsequent edit recovers it.
 */
export function syncWikiPageFts(
  pageId: string,
  title: string,
  content: string,
  slug: string,
  projectId: string,
): void {
  try {
    const rowResult = (db as Database.Database)
      .prepare('SELECT rowid FROM wiki_pages WHERE id = ?')
      .get(pageId) as { rowid: number } | undefined;
    if (!rowResult?.rowid) return;
    (db as Database.Database)
      .prepare('DELETE FROM wiki_pages_fts WHERE rowid = ?')
      .run(rowResult.rowid);
    (db as Database.Database)
      .prepare(
        'INSERT INTO wiki_pages_fts (rowid, title, content, slug, project_id) VALUES (?, ?, ?, ?, ?)',
      )
      .run(rowResult.rowid, title, content, slug, projectId);
  } catch (e: unknown) {
    console.warn(`[wiki] FTS sync for page ${pageId} failed:`, (e as Error).message);
  }
}

export function createPage(
  projectId: string,
  { title, content, category = 'general', updatedBy = 'user' }: CreatePageOptions,
): CreatedPage {
  if (!content.trim()) throw new BlankWikiContentError();
  const id = crypto.randomUUID();
  const slug = slugify(title);

  const existing = (stmts as Stmts).getWikiPage.get(projectId, slug) as WikiPageRow | undefined;
  if (existing) {
    throw new Error(`A page with slug "${slug}" already exists in this project`);
  }

  (stmts as Stmts).createWikiPage.run(id, projectId, title, slug, content, category, updatedBy);

  try {
    (db as Database.Database)
      .prepare(
        'INSERT INTO wiki_pages_fts (rowid, title, content, slug, project_id) VALUES ((SELECT rowid FROM wiki_pages WHERE id = ?), ?, ?, ?, ?)',
      )
      .run(id, title, content, slug, projectId);
  } catch {
    /* FTS table might not exist yet */
  }

  scheduleEmbedPage(projectId, { id });

  return { id, slug, title, content, category, updatedBy, version: 1 };
}

/**
 * Create or overwrite a page whose slug is derived from `title`. Idempotent:
 * a second call with the same title updates content in place instead of
 * throwing a slug collision.
 */
export function upsertPage(
  projectId: string,
  { title, content, category = 'general', updatedBy = 'user' }: CreatePageOptions,
): CreatedPage {
  const slug = slugify(title);
  const existing = getPage(projectId, slug);
  if (existing) {
    return updatePage(projectId, slug, { title, content, category, updatedBy });
  }
  return createPage(projectId, { title, content, category, updatedBy });
}

export function updatePage(
  projectId: string,
  slug: string,
  { title, content, category, updatedBy = 'user', baseVersion }: UpdatePageOptions,
): CreatedPage {
  const existing = (stmts as Stmts).getWikiPage.get(projectId, slug) as WikiPageRow | undefined;
  if (!existing) throw new Error(`Page "${slug}" not found`);
  const sourceFile = getPageSourceFile(existing.id);
  if (sourceFile) throw new FileBackedPageError(slug, sourceFile);
  if (baseVersion !== undefined && baseVersion !== existing.version) {
    throw new WikiVersionConflictError(existing, baseVersion);
  }
  if (content !== undefined && !content.trim()) throw new BlankWikiContentError();

  const newTitle = title ?? existing.title;
  const newContent = content ?? existing.content;
  const newCategory = category ?? existing.category;
  const newSlug = title ? slugify(title) : slug;

  if (newSlug !== slug) {
    const conflict = (stmts as Stmts).getWikiPage.get(projectId, newSlug) as
      | WikiPageRow
      | undefined;
    if (conflict) throw new Error(`A page with slug "${newSlug}" already exists`);
  }

  const unchanged =
    newTitle === existing.title &&
    newContent === existing.content &&
    newCategory === existing.category &&
    newSlug === slug;
  // Writing nothing keeps the page's version credited to whoever saved it.
  if (unchanged) return toCreatedPage(existing);

  // One UPDATE, also for a rename: the page keeps its row, and with it its history.
  (db as Database.Database)
    .prepare(
      `UPDATE wiki_pages SET title = ?, slug = ?, content = ?, category = ?, updated_by = ?,
         updated_at = datetime('now') WHERE id = ?`,
    )
    .run(newTitle, newSlug, newContent, newCategory, updatedBy, existing.id);
  syncWikiPageFts(existing.id, newTitle, newContent, newSlug, projectId);

  // Re-embed only if title or content changed — category/slug-only updates
  // don't affect semantic content.
  if (title !== undefined || content !== undefined) {
    scheduleEmbedPage(projectId, { id: existing.id });
  }

  return toCreatedPage((stmts as Stmts).getWikiPageById.get(existing.id) as WikiPageRow);
}

function toCreatedPage(row: WikiPageRow): CreatedPage {
  const { id, slug, title, content, category, version } = row;
  return { id, slug, title, content, category, updatedBy: row.updated_by, version };
}

export type WikiVersion = Omit<WikiPageVersionRow, 'page_id'> & {
  /** Whether this is the page's text now. */
  current: boolean;
};

export type WikiVersionSummary = Omit<WikiVersion, 'content'> & { content_length: number };

function currentVersion(page: WikiPageRow): WikiVersion {
  const { version, title, slug, content, category } = page;
  return {
    version,
    title,
    slug,
    content,
    category,
    saved_by: page.updated_by,
    saved_at: page.updated_at,
    current: true,
  };
}

/** The page's versions, newest first, starting with the current one. Null when there is no page. */
export function listPageVersions(projectId: string, slug: string): WikiVersionSummary[] | null {
  const page = getPage(projectId, slug);
  if (!page) return null;
  const { content, ...current } = currentVersion(page);
  const earlier = (db as Database.Database)
    .prepare(
      `SELECT version, title, slug, category, saved_by, saved_at, length(content) AS content_length
       FROM wiki_page_versions WHERE page_id = ? ORDER BY version DESC`,
    )
    .all(page.id) as Omit<WikiVersionSummary, 'current'>[];
  return [
    { ...current, content_length: content.length },
    ...earlier.map((v) => ({ ...v, current: false })),
  ];
}

/** One version with its text, or null when it does not exist or is no longer kept. */
export function getPageVersion(
  projectId: string,
  slug: string,
  version: number,
): WikiVersion | null {
  const page = getPage(projectId, slug);
  if (!page) return null;
  if (version === page.version) return currentVersion(page);
  const row = (db as Database.Database)
    .prepare(
      `SELECT version, title, slug, content, category, saved_by, saved_at
       FROM wiki_page_versions WHERE page_id = ? AND version = ?`,
    )
    .get(page.id, version) as Omit<WikiVersion, 'current'> | undefined;
  return row ? { ...row, current: false } : null;
}

/**
 * Save an earlier version's title, text and category as a new version, so the text
 * it replaces is kept too. Null when that version is not there.
 */
export function restorePageVersion(
  projectId: string,
  slug: string,
  version: number,
  opts: Pick<UpdatePageOptions, 'updatedBy' | 'baseVersion'> = {},
): CreatedPage | null {
  const wanted = getPageVersion(projectId, slug, version);
  if (!wanted) return null;
  return updatePage(projectId, slug, {
    // A slug can differ from its title (imports), so an unchanged title is not sent.
    title: wanted.title === getPage(projectId, slug)?.title ? undefined : wanted.title,
    content: wanted.content,
    category: wanted.category,
    ...opts,
  });
}

export function deletePage(projectId: string, slug: string): boolean {
  const existing = (stmts as Stmts).getWikiPage.get(projectId, slug) as WikiPageRow | undefined;
  if (!existing) return false;

  try {
    const rowResult = (db as Database.Database)
      .prepare('SELECT rowid FROM wiki_pages WHERE id = ?')
      .get(existing.id) as { rowid: number } | undefined;
    if (rowResult?.rowid) {
      (db as Database.Database)
        .prepare('DELETE FROM wiki_pages_fts WHERE rowid = ?')
        .run(rowResult.rowid);
    }
  } catch {
    /* skip */
  }

  try {
    deletePageEmbeddings(existing.id);
  } catch {
    /* skip */
  }

  // An uploaded file whose page is deleted by hand stays downloadable but is
  // no longer indexed; re-uploading it recreates the page.
  try {
    (db as Database.Database)
      .prepare('UPDATE wiki_files SET page_id = NULL WHERE page_id = ?')
      .run(existing.id);
  } catch {
    /* wiki_files may not exist in narrow test schemas */
  }

  (stmts as Stmts).deleteWikiPage.run(projectId, slug);
  return true;
}

export function searchPages(projectId: string, query: string, limit = 10): WikiSearchResult[] {
  if (!query || !query.trim()) return listPages(projectId);

  try {
    const results = (db as Database.Database)
      .prepare(
        `
      SELECT wp.id, wp.project_id, wp.title, wp.slug, wp.category, wp.updated_by,
             wp.created_at, wp.updated_at,
             snippet(wiki_pages_fts, 1, '<mark>', '</mark>', '...', 40) as snippet,
             rank
      FROM wiki_pages_fts fts
      JOIN wiki_pages wp ON wp.rowid = fts.rowid
      WHERE wiki_pages_fts MATCH ? AND wp.project_id = ?
      ORDER BY rank
      LIMIT ?
    `,
      )
      .all(query, projectId, limit) as WikiSearchResult[];
    return results;
  } catch {
    const results = (db as Database.Database)
      .prepare(
        `
      SELECT id, project_id, title, slug, category, updated_by, created_at, updated_at
      FROM wiki_pages
      WHERE project_id = ? AND (title LIKE ? OR content LIKE ?)
      ORDER BY updated_at DESC
      LIMIT ?
    `,
      )
      .all(projectId, `%${query}%`, `%${query}%`, limit) as WikiSearchResult[];
    return results;
  }
}

/**
 * Cap on how many wiki page titles we paste into the enriched system prompt.
 *
 * Before this cap, `getWikiContext` listed every page (148+ on mature
 * projects) every turn, costing 12 to 20 KB of metadata for a list the
 * agent rarely scans linearly. The `wiki_search` skill (and the
 * `<agenthub:react>` `wiki` action) cover the long tail on demand, so the
 * prompt only needs the most-recent slice to keep "what's new" awareness.
 *
 * Lowered from 25 to 10 in the May 2026 prompt-trim audit: at 25 the
 * listing still cost ~3 KB/turn for a 148-page wiki, and operationally
 * the agent uses `wiki_search` rather than scanning the inline list, so
 * the trim is neutral for retrieval and saves ~1.8 KB/turn.
 *
 * Exported so tests pin the constant.
 */
export const WIKI_CONTEXT_PAGE_CAP = 10;

type WikiContextPage = Pick<WikiPageRow, 'title' | 'category' | 'updated_at'>;

/**
 * Formatter for the wiki context block. Split out from
 * `getWikiContext` so formatting does not boot the SQLite statements
 * registry.
 *
 * Pages are expected to arrive sorted most-recent-first (matches
 * `getWikiPages`). When the list exceeds `cap`, only the top `cap`
 * entries are rendered and a single trailing line points at
 * `wiki_search` for the remainder.
 */
export function formatWikiContext(pages: WikiContextPage[], cap = WIKI_CONTEXT_PAGE_CAP): string {
  if (pages.length === 0) return '';
  const total = pages.length;
  const safeCap = Math.max(0, Math.floor(cap));
  const visible = safeCap > 0 ? pages.slice(0, safeCap) : [];
  const lines = visible.map((p) => `- **${p.title}** (${p.category}) — updated ${p.updated_at}`);
  const hiddenCount = total - visible.length;
  const header =
    hiddenCount > 0
      ? `## Project Wiki (${total} pages; ${visible.length} most-recent shown)\nUse the \`wiki_search\` skill (or the \`<agenthub:react>\` \`wiki\` action) to retrieve any of the remaining ${hiddenCount} pages on demand.`
      : `## Project Wiki (${total} pages)\nUse the \`wiki_search\` skill to query relevant pages.`;
  return lines.length > 0 ? `${header}\n${lines.join('\n')}` : header;
}

export function getWikiContext(projectId: string): string {
  const pages = listPages(projectId);
  return formatWikiContext(pages);
}

export { CATEGORIES };
