import { mkdirSync, writeFileSync, rmSync } from 'fs';
import path from 'path';
import { getRequest, createProject, createAgent } from './helpers.js';
import { resolveProjectSkillsDir } from '../project-skill-paths.js';
import type supertest from 'supertest';

let request: supertest.Agent;

beforeAll(async () => {
  request = await getRequest();
});

describe('GET /api/agents/:agentId/skills/:skillId path safety', () => {
  it('refuses an encoded ../ and never returns the file outside the skill store', async () => {
    const project = await createProject();
    const agent = await createAgent({ projectId: project.id as string });
    const skillsDir = resolveProjectSkillsDir({ id: project.id as string });
    mkdirSync(skillsDir, { recursive: true });
    const secret = path.join(skillsDir, '..', `outside-${project.id}.txt`);
    writeFileSync(secret, 'TOP-SECRET-CONTENT');
    try {
      const res = await request.get(
        `/api/agents/${agent.id}/skills/..%2Foutside-${project.id}.txt`,
      );
      expect([400, 404]).toContain(res.status);
      expect(JSON.stringify(res.body)).not.toContain('TOP-SECRET-CONTENT');
    } finally {
      rmSync(secret, { force: true });
    }
  });

  it('still reads a directory skill and a flat .md skill', async () => {
    const project = await createProject();
    const agent = await createAgent({ projectId: project.id as string });
    const skillsDir = resolveProjectSkillsDir({ id: project.id as string });
    mkdirSync(path.join(skillsDir, 'dir-skill'), { recursive: true });
    writeFileSync(
      path.join(skillsDir, 'dir-skill', 'SKILL.md'),
      '---\nname: dir-skill\ndescription: d\n---\nbody\n',
    );
    writeFileSync(path.join(skillsDir, 'flat-skill.md'), '# flat\n');

    const dir = await request.get(`/api/agents/${agent.id}/skills/dir-skill`).expect(200);
    expect(dir.body.name).toBe('dir-skill');
    const flat = await request.get(`/api/agents/${agent.id}/skills/flat-skill.md`).expect(200);
    expect(flat.body.content).toBe('# flat\n');
  });
});
