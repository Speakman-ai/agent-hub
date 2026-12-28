import { describe, it, expect } from 'vitest';
import { getStmts } from './db.js';

/**
 * Regression coverage for the RAG hot path: `WHERE model = ?` in the embedding
 * load statement keeps stale-model BLOBs out of JS.
 */
describe('RAG retrieval hot-path', () => {
  it('loads wiki embeddings with a SQL model predicate, not a post-scan JS filter', () => {
    const sql = getStmts().getWikiEmbeddingsByProject.source;
    expect(sql).toMatch(/WHERE\s+project_id\s*=\s*\?\s+AND\s+model\s*=\s*\?/i);
    expect(sql).not.toMatch(/WHERE\s+project_id\s*=\s*\?\s*$/i);
  });
});
