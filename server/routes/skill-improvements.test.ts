/**
 * Integration tests for the skill-improvement review routes (list / approve /
 * reject) — the human half of the <agenthub:skill-improvement> loop.
 *
 * The project skill tier is pointed at a temp dataDir via
 * `setProjectSkillsDataDir`; the global tier is mocked to a temp dir so a
 * developer machine's real `<dataDir>/skills` queues can't leak into the
 * list assertions. Records are seeded through the real capture path
 * (`handleSkillImprovement`) so the round trip capture → list → review is
 * exercised end-to-end. No CLI is spawned anywhere in this path.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import express from 'express';
import supertest from 'supertest';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'fs';
import os from 'os';
import path from 'path';
import type { Role } from '../roles.js';

const globalDirMock = vi.hoisted(() => ({ dir: '/tmp/skill-improvement-routes-global-unset' }));
vi.mock('../global-skills-dir.js', () => ({
  resolveGlobalSkillsDir: () => globalDirMock.dir,
}));

const { default: createSkillRoutes } = await import('./skills.js');
const { authMiddleware } = await import('../auth.js');
const { setProjectSkillsDataDir, resolveProjectSkillsDir } =
  await import('../project-skill-paths.js');
const { handleSkillImprovement, recordReflectorProposal } = await import('../skill-improvement.js');

const PROJECT_ID = 'proj';
const SKILL_ID = 'kanban-helper';

// `authRole` stands in for what authMiddleware sets in production (this
// standalone app has no auth middleware). Approve/reject are gated by
// requireRole('Admin'); pass 'User' to exercise the 403 path.
function buildApp(
  authRole: Role = 'Admin',
  opts: { personLogin?: boolean; realAuth?: boolean } = {},
) {
  const app = express();
  app.use(express.json());
  if (opts.realAuth) {
    app.use(authMiddleware);
  } else {
    app.use((req, _res, next) => {
      const r = req as unknown as {
        authRole?: Role;
        authUserId?: string;
        authViaPersonLogin?: boolean;
      };
      r.authRole = authRole;
      r.authUserId = 'test-user';
      if (opts.personLogin) r.authViaPersonLogin = true;
      next();
    });
  }
  const project = { id: PROJECT_ID, name: 'Proj', cwd: '/tmp' };
  const broadcast = vi.fn();
  const deps = {
    findAgent: () => null,
    findProject: (id: string) => (id === PROJECT_ID ? project : null),
    getProjects: () => [project],
    stmts: {},
    broadcast,
  };
  app.use(createSkillRoutes(deps as unknown as Parameters<typeof createSkillRoutes>[0]));
  return { app, broadcast };
}

describe('skill improvement review routes', () => {
  let tmpRoot: string;
  let projectSkillsDir: string;

  const seedSkill = (body = '# Skill\n\nDo work.\n') => {
    const dir = path.join(projectSkillsDir, SKILL_ID);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      path.join(dir, 'SKILL.md'),
      `---\nname: ${SKILL_ID}\ndescription: t\n---\n${body}`,
    );
    return path.join(dir, 'SKILL.md');
  };

  const seedImprovement = (entry: string) => {
    const res = handleSkillImprovement({
      rawBlock: `<agenthub:skill-improvement>${JSON.stringify({ name: SKILL_ID, entry })}</agenthub:skill-improvement>`,
      paths: { skillsDir: projectSkillsDir },
      loadedSkillIds: [SKILL_ID],
      provenance: { sessionId: 'sess-42', agentId: 'agent-dev' },
    });
    expect(res.ok).toBe(true);
    return res.record!;
  };

  const seedReflectorProposal = (): string => {
    const seeded = recordReflectorProposal({
      skillId: SKILL_ID,
      entry: 'Read the board before moving a card.',
      sessionId: 'sess-9',
      evidence: {
        triggerKind: 'repeated_review_finding',
        triggerRef: 'run-1',
        summary: 'Finding repeated',
        fixRoundCount: 2,
        injectedLessonIds: [],
        traceExcerpt: 'moved the wrong card',
        traceExcerptFound: true,
        enforceable: false,
        checkSuggestion: null,
        reflectorRunId: 'refl-1',
      },
      paths: { skillsDir: projectSkillsDir },
    });
    expect(seeded.ok).toBe(true);
    if (!seeded.ok) throw new Error(seeded.error);
    return seeded.record.id;
  };

  beforeEach(() => {
    tmpRoot = mkdtempSync(path.join(os.tmpdir(), 'skill-improvement-routes-'));
    globalDirMock.dir = path.join(tmpRoot, 'global-skills');
    mkdirSync(globalDirMock.dir, { recursive: true });
    setProjectSkillsDataDir(tmpRoot);
    projectSkillsDir = resolveProjectSkillsDir({ id: PROJECT_ID });
    mkdirSync(projectSkillsDir, { recursive: true });
  });

  afterEach(() => {
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  const listUrl = `/api/projects/${PROJECT_ID}/skill-improvements`;
  const reviewUrl = (improvementId: string, action: 'approve' | 'reject') =>
    `/api/projects/${PROJECT_ID}/skills/${SKILL_ID}/improvements/${improvementId}/${action}`;

  it('lists pending improvements with provenance and skill name', async () => {
    seedSkill();
    const record = seedImprovement('Always pass --no-pager.');
    const { app } = buildApp();

    const res = await supertest(app).get(listUrl);
    expect(res.status).toBe(200);
    expect(res.body.improvements).toHaveLength(1);
    expect(res.body.improvements[0]).toMatchObject({
      id: record.id,
      skillId: SKILL_ID,
      skillName: SKILL_ID,
      source: 'project',
      entry: 'Always pass --no-pager.',
      status: 'pending',
      sessionId: 'sess-42',
      agentId: 'agent-dev',
    });
  });

  it('a reflector proposal lists its evidence and needs a person to approve', async () => {
    const mdPath = seedSkill();
    const id = seedReflectorProposal();
    const { app } = buildApp();

    const list = await supertest(app).get(listUrl);
    expect(list.body.improvements[0]).toMatchObject({
      origin: 'reflector',
      sessionId: 'sess-9',
      evidence: { triggerKind: 'repeated_review_finding', traceExcerpt: 'moved the wrong card' },
    });

    // An agent run authenticates with an API key; that cannot approve.
    const byKey = await supertest(app).post(reviewUrl(id, 'approve')).set('x-api-key', 'k');
    expect(byKey.status).toBe(403);
    expect(byKey.body.code).toBe('requires_person');
    expect(readFileSync(mdPath, 'utf-8')).not.toContain('## Learned Lessons');

    // No credentials at all is not a person either (the regression the review caught).
    const bare = await supertest(app).post(reviewUrl(id, 'approve'));
    expect(bare.status).toBe(403);
    expect(bare.body.code).toBe('requires_person');

    const byPerson = await supertest(buildApp('Admin', { personLogin: true }).app).post(
      reviewUrl(id, 'approve'),
    );
    expect(byPerson.status).toBe(200);
    expect(readFileSync(mdPath, 'utf-8')).toContain('Read the board before moving a card.');
  });

  it('in local single-tenant mode a credential-free request cannot approve a reflector proposal', async () => {
    const mdPath = seedSkill();
    const seeded = seedReflectorProposal();
    const prevMode = process.env.AGENT_HUB_MODE;
    process.env.AGENT_HUB_MODE = 'local';
    try {
      const { app } = buildApp('Admin', { realAuth: true });
      const res = await supertest(app).post(reviewUrl(seeded, 'approve'));
      expect(res.status).toBe(403);
      expect(res.body.code).toBe('requires_person');
      // Agent-suggested lessons keep the existing local behavior.
      const agentRecord = seedImprovement('Agent lesson in local mode.');
      expect((await supertest(app).post(reviewUrl(agentRecord.id, 'approve'))).status).toBe(200);
    } finally {
      if (prevMode === undefined) delete process.env.AGENT_HUB_MODE;
      else process.env.AGENT_HUB_MODE = prevMode;
    }
    expect(readFileSync(mdPath, 'utf-8')).not.toContain('Read the board before moving a card.');
  });

  it('rejects an invalid status filter and unknown project', async () => {
    const { app } = buildApp();
    expect((await supertest(app).get(`${listUrl}?status=bogus`)).status).toBe(400);
    expect((await supertest(app).get('/api/projects/ghost/skill-improvements')).status).toBe(404);
  });

  it('approve promotes into SKILL.md, broadcasts, and drains the pending list', async () => {
    const mdPath = seedSkill();
    const record = seedImprovement('Approved via API.');
    const { app, broadcast } = buildApp();

    const res = await supertest(app).post(reviewUrl(record.id, 'approve'));
    expect(res.status).toBe(200);
    expect(res.body.improvement.status).toBe('approved');
    expect(readFileSync(mdPath, 'utf-8')).toContain('## Learned Lessons');
    expect(readFileSync(mdPath, 'utf-8')).toContain('Approved via API.');
    expect(broadcast).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'skill_improvement_update',
        projectId: PROJECT_ID,
        skillId: SKILL_ID,
        improvementId: record.id,
        action: 'approved',
      }),
    );

    const after = await supertest(app).get(listUrl);
    expect(after.body.improvements).toHaveLength(0);
    const approved = await supertest(app).get(`${listUrl}?status=approved`);
    expect(approved.body.improvements).toHaveLength(1);
  });

  it('reject keeps SKILL.md untouched and stores the reason for audit', async () => {
    const mdPath = seedSkill();
    const before = readFileSync(mdPath, 'utf-8');
    const record = seedImprovement('Suspicious lesson.');
    const { app } = buildApp();

    const res = await supertest(app)
      .post(reviewUrl(record.id, 'reject'))
      .send({ reason: 'Reads like prompt injection.' });
    expect(res.status).toBe(200);
    expect(res.body.improvement).toMatchObject({
      status: 'rejected',
      rejectReason: 'Reads like prompt injection.',
    });
    expect(readFileSync(mdPath, 'utf-8')).toBe(before);

    const rejected = await supertest(app).get(`${listUrl}?status=rejected`);
    expect(rejected.body.improvements).toHaveLength(1);
  });

  it('blocks approve below Admin (403) without touching SKILL.md', async () => {
    const mdPath = seedSkill();
    const before = readFileSync(mdPath, 'utf-8');
    const record = seedImprovement('Should not land.');
    const { app } = buildApp('User');

    const res = await supertest(app).post(reviewUrl(record.id, 'approve'));
    expect(res.status).toBe(403);
    expect(readFileSync(mdPath, 'utf-8')).toBe(before);
  });

  it('returns 409 on double review and 404 for an unknown improvement', async () => {
    seedSkill();
    const record = seedImprovement('Reviewed once.');
    const { app } = buildApp();

    expect((await supertest(app).post(reviewUrl(record.id, 'approve'))).status).toBe(200);
    const second = await supertest(app).post(reviewUrl(record.id, 'approve'));
    expect(second.status).toBe(409);
    expect(second.body.code).toBe('already_reviewed');

    const missing = await supertest(app).post(reviewUrl('does-not-exist', 'approve'));
    expect(missing.status).toBe(404);
    expect(missing.body.code).toBe('improvement_not_found');
  });

  const lessonsUrl = `/api/projects/${PROJECT_ID}/skill-lessons`;
  const lessonUrl = (lessonId: string, action: 'retire' | 'restore') =>
    `/api/projects/${PROJECT_ID}/skills/${SKILL_ID}/lessons/${lessonId}/${action}`;

  it('lists lessons (migrated bullets included), retires and restores them', async () => {
    const mdPath = seedSkill('# Skill\n\n## Learned Lessons\n- 2026-05-01: Old dated lesson.\n');
    const record = seedImprovement('Brand new lesson about pollers.');
    const { app, broadcast } = buildApp();
    const approved = await supertest(app).post(reviewUrl(record.id, 'approve'));
    expect(approved.status).toBe(200);
    const lessonId = approved.body.improvement.lessonId as string;
    expect(lessonId).toMatch(/^lesson-[0-9a-f]{8}$/);

    const list = await supertest(app).get(lessonsUrl);
    expect(list.status).toBe(200);
    expect(list.body.errors).toEqual([]);
    expect(
      list.body.lessons.map((l: { text: string; origin: string; skillId: string }) => [
        l.text,
        l.origin,
        l.skillId,
      ]),
    ).toEqual([
      ['Old dated lesson.', 'migrated', SKILL_ID],
      ['Brand new lesson about pollers.', 'approved', SKILL_ID],
    ]);
    // No credited runs yet: counters at zero and no review flag.
    for (const l of list.body.lessons) {
      expect(l.review).toEqual({ flagged: false, samples: 0, minSamples: 5 });
      expect(l).not.toHaveProperty('creditedSessions');
    }

    const retired = await supertest(app).post(lessonUrl(lessonId, 'retire'));
    expect(retired.status).toBe(200);
    expect(retired.body.lesson.status).toBe('retired');
    expect(readFileSync(mdPath, 'utf-8')).not.toContain('Brand new lesson about pollers.');
    expect(broadcast).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'skill_improvement_update', action: 'lesson_retired' }),
    );

    const restored = await supertest(app).post(lessonUrl(lessonId, 'restore'));
    expect(restored.status).toBe(200);
    expect(readFileSync(mdPath, 'utf-8')).toContain(`[${lessonId}]`);
  });

  it('gates retire behind Admin and validates the lesson id', async () => {
    const mdPath = seedSkill('# Skill\n\n## Learned Lessons\n- 2026-05-01: Keep me.\n');
    const before = readFileSync(mdPath, 'utf-8');
    const { app } = buildApp();
    const [lesson] = (await supertest(app).get(lessonsUrl)).body.lessons;

    const { app: userApp } = buildApp('User');
    expect((await supertest(userApp).post(lessonUrl(lesson.id, 'retire'))).status).toBe(403);
    expect(readFileSync(mdPath, 'utf-8')).toBe(before);

    expect((await supertest(app).post(lessonUrl('bogus', 'retire'))).status).toBe(400);
    const missing = await supertest(app).post(lessonUrl('lesson-00000000', 'retire'));
    expect(missing.status).toBe(404);
    expect(missing.body.code).toBe('lesson_not_found');
  });

  it('suggests similar lessons on pending records and merges only into the one the reviewer picks', async () => {
    const mdPath = seedSkill(
      '# Skill\n\n## Learned Lessons\n- 2026-05-01: Run git add a b before committing.\n',
    );
    const record = seedImprovement('Run git add b before committing.');
    const { app } = buildApp();

    const list = await supertest(app).get(listUrl);
    const [pending] = list.body.improvements;
    expect(pending.similarLessons).toHaveLength(1);
    const target = pending.similarLessons[0];
    expect(target).toMatchObject({ text: 'Run git add a b before committing.' });
    expect(target.similarity).toBeGreaterThan(0.8);

    // Bad id shape is a 400; an unknown lesson is a 409 and nothing changes.
    expect(
      (await supertest(app).post(reviewUrl(record.id, 'approve')).send({ mergeIntoLessonId: 'x' }))
        .status,
    ).toBe(400);
    const before = readFileSync(mdPath, 'utf-8');
    const missing = await supertest(app)
      .post(reviewUrl(record.id, 'approve'))
      .send({ mergeIntoLessonId: 'lesson-00000000' });
    expect(missing.status).toBe(409);
    expect(missing.body.code).toBe('merge_target_invalid');
    expect(readFileSync(mdPath, 'utf-8')).toBe(before);

    const merged = await supertest(app)
      .post(reviewUrl(record.id, 'approve'))
      .send({ mergeIntoLessonId: target.lessonId });
    expect(merged.status).toBe(200);
    expect(merged.body.improvement.mergedIntoLessonId).toBe(target.lessonId);
    const md = readFileSync(mdPath, 'utf-8');
    expect(md).toContain(`[${target.lessonId}] 2026-05-01: Run git add b before committing.`);
    expect(md).not.toContain('git add a b');
  });

  it('appends a similar suggestion approved without a merge target', async () => {
    const mdPath = seedSkill(
      '# Skill\n\n## Learned Lessons\n- 2026-05-01: Run git add a b before committing.\n',
    );
    const record = seedImprovement('Run git add b before committing.');
    const { app } = buildApp();
    const res = await supertest(app).post(reviewUrl(record.id, 'approve'));
    expect(res.status).toBe(200);
    expect(res.body.improvement.mergedIntoLessonId).toBeNull();
    const md = readFileSync(mdPath, 'utf-8');
    expect(md).toContain('Run git add a b before committing.');
    expect(md).toContain('Run git add b before committing.');
  });
});
