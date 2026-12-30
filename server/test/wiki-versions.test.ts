/**
 * Wiki page history: a save keeps the text it replaces, refuses to replace a
 * version it was not based on, and never blanks a page.
 */
import type supertest from 'supertest';
import { getDb } from '../db.js';
import { WIKI_VERSIONS_KEPT, ensureWikiVersionsSchema } from '../wiki-versions-schema.js';
import { createPage, listPageVersions, searchPages, updatePage } from '../wiki.js';
import { createAgent, createProject, createSession, getRequest } from './helpers.js';

interface Page {
  id: string;
  slug: string;
  title: string;
  content: string;
  category: string;
  version: number;
}

let request: supertest.Agent;
let projectId: string;
let n = 0;

beforeAll(async () => {
  request = await getRequest();
  projectId = ((await createProject()) as { id: string }).id;
});

const url = (slug: string, rest = '') => `/api/projects/${projectId}/wiki/${slug}${rest}`;

async function newPage(content = 'first'): Promise<Page> {
  const res = await request
    .post(`/api/projects/${projectId}/wiki`)
    .send({ title: `Versions ${++n}`, content, updatedBy: 'ana' })
    .expect(201);
  return res.body as Page;
}

const read = async (slug: string) => (await request.get(url(slug)).expect(200)).body as Page;

describe('saving with a base version', () => {
  it('refuses a save based on an older version and changes nothing', async () => {
    const page = await newPage();
    expect(page.version).toBe(1);
    await request
      .put(url(page.slug))
      .send({ content: 'second', updatedBy: 'ben', baseVersion: 1 })
      .expect(200);

    const res = await request
      .put(url(page.slug))
      .send({ content: 'my stale copy', updatedBy: 'ana', baseVersion: 1 })
      .expect(409);

    expect(res.body).toMatchObject({
      code: 'version_conflict',
      baseVersion: 1,
      currentVersion: 2,
      updated_by: 'ben',
    });
    expect((res.body as { error: string }).error).toMatch(/changed since version 1.*saved by ben/);
    expect(await read(page.slug)).toMatchObject({ content: 'second', version: 2 });
  });

  it('accepts a save without a version, and keeps what it replaced', async () => {
    const page = await newPage();
    const res = await request.put(url(page.slug)).send({ content: 'second' }).expect(200);
    expect(res.body).toMatchObject({ content: 'second', version: 2 });
    const old = await request.get(url(page.slug, '/versions/1')).expect(200);
    expect(old.body).toMatchObject({ content: 'first', saved_by: 'ana', current: false });
  });

  it('adds no version for a save that changes nothing', async () => {
    const page = await newPage();
    const res = await request
      .put(url(page.slug))
      .send({ content: 'first', updatedBy: 'ben' })
      .expect(200);
    expect(res.body).toMatchObject({ version: 1, updatedBy: 'ana' });
  });
});

describe('blank content', () => {
  it.each(['', '   \n\t\n', '﻿\n'])('is refused on update (%j)', async (content) => {
    const page = await newPage();
    const res = await request.put(url(page.slug)).send({ content }).expect(400);
    expect((res.body as { error: string }).error).toMatch(/blank/);
    expect(await read(page.slug)).toMatchObject({ content: 'first', version: 1 });
  });

  it('is refused on create when left out, and no page is made', async () => {
    const res = await request
      .post(`/api/projects/${projectId}/wiki`)
      .send({ title: 'No content' })
      .expect(400);
    expect((res.body as { error: string }).error).toMatch(/content is required/i);
    await request.get(url('no-content')).expect(404);
  });

  it('is refused for direct callers', () => {
    expect(() => createPage(projectId, { title: 'Direct blank', content: '\n' })).toThrow(/blank/);
  });

  it('is refused on create', async () => {
    const res = await request
      .post(`/api/projects/${projectId}/wiki`)
      .send({ title: 'Blank page', content: ' ' })
      .expect(400);
    expect((res.body as { error: string }).error).toMatch(/blank/);
  });
});

describe('versions', () => {
  it('lists them newest first with who saved each and when', async () => {
    const page = await newPage();
    await request.put(url(page.slug)).send({ content: 'second', updatedBy: 'ben' }).expect(200);
    const res = await request.get(url(page.slug, '/versions')).expect(200);
    expect(res.body).toMatchObject({
      slug: page.slug,
      currentVersion: 2,
      keptVersions: WIKI_VERSIONS_KEPT,
      versions: [
        { version: 2, saved_by: 'ben', current: true, content_length: 6 },
        { version: 1, saved_by: 'ana', current: false, content_length: 5 },
      ],
    });
    const { versions } = res.body as { versions: Record<string, unknown>[] };
    expect(versions[1]!.saved_at).toBeTruthy();
    expect(versions[0]).not.toHaveProperty('content');
  });

  it('restores one as a new version, so the replaced text is kept too', async () => {
    const page = await newPage();
    await request.put(url(page.slug)).send({ content: 'wrong text', category: 'conventions' });
    const res = await request
      .post(url(page.slug, '/versions/1/restore'))
      .send({ updatedBy: 'cat' })
      .expect(200);
    expect(res.body).toMatchObject({
      content: 'first',
      category: 'general',
      version: 3,
      updatedBy: 'cat',
    });
    const replaced = await request.get(url(page.slug, '/versions/2')).expect(200);
    expect(replaced.body).toMatchObject({ content: 'wrong text' });
    expect(searchPages(projectId, 'wrong').map((p) => p.slug)).not.toContain(page.slug);
  });

  it('restores without a body, and refuses a restore based on an older version', async () => {
    const page = await newPage();
    await request.put(url(page.slug)).send({ content: 'second' }).expect(200);
    const refused = await request
      .post(url(page.slug, '/versions/1/restore'))
      .send({ baseVersion: 1 })
      .expect(409);
    expect((refused.body as { code: string }).code).toBe('version_conflict');
    await request.post(url(page.slug, '/versions/1/restore')).expect(200);
  });

  it('answers 404 for a missing page or version and 400 for a bad number', async () => {
    const page = await newPage();
    await request.get(url('no-such-page', '/versions')).expect(404);
    await request.get(url(page.slug, '/versions/9')).expect(404);
    await request.post(url(page.slug, '/versions/9/restore')).send({}).expect(404);
    await request.get(url(page.slug, '/versions/latest')).expect(400);
  });

  it('keeps the history, the creation date and the search entry through a rename', async () => {
    const page = await newPage('quokkafirst');
    const before = (await read(page.slug)) as Page & { created_at: string };
    const renamed = (
      await request
        .put(url(page.slug))
        .send({ title: `Renamed ${n}` })
        .expect(200)
    ).body as Page;
    expect(renamed.slug).not.toBe(page.slug);
    expect(await read(renamed.slug)).toMatchObject({ id: page.id, created_at: before.created_at });
    expect(searchPages(projectId, 'quokkafirst').map((p) => p.slug)).toEqual([renamed.slug]);
    const back = await request.post(url(renamed.slug, '/versions/1/restore')).send({}).expect(200);
    expect(back.body).toMatchObject({ slug: page.slug, title: page.title });
  });

  it(`keeps the latest ${WIKI_VERSIONS_KEPT} earlier versions`, async () => {
    const page = await newPage();
    for (let i = 0; i < WIKI_VERSIONS_KEPT + 5; i++) {
      updatePage(projectId, page.slug, { content: `edit ${i}` });
    }
    const versions = listPageVersions(projectId, page.slug)!;
    expect(versions).toHaveLength(WIKI_VERSIONS_KEPT + 1);
    expect(versions.at(-1)!.version).toBe(6);
  });

  it('keeps a version for writes that do not go through updatePage', async () => {
    const page = await newPage();
    getDb().prepare("UPDATE wiki_pages SET content = 'direct' WHERE id = ?").run(page.id);
    expect((await read(page.slug)).version).toBe(2);
    expect(listPageVersions(projectId, page.slug)).toHaveLength(2);
  });

  it('goes with the page', async () => {
    const page = await newPage();
    await request.put(url(page.slug)).send({ content: 'second' }).expect(200);
    await request.delete(url(page.slug)).expect(200);
    const left = getDb()
      .prepare('SELECT COUNT(*) FROM wiki_page_versions WHERE page_id = ?')
      .pluck()
      .get(page.id);
    expect(left).toBe(0);
  });

  it('can be set up again on a database that has them', async () => {
    const page = await newPage();
    await request.put(url(page.slug)).send({ content: 'second' }).expect(200);
    ensureWikiVersionsSchema(getDb());
    expect(listPageVersions(projectId, page.slug)).toHaveLength(2);
  });
});

describe('who saved it', () => {
  it("is the calling session's agent when the caller does not say", async () => {
    const agent = (await createAgent({ projectId })) as { id: string };
    const session = (await createSession({ agentId: agent.id })) as { id: string };
    const page = await newPage();
    const res = await request
      .put(url(page.slug))
      .set('X-Agent-Hub-Session-Id', session.id)
      .send({ content: 'from a session' })
      .expect(200);
    expect((res.body as { updatedBy: string }).updatedBy).toBe(agent.id);
  });
});
