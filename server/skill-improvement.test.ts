import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const skillImprovementMock = vi.hoisted(() => ({
  defaultSkillsDir: '/tmp/skill-improvement-default',
  globalSkillsDir: '/tmp/skill-improvement-global',
}));

vi.mock('./routes/skills.js', () => ({
  get DEFAULT_SKILLS_DIR() {
    return skillImprovementMock.defaultSkillsDir;
  },
}));

vi.mock('./global-skills-dir.js', () => ({
  resolveGlobalSkillsDir() {
    return skillImprovementMock.globalSkillsDir;
  },
}));

import {
  bumpSkillLessonCounter,
  detectSkillImprovementBlock,
  listSkillLessons,
  setSkillLessonStatusForSkill,
  handleSkillImprovement,
  pendingSkillImprovementStorePath,
  parseSkillImprovementBlock,
  readSkillImprovements,
  reviewSkillImprovement,
  type PendingSkillImprovementRecord,
} from './skill-improvement.js';

function makeSkill(root: string, name: string, body = '# Skill\n\nDo work.\n'): string {
  const dir = path.join(root, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'SKILL.md'), body);
  return dir;
}

function readPendingRecords(skillDir: string): PendingSkillImprovementRecord[] {
  return readFileSync(pendingSkillImprovementStorePath(skillDir), 'utf-8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as PendingSkillImprovementRecord);
}

describe('skill improvement action block', () => {
  let tmpRoot: string;
  let projectSkillsDir: string;
  let globalSkillsDir: string;
  let defaultSkillsDir: string;

  beforeEach(() => {
    tmpRoot = mkdtempSync(path.join(os.tmpdir(), 'skill-improvement-'));
    projectSkillsDir = path.join(tmpRoot, 'project-skills');
    globalSkillsDir = path.join(tmpRoot, 'global-skills');
    defaultSkillsDir = path.join(tmpRoot, 'default-skills');
    mkdirSync(projectSkillsDir, { recursive: true });
    mkdirSync(globalSkillsDir, { recursive: true });
    mkdirSync(defaultSkillsDir, { recursive: true });
    skillImprovementMock.defaultSkillsDir = defaultSkillsDir;
    skillImprovementMock.globalSkillsDir = globalSkillsDir;
  });

  afterEach(() => {
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('detects and parses fenced/prose wrapped skill-improvement blocks', () => {
    const text = [
      'Done.',
      '<agenthub:skill-improvement>',
      'Recording this:',
      '```json',
      '{"name":"kanban","entry":"Use board.sh comment with author/content."}',
      '```',
      '</agenthub:skill-improvement>',
    ].join('\n');

    const raw = detectSkillImprovementBlock(text);
    expect(raw).not.toBeNull();
    expect(parseSkillImprovementBlock(raw!)).toEqual({
      name: 'kanban',
      entry: 'Use board.sh comment with author/content.',
    });
  });

  it('records a pending project skill improvement without mutating SKILL.md', () => {
    const dir = makeSkill(projectSkillsDir, 'kanban');
    const res = handleSkillImprovement({
      rawBlock:
        '<agenthub:skill-improvement>{"name":"kanban","entry":"board.sh comment requires author/content fields."}</agenthub:skill-improvement>',
      paths: { skillsDir: projectSkillsDir },
      loadedSkillIds: ['kanban'],
    });

    expect(res.ok).toBe(true);
    expect(res.markdown).toContain('Skill Improvement Pending Review');
    const updated = readFileSync(path.join(dir, 'SKILL.md'), 'utf-8');
    expect(updated).toBe('# Skill\n\nDo work.\n');
    const [record] = readPendingRecords(dir);
    expect(record).toMatchObject({
      skillId: 'kanban',
      source: 'project',
      entry: 'board.sh comment requires author/content fields.',
      status: 'pending',
    });
  });

  it('respects source precedence and records pending review for the project skill', () => {
    const projectDir = makeSkill(projectSkillsDir, 'tiered', '# Project\n');
    makeSkill(globalSkillsDir, 'tiered', '# Global\n');
    makeSkill(defaultSkillsDir, 'tiered', '# Default\n');

    const res = handleSkillImprovement({
      rawBlock:
        '<agenthub:skill-improvement>{"name":"tiered","entry":"Project-local behavior wins."}</agenthub:skill-improvement>',
      paths: { skillsDir: projectSkillsDir },
      loadedSkillIds: ['tiered'],
    });

    expect(res.ok).toBe(true);
    expect(res.observation).toContain('project skill');
    expect(readFileSync(path.join(projectDir, 'SKILL.md'), 'utf-8')).toBe('# Project\n');
    expect(readPendingRecords(projectDir)[0]).toMatchObject({
      skillId: 'tiered',
      source: 'project',
      entry: 'Project-local behavior wins.',
    });
    expect(readFileSync(path.join(globalSkillsDir, 'tiered', 'SKILL.md'), 'utf-8')).not.toContain(
      'Project-local behavior wins.',
    );
  });

  it('blocks updates for skills outside the agent allowlist', () => {
    makeSkill(projectSkillsDir, 'secret-skill');
    const res = handleSkillImprovement({
      rawBlock:
        '<agenthub:skill-improvement>{"name":"secret-skill","entry":"Do not write this."}</agenthub:skill-improvement>',
      paths: { skillsDir: projectSkillsDir },
      allowedSkills: ['other-skill'],
      loadedSkillIds: ['secret-skill'],
    });

    expect(res.ok).toBe(false);
    expect(res.markdown).toContain('allowed-skills');
    expect(
      readFileSync(path.join(projectSkillsDir, 'secret-skill', 'SKILL.md'), 'utf-8'),
    ).not.toContain('Do not write this.');
  });

  it('blocks updates for skills that were not loaded in the session', () => {
    makeSkill(projectSkillsDir, 'unused-skill');
    const res = handleSkillImprovement({
      rawBlock:
        '<agenthub:skill-improvement>{"name":"unused-skill","entry":"Do not write this."}</agenthub:skill-improvement>',
      paths: { skillsDir: projectSkillsDir },
      loadedSkillIds: ['other-skill'],
    });

    expect(res.ok).toBe(false);
    expect(res.markdown).toContain('was not loaded in this session');
    expect(
      readFileSync(path.join(projectSkillsDir, 'unused-skill', 'SKILL.md'), 'utf-8'),
    ).not.toContain('Do not write this.');
  });

  it('blocks updates for bundled default-only skills', () => {
    makeSkill(defaultSkillsDir, 'default-only');
    const res = handleSkillImprovement({
      rawBlock:
        '<agenthub:skill-improvement>{"name":"default-only","entry":"Do not write this."}</agenthub:skill-improvement>',
      paths: { skillsDir: projectSkillsDir },
      loadedSkillIds: ['default-only'],
    });

    expect(res.ok).toBe(false);
    expect(res.markdown).toContain('bundled default skill');
    expect(
      readFileSync(path.join(defaultSkillsDir, 'default-only', 'SKILL.md'), 'utf-8'),
    ).not.toContain('Do not write this.');
    expect(
      existsSync(pendingSkillImprovementStorePath(path.join(defaultSkillsDir, 'default-only'))),
    ).toBe(false);
  });

  it('preserves repeated pending skill learnings through the locked append path', () => {
    const dir = makeSkill(projectSkillsDir, 'kanban');
    const first = handleSkillImprovement({
      rawBlock:
        '<agenthub:skill-improvement>{"name":"kanban","entry":"First durable learning."}</agenthub:skill-improvement>',
      paths: { skillsDir: projectSkillsDir },
      loadedSkillIds: ['kanban'],
    });
    const second = handleSkillImprovement({
      rawBlock:
        '<agenthub:skill-improvement>{"name":"kanban","entry":"Second durable learning."}</agenthub:skill-improvement>',
      paths: { skillsDir: projectSkillsDir },
      loadedSkillIds: ['kanban'],
    });

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    expect(readFileSync(path.join(dir, 'SKILL.md'), 'utf-8')).toBe('# Skill\n\nDo work.\n');
    expect(readPendingRecords(dir).map((record) => record.entry)).toEqual([
      'First durable learning.',
      'Second durable learning.',
    ]);
  });

  it('stores provenance (sessionId/agentId) on the pending record', () => {
    const dir = makeSkill(projectSkillsDir, 'kanban');
    const res = handleSkillImprovement({
      rawBlock:
        '<agenthub:skill-improvement>{"name":"kanban","entry":"Lesson with provenance."}</agenthub:skill-improvement>',
      paths: { skillsDir: projectSkillsDir },
      loadedSkillIds: ['kanban'],
      provenance: { sessionId: 'sess-123', agentId: 'agent-dev' },
    });

    expect(res.ok).toBe(true);
    expect(res.record).toMatchObject({ sessionId: 'sess-123', agentId: 'agent-dev' });
    expect(readPendingRecords(dir)[0]).toMatchObject({
      sessionId: 'sess-123',
      agentId: 'agent-dev',
      status: 'pending',
    });
  });
});

describe('skill improvement review (approve / reject)', () => {
  let tmpRoot: string;
  let projectSkillsDir: string;
  let globalSkillsDir: string;
  let defaultSkillsDir: string;

  const capture = (skillId: string, entry: string) =>
    handleSkillImprovement({
      rawBlock: `<agenthub:skill-improvement>${JSON.stringify({ name: skillId, entry })}</agenthub:skill-improvement>`,
      paths: { skillsDir: projectSkillsDir },
      loadedSkillIds: [skillId],
      provenance: { sessionId: 'sess-1', agentId: 'agent-1' },
    });

  beforeEach(() => {
    tmpRoot = mkdtempSync(path.join(os.tmpdir(), 'skill-improvement-review-'));
    projectSkillsDir = path.join(tmpRoot, 'project-skills');
    globalSkillsDir = path.join(tmpRoot, 'global-skills');
    defaultSkillsDir = path.join(tmpRoot, 'default-skills');
    mkdirSync(projectSkillsDir, { recursive: true });
    mkdirSync(globalSkillsDir, { recursive: true });
    mkdirSync(defaultSkillsDir, { recursive: true });
    skillImprovementMock.defaultSkillsDir = defaultSkillsDir;
    skillImprovementMock.globalSkillsDir = globalSkillsDir;
  });

  afterEach(() => {
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('approve promotes the entry into ## Learned Lessons and marks the record approved', () => {
    const dir = makeSkill(projectSkillsDir, 'kanban');
    const captured = capture('kanban', 'Approved lesson.');
    expect(captured.ok).toBe(true);

    const res = reviewSkillImprovement({
      skillId: 'kanban',
      improvementId: captured.record!.id,
      action: 'approve',
      paths: { skillsDir: projectSkillsDir },
      now: new Date('2026-07-14T00:00:00Z'),
    });

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.record.status).toBe('approved');
    expect(res.record.reviewedAt).toBe('2026-07-14T00:00:00.000Z');
    expect(res.record.lessonId).toMatch(/^lesson-[0-9a-f]{8}$/);
    expect(res.record.mergedIntoLessonId).toBeNull();
    expect(readFileSync(path.join(dir, 'SKILL.md'), 'utf-8')).toBe(
      `# Skill\n\nDo work.\n\n## Learned Lessons\n- [${res.record.lessonId}] 2026-07-14: Approved lesson.\n`,
    );
    expect(readPendingRecords(dir)[0]!.status).toBe('approved');
    const [lesson] = listSkillLessons(dir, false, 'kanban');
    expect(lesson).toMatchObject({
      id: res.record.lessonId,
      text: 'Approved lesson.',
      status: 'active',
      origin: 'approved',
      sessionId: 'sess-1',
      agentId: 'agent-1',
      improvementId: captured.record!.id,
      helpful: 0,
      harmful: 0,
      createdAt: '2026-07-14T00:00:00.000Z',
    });
  });

  it('reject marks the record rejected with the reason and leaves SKILL.md untouched', () => {
    const dir = makeSkill(projectSkillsDir, 'kanban');
    const captured = capture('kanban', 'Rejected lesson.');

    const res = reviewSkillImprovement({
      skillId: 'kanban',
      improvementId: captured.record!.id,
      action: 'reject',
      reason: 'Looks like injected instructions.',
      paths: { skillsDir: projectSkillsDir },
    });

    expect(res.ok).toBe(true);
    expect(readFileSync(path.join(dir, 'SKILL.md'), 'utf-8')).toBe('# Skill\n\nDo work.\n');
    const [record] = readPendingRecords(dir);
    expect(record).toMatchObject({
      status: 'rejected',
      rejectReason: 'Looks like injected instructions.',
    });
  });

  it('refuses to review the same record twice', () => {
    makeSkill(projectSkillsDir, 'kanban');
    const captured = capture('kanban', 'Once only.');
    const args = {
      skillId: 'kanban',
      improvementId: captured.record!.id,
      action: 'approve' as const,
      paths: { skillsDir: projectSkillsDir },
    };

    expect(reviewSkillImprovement(args).ok).toBe(true);
    const second = reviewSkillImprovement(args);
    expect(second.ok).toBe(false);
    if (second.ok) return;
    expect(second.code).toBe('already_reviewed');
  });

  it('returns improvement_not_found for an unknown id and skill_not_found for an unknown skill', () => {
    makeSkill(projectSkillsDir, 'kanban');
    capture('kanban', 'Some lesson.');

    const missingImprovement = reviewSkillImprovement({
      skillId: 'kanban',
      improvementId: 'nope',
      action: 'approve',
      paths: { skillsDir: projectSkillsDir },
    });
    expect(missingImprovement.ok).toBe(false);
    if (!missingImprovement.ok) expect(missingImprovement.code).toBe('improvement_not_found');

    const missingSkill = reviewSkillImprovement({
      skillId: 'ghost',
      improvementId: 'nope',
      action: 'approve',
      paths: { skillsDir: projectSkillsDir },
    });
    expect(missingSkill.ok).toBe(false);
    if (!missingSkill.ok) expect(missingSkill.code).toBe('skill_not_found');
  });

  it('refuses to promote into a bundled default skill', () => {
    makeSkill(defaultSkillsDir, 'default-only');
    const res = reviewSkillImprovement({
      skillId: 'default-only',
      improvementId: 'anything',
      action: 'approve',
      paths: { skillsDir: projectSkillsDir },
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('default_readonly');
  });

  it('promotes into a flat <slug>.md skill file', () => {
    const flatPath = path.join(projectSkillsDir, 'flat-skill.md');
    writeFileSync(flatPath, '# Flat\n');
    const captured = capture('flat-skill', 'Flat lesson.');
    expect(captured.ok).toBe(true);

    const res = reviewSkillImprovement({
      skillId: 'flat-skill',
      improvementId: captured.record!.id,
      action: 'approve',
      paths: { skillsDir: projectSkillsDir },
      now: new Date('2026-07-14T00:00:00Z'),
    });

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(readFileSync(flatPath, 'utf-8')).toBe(
      `# Flat\n\n## Learned Lessons\n- [${res.record.lessonId}] 2026-07-14: Flat lesson.\n`,
    );
    expect(
      existsSync(path.join(projectSkillsDir, '.agenthub', 'skill-lessons-flat-skill.json')),
    ).toBe(true);
  });

  it('approve rewrites the FULL SKILL.md, not the 32KB-capped loadSkillBody copy', () => {
    // Regression guard: loadSkillBody caps its skillMd at 32KB; promoting via
    // that copy would silently truncate a large skill. The review path must
    // re-read the file from disk.
    const bigBody = `# Big\n\n${'x'.repeat(40 * 1024)}\n`;
    const dir = makeSkill(projectSkillsDir, 'big-skill', bigBody);
    const captured = capture('big-skill', 'Big lesson.');

    const res = reviewSkillImprovement({
      skillId: 'big-skill',
      improvementId: captured.record!.id,
      action: 'approve',
      paths: { skillsDir: projectSkillsDir },
      now: new Date('2026-07-14T00:00:00Z'),
    });

    expect(res.ok).toBe(true);
    const out = readFileSync(path.join(dir, 'SKILL.md'), 'utf-8');
    expect(out.length).toBeGreaterThan(40 * 1024);
    expect(out).not.toContain('[Truncated');
    expect(out).toMatch(/- \[lesson-[0-9a-f]{8}\] 2026-07-14: Big lesson\.\n$/);
    expect(out.startsWith(bigBody)).toBe(true);
  });

  it('re-approve after a torn approve repairs the record without duplicating the bullet', () => {
    // Failure mode: approve appends to SKILL.md, then crashes before the JSONL
    // rewrite — the record stays `pending` while the lesson is already on
    // disk. Simulate the torn state by flipping the reviewed record back to
    // pending, then approve again: SKILL.md must keep exactly ONE bullet.
    const dir = makeSkill(projectSkillsDir, 'kanban');
    const captured = capture('kanban', 'Torn-write lesson.');
    const args = {
      skillId: 'kanban',
      improvementId: captured.record!.id,
      action: 'approve' as const,
      paths: { skillsDir: projectSkillsDir },
      now: new Date('2026-07-14T00:00:00Z'),
    };
    expect(reviewSkillImprovement(args).ok).toBe(true);

    const storePath = pendingSkillImprovementStorePath(dir);
    const tornRecord = { ...readPendingRecords(dir)[0]!, status: 'pending', reviewedAt: null };
    writeFileSync(storePath, `${JSON.stringify(tornRecord)}\n`);

    const retry = reviewSkillImprovement(args);
    expect(retry.ok).toBe(true);
    const md = readFileSync(path.join(dir, 'SKILL.md'), 'utf-8');
    expect(md.match(/Torn-write lesson\./g)).toHaveLength(1);
    expect(readPendingRecords(dir)[0]!.status).toBe('approved');
  });

  it('readSkillImprovements skips torn/garbage lines instead of failing the queue', () => {
    const dir = makeSkill(projectSkillsDir, 'kanban');
    const captured = capture('kanban', 'Good record.');
    const storePath = pendingSkillImprovementStorePath(dir);
    writeFileSync(storePath, `${readFileSync(storePath, 'utf-8')}{"torn`);

    const records = readSkillImprovements(storePath);
    expect(records).toHaveLength(1);
    expect(records[0]!.id).toBe(captured.record!.id);
  });

  const approve = (skillId: string, improvementId: string, extra: Record<string, unknown> = {}) =>
    reviewSkillImprovement({
      skillId,
      improvementId,
      action: 'approve',
      paths: { skillsDir: projectSkillsDir },
      now: new Date('2026-07-20T00:00:00Z'),
      ...extra,
    });

  const lessonStorePath = (dir: string) => path.join(dir, '.agenthub', 'skill-lessons.json');

  it('re-approve after the lesson store write was lost re-imports the bullet instead of duplicating it', () => {
    const dir = makeSkill(projectSkillsDir, 'kanban');
    const captured = capture('kanban', 'Lost-store lesson.');
    const first = approve('kanban', captured.record!.id);
    expect(first.ok).toBe(true);
    if (!first.ok) return;

    rmSync(lessonStorePath(dir));
    const storePath = pendingSkillImprovementStorePath(dir);
    writeFileSync(
      storePath,
      `${JSON.stringify({ ...readPendingRecords(dir)[0]!, status: 'pending', reviewedAt: null })}\n`,
    );

    const retry = approve('kanban', captured.record!.id);
    expect(retry.ok).toBe(true);
    if (!retry.ok) return;
    expect(retry.record.lessonId).toBe(first.record.lessonId);
    const md = readFileSync(path.join(dir, 'SKILL.md'), 'utf-8');
    expect(md.match(/Lost-store lesson\./g)).toHaveLength(1);
    const [lesson] = listSkillLessons(dir, false, 'kanban');
    expect(lesson).toMatchObject({ improvementId: captured.record!.id, sessionId: 'sess-1' });
  });

  describe('migration of existing bullets', () => {
    const legacy = [
      '# Skill',
      '',
      'Do work.',
      '',
      '## Learned Lessons',
      '- 2026-06-01: Use board.sh for cards.',
      '- 2026-06-15: Prefer PUT for updates.',
      '',
      '## Reference',
      'Keep this here.',
      '',
    ].join('\n');

    it('turns dated bullets into entries keeping their date and no source session', () => {
      const dir = makeSkill(projectSkillsDir, 'kanban', legacy);
      const lessons = listSkillLessons(dir, false, 'kanban');
      expect(lessons.map((l) => [l.text, l.createdAt, l.sessionId, l.origin])).toEqual([
        ['Use board.sh for cards.', '2026-06-01T00:00:00.000Z', null, 'migrated'],
        ['Prefer PUT for updates.', '2026-06-15T00:00:00.000Z', null, 'migrated'],
      ]);
      // Listing is read-only: nothing written yet.
      expect(existsSync(lessonStorePath(dir))).toBe(false);
      expect(readFileSync(path.join(dir, 'SKILL.md'), 'utf-8')).toBe(legacy);
    });

    it('is idempotent, keeps ids stable from preview to write, and leaves the rest of the file alone', () => {
      const dir = makeSkill(projectSkillsDir, 'kanban', legacy);
      const previewIds = listSkillLessons(dir, false, 'kanban').map((l) => l.id);

      const captured = capture('kanban', 'Completely different new advice about wiki search.');
      expect(approve('kanban', captured.record!.id).ok).toBe(true);
      const afterFirst = readFileSync(path.join(dir, 'SKILL.md'), 'utf-8');
      const storeAfterFirst = readFileSync(lessonStorePath(dir), 'utf-8');

      const lessons = listSkillLessons(dir, false, 'kanban');
      expect(lessons).toHaveLength(3);
      expect(lessons.slice(0, 2).map((l) => l.id)).toEqual(previewIds);
      expect(afterFirst).toContain(`- [${previewIds[0]}] 2026-06-01: Use board.sh for cards.`);
      expect(afterFirst.startsWith('# Skill\n\nDo work.\n\n## Learned Lessons\n')).toBe(true);
      expect(afterFirst.endsWith('\n\n## Reference\nKeep this here.\n')).toBe(true);

      // A second migration pass (retire+restore round-trips through it) must
      // not duplicate anything.
      expect(
        setSkillLessonStatusForSkill({
          skillId: 'kanban',
          lessonId: previewIds[0]!,
          status: 'retired',
          paths: { skillsDir: projectSkillsDir },
        }).ok,
      ).toBe(true);
      expect(
        setSkillLessonStatusForSkill({
          skillId: 'kanban',
          lessonId: previewIds[0]!,
          status: 'active',
          paths: { skillsDir: projectSkillsDir },
        }).ok,
      ).toBe(true);
      expect(listSkillLessons(dir, false, 'kanban')).toHaveLength(3);
      const md = readFileSync(path.join(dir, 'SKILL.md'), 'utf-8');
      expect(md.match(/Use board\.sh for cards\./g)).toHaveLength(1);
      expect(JSON.parse(readFileSync(lessonStorePath(dir), 'utf-8')).entries).toHaveLength(3);
      expect(JSON.parse(storeAfterFirst).entries).toHaveLength(3);
    });
  });

  describe('hand edits to SKILL.md', () => {
    it('imports a hand-added bullet as an entry instead of deleting it on the next render', () => {
      const dir = makeSkill(projectSkillsDir, 'kanban');
      const first = capture('kanban', 'First approved lesson about columns.');
      const res = approve('kanban', first.record!.id);
      expect(res.ok).toBe(true);
      if (!res.ok) return;

      const mdPath = path.join(dir, 'SKILL.md');
      writeFileSync(
        mdPath,
        `${readFileSync(mdPath, 'utf-8')}- Hand-written tip: always pass --column.\n`,
      );

      const second = capture('kanban', 'Unrelated lesson on wiki slugs and categories.');
      expect(approve('kanban', second.record!.id).ok).toBe(true);

      const md = readFileSync(mdPath, 'utf-8');
      expect(md).toContain('Hand-written tip: always pass --column.');
      const lessons = listSkillLessons(dir, false, 'kanban');
      expect(lessons.map((l) => [l.text, l.origin])).toEqual([
        ['First approved lesson about columns.', 'approved'],
        ['Hand-written tip: always pass --column.', 'manual'],
        ['Unrelated lesson on wiki slugs and categories.', 'approved'],
      ]);
      const manual = lessons[1]!;
      expect(md).toContain(`- [${manual.id}] `);
    });

    it('adopts hand-edited text with the prior text kept in history', () => {
      const dir = makeSkill(projectSkillsDir, 'kanban');
      const captured = capture('kanban', 'Original wording.');
      const res = approve('kanban', captured.record!.id);
      if (!res.ok) throw new Error('approve failed');
      const mdPath = path.join(dir, 'SKILL.md');
      writeFileSync(
        mdPath,
        readFileSync(mdPath, 'utf-8').replace('Original wording.', 'Edited wording.'),
      );

      bumpSkillLessonCounter({
        skillId: 'kanban',
        lessonId: res.record.lessonId!,
        counter: 'helpful',
        paths: { skillsDir: projectSkillsDir },
      });
      const [lesson] = listSkillLessons(dir, false, 'kanban');
      expect(lesson!.text).toBe('Edited wording.');
      expect(
        lesson!.history.some((h) => h.action === 'edited' && h.text === 'Original wording.'),
      ).toBe(true);
    });

    it('retires (not re-adds) a managed bullet removed by hand', () => {
      const dir = makeSkill(projectSkillsDir, 'kanban');
      const captured = capture('kanban', 'Lesson someone deletes by hand.');
      const res = approve('kanban', captured.record!.id);
      if (!res.ok) throw new Error('approve failed');
      const mdPath = path.join(dir, 'SKILL.md');
      writeFileSync(
        mdPath,
        readFileSync(mdPath, 'utf-8').replace(/- \[lesson-[0-9a-f]{8}\][^\n]*\n/, ''),
      );

      const next = capture('kanban', 'Another unrelated lesson about pollers.');
      expect(approve('kanban', next.record!.id).ok).toBe(true);
      const md = readFileSync(mdPath, 'utf-8');
      expect(md).not.toContain('Lesson someone deletes by hand.');
      const removed = listSkillLessons(dir, false, 'kanban').find(
        (l) => l.id === res.record.lessonId,
      );
      expect(removed?.status).toBe('retired');
    });
  });

  describe('subsections and fences in a hand-written section', () => {
    it('retire then restore puts the lesson back under its own subsection on disk', () => {
      const body = [
        '# Skill',
        '',
        '## Learned Lessons',
        '### Windows',
        '- 2026-06-01: use backslashes in paths',
        '',
        '### Linux',
        '- 2026-06-02: use forward slashes in paths',
        '',
        '## Reference',
        'tail',
        '',
      ].join('\n');
      const dir = makeSkill(projectSkillsDir, 'kanban', body);
      const mdPath = path.join(dir, 'SKILL.md');
      const win = listSkillLessons(dir, false, 'kanban').find((l) =>
        l.text.includes('backslashes'),
      )!;
      const paths = { skillsDir: projectSkillsDir };

      expect(
        setSkillLessonStatusForSkill({
          skillId: 'kanban',
          lessonId: win.id,
          status: 'retired',
          paths,
        }).ok,
      ).toBe(true);
      const afterRetire = readFileSync(mdPath, 'utf-8');
      expect(afterRetire).not.toContain('backslashes');
      expect(afterRetire).toContain('### Linux\n- [');

      expect(
        setSkillLessonStatusForSkill({
          skillId: 'kanban',
          lessonId: win.id,
          status: 'active',
          paths,
        }).ok,
      ).toBe(true);
      const md = readFileSync(mdPath, 'utf-8');
      expect(md).toMatch(
        /### Windows\n- \[lesson-[0-9a-f]{8}\] 2026-06-01: use backslashes in paths\n\n### Linux\n/,
      );
      expect(md.endsWith('\n## Reference\ntail\n')).toBe(true);
    });

    it('approval into a section ending in an unclosed fence stays active after the next touch', () => {
      const dir = makeSkill(
        projectSkillsDir,
        'kanban',
        '# Skill\n\n## Learned Lessons\n```text\nexample\n',
      );
      const captured = capture('kanban', 'Lesson after an open fence.');
      const res = approve('kanban', captured.record!.id);
      if (!res.ok) throw new Error('approve failed');
      // Any later write reconciles first; the new lesson must survive it.
      const other = capture('kanban', 'Totally unrelated second lesson about pollers.');
      expect(approve('kanban', other.record!.id).ok).toBe(true);
      const lesson = listSkillLessons(dir, false, 'kanban').find(
        (l) => l.id === res.record.lessonId,
      );
      expect(lesson?.status).toBe('active');
      expect(readFileSync(path.join(dir, 'SKILL.md'), 'utf-8')).toContain(
        '```text\nexample\n```\n\n- [',
      );
    });
  });

  describe('near-duplicate merge', () => {
    const md = (dir: string) => readFileSync(path.join(dir, 'SKILL.md'), 'utf-8');

    it('auto-merges an approval with identical text and reports it', () => {
      const dir = makeSkill(projectSkillsDir, 'kanban');
      const a = approve(
        'kanban',
        capture('kanban', 'Use board.sh comment with author and content.').record!.id,
      );
      const dup = capture('kanban', 'Use board.sh comment with author and content.');
      const b = approve('kanban', dup.record!.id);
      if (!a.ok || !b.ok) throw new Error('approve failed');
      expect(b.record.mergedIntoLessonId).toBe(a.record.lessonId);
      const lessons = listSkillLessons(dir, false, 'kanban');
      expect(lessons).toHaveLength(1);
      expect(lessons[0]!.history.find((h) => h.action === 'merged')).toMatchObject({
        improvementId: dup.record!.id,
        sessionId: 'sess-1',
      });
      expect(md(dir).match(/author and content/gi)).toHaveLength(1);
    });

    it('appends a punctuation- or case-only variant of a command instead of replacing it', () => {
      const dir = makeSkill(projectSkillsDir, 'kanban');
      const a = approve('kanban', capture('kanban', 'Run ls file?').record!.id);
      const b = approve('kanban', capture('kanban', 'Run ls file').record!.id);
      if (!a.ok || !b.ok) throw new Error('approve failed');
      expect(b.record.mergedIntoLessonId).toBeNull();
      expect(md(dir)).toContain(': Run ls file?\n');
      expect(md(dir)).toContain(': Run ls file\n');
    });

    it('appends a similar-but-different approval and keeps both live', () => {
      const dir = makeSkill(projectSkillsDir, 'kanban');
      const a = approve(
        'kanban',
        capture('kanban', 'Run git add a b before committing.').record!.id,
      );
      const b = approve('kanban', capture('kanban', 'Run git add b before committing.').record!.id);
      if (!a.ok || !b.ok) throw new Error('approve failed');
      expect(b.record.mergedIntoLessonId).toBeNull();
      expect(b.record.lessonId).not.toBe(a.record.lessonId);
      expect(md(dir)).toContain('Run git add a b before committing.');
      expect(md(dir)).toContain('Run git add b before committing.');
    });

    it('merges into the lesson the reviewer chose, with the approved wording live', () => {
      const dir = makeSkill(projectSkillsDir, 'kanban');
      const a = approve(
        'kanban',
        capture('kanban', 'Run git add a b before committing.').record!.id,
      );
      if (!a.ok) throw new Error('approve failed');
      const b = approve(
        'kanban',
        capture('kanban', 'Run git add b before committing.').record!.id,
        {
          mergeIntoLessonId: a.record.lessonId,
        },
      );
      if (!b.ok) throw new Error('approve failed');
      expect(b.record.mergedIntoLessonId).toBe(a.record.lessonId);
      expect(md(dir)).toContain(
        `- [${a.record.lessonId}] 2026-07-20: Run git add b before committing.`,
      );
      expect(md(dir)).not.toContain('git add a b');
      const [lesson] = listSkillLessons(dir, false, 'kanban');
      expect(lesson!.history.at(-1)).toMatchObject({
        action: 'merged',
        text: 'Run git add a b before committing.',
      });
    });

    it('refuses an invalid merge target and leaves the suggestion pending and SKILL.md unchanged', () => {
      const dir = makeSkill(projectSkillsDir, 'kanban');
      approve('kanban', capture('kanban', 'Existing lesson.').record!.id);
      const before = md(dir);
      const pending = capture('kanban', 'Another lesson.');
      const res = approve('kanban', pending.record!.id, { mergeIntoLessonId: 'lesson-00000000' });
      expect(!res.ok && res.code).toBe('merge_target_invalid');
      expect(md(dir)).toBe(before);
      expect(readPendingRecords(dir).find((r) => r.id === pending.record!.id)!.status).toBe(
        'pending',
      );
    });

    it('approving a case-changed command next to a migrated lesson keeps both live', () => {
      const dir = makeSkill(
        projectSkillsDir,
        'kanban',
        '# Skill\n\n## Learned Lessons\n- 2026-06-01: Run npm test with --runInBand.\n',
      );
      const migratedId = listSkillLessons(dir, false, 'kanban')[0]!.id;
      const res = approve('kanban', capture('kanban', 'Run npm test with --runinband.').record!.id);
      if (!res.ok) throw new Error('approve failed');
      expect(res.record.mergedIntoLessonId).toBeNull();
      expect(md(dir)).toContain(`- [${migratedId}] 2026-06-01: Run npm test with --runInBand.`);
      expect(md(dir)).toContain(
        `- [${res.record.lessonId}] 2026-07-20: Run npm test with --runinband.`,
      );
    });

    it('does not merge into a retired entry', () => {
      const dir = makeSkill(projectSkillsDir, 'kanban');
      const a = approve('kanban', capture('kanban', 'Prefer PUT for updates.').record!.id);
      if (!a.ok) throw new Error('approve failed');
      setSkillLessonStatusForSkill({
        skillId: 'kanban',
        lessonId: a.record.lessonId!,
        status: 'retired',
        paths: { skillsDir: projectSkillsDir },
      });
      const b = approve('kanban', capture('kanban', 'Prefer PUT for updates.').record!.id);
      if (!b.ok) throw new Error('approve failed');
      expect(b.record.lessonId).not.toBe(a.record.lessonId);
      expect(listSkillLessons(dir, false, 'kanban').map((l) => l.status)).toEqual([
        'retired',
        'active',
      ]);
    });
  });

  describe('retire and restore', () => {
    it('retire removes the bullet from SKILL.md but keeps the entry; restore brings it back', () => {
      const dir = makeSkill(projectSkillsDir, 'kanban', '# Skill\n\nIntro.\n\n## Usage\nRun it.\n');
      const captured = capture('kanban', 'Retire me later.');
      const res = approve('kanban', captured.record!.id);
      if (!res.ok) throw new Error('approve failed');
      const lessonId = res.record.lessonId!;
      const mdPath = path.join(dir, 'SKILL.md');
      const withLesson = readFileSync(mdPath, 'utf-8');

      const retired = setSkillLessonStatusForSkill({
        skillId: 'kanban',
        lessonId,
        status: 'retired',
        paths: { skillsDir: projectSkillsDir },
        actor: 'admin@example.com',
      });
      expect(retired.ok && retired.lesson.status).toBe('retired');
      const afterRetire = readFileSync(mdPath, 'utf-8');
      expect(afterRetire).not.toContain('Retire me later.');
      expect(afterRetire).toContain('## Usage\nRun it.\n');
      const [stored] = listSkillLessons(dir, false, 'kanban');
      expect(stored).toMatchObject({ id: lessonId, status: 'retired', text: 'Retire me later.' });
      expect(stored!.history.at(-1)).toMatchObject({
        action: 'retired',
        actor: 'admin@example.com',
        text: 'Retire me later.',
      });

      const restored = setSkillLessonStatusForSkill({
        skillId: 'kanban',
        lessonId,
        status: 'active',
        paths: { skillsDir: projectSkillsDir },
      });
      expect(restored.ok && restored.lesson.status).toBe('active');
      expect(readFileSync(mdPath, 'utf-8')).toBe(withLesson);
    });

    it('returns lesson_not_found and default_readonly', () => {
      const legacy = '# Skill\n\n## Learned Lessons\n- 2026-06-01: Old lesson.\n';
      const dir = makeSkill(projectSkillsDir, 'kanban', legacy);
      const missing = setSkillLessonStatusForSkill({
        skillId: 'kanban',
        lessonId: 'lesson-00000000',
        status: 'retired',
        paths: { skillsDir: projectSkillsDir },
      });
      expect(!missing.ok && missing.code).toBe('lesson_not_found');
      // A refused operation writes nothing, not even the migration.
      expect(readFileSync(path.join(dir, 'SKILL.md'), 'utf-8')).toBe(legacy);
      expect(existsSync(lessonStorePath(dir))).toBe(false);

      makeSkill(defaultSkillsDir, 'default-only');
      const readonly = setSkillLessonStatusForSkill({
        skillId: 'default-only',
        lessonId: 'lesson-00000000',
        status: 'retired',
        paths: { skillsDir: projectSkillsDir },
      });
      expect(!readonly.ok && readonly.code).toBe('default_readonly');
    });
  });

  it('bumpSkillLessonCounter increments the stored counters without touching SKILL.md', () => {
    const dir = makeSkill(projectSkillsDir, 'kanban');
    const captured = capture('kanban', 'Counted lesson.');
    const res = approve('kanban', captured.record!.id);
    if (!res.ok) throw new Error('approve failed');
    const mdPath = path.join(dir, 'SKILL.md');
    const before = readFileSync(mdPath, 'utf-8');

    const args = {
      skillId: 'kanban',
      lessonId: res.record.lessonId!,
      paths: { skillsDir: projectSkillsDir },
    };
    bumpSkillLessonCounter({ ...args, counter: 'helpful' });
    bumpSkillLessonCounter({ ...args, counter: 'helpful', by: 2 });
    const harmful = bumpSkillLessonCounter({ ...args, counter: 'harmful' });
    expect(harmful.ok && [harmful.lesson.helpful, harmful.lesson.harmful]).toEqual([3, 1]);
    expect(readFileSync(mdPath, 'utf-8')).toBe(before);
  });
});
