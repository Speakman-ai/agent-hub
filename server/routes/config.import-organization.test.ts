/**
 * A version-2 export taken before business organizations were removed still
 * carries their hidden workspaces. Importing it must not bring them back.
 */
import { beforeAll, afterAll, describe, expect, it } from 'vitest';
import { getRequest } from '../test/helpers.js';
import {
  findAgent,
  findProject,
  getProjects,
  saveProjects,
  setProjects,
} from '../project-model.js';
import type { Project } from '../types.js';

beforeAll(async () => {
  await getRequest();
}, 60_000);

describe('POST /api/config/import with an export that has organization workspaces', () => {
  let original: Project[] | null = null;

  afterAll(() => {
    if (!original) return;
    setProjects(original);
    saveProjects();
  });

  it('drops the organization workspaces and keeps the other projects', async () => {
    const request = await getRequest();
    original = structuredClone(getProjects());
    const keepId = `import-keep-${Date.now()}`;
    const taggedId = `import-org-${Date.now()}`;
    const prefixedId = `__organization_${Date.now()}__`;
    const agent = (id: string) => ({ id, name: id, engine: 'claude-code', model: 'sonnet' });

    await request
      .post('/api/config/import')
      .send({
        version: 2,
        projects: [
          ...original,
          { id: keepId, name: 'Keep', cwd: '/tmp', agents: [agent(`${keepId}-agent`)] },
          {
            id: taggedId,
            name: 'Acme',
            cwd: '',
            kind: 'system',
            workspaceKind: 'organization',
            organizationId: 'org-1',
            agents: [agent(`${taggedId}assistant`)],
          },
          { id: prefixedId, name: 'Beta', cwd: '', agents: [agent(`${prefixedId}assistant`)] },
        ],
      })
      .expect(200);

    expect(findProject(keepId)?.name).toBe('Keep');
    expect(findProject(taggedId)).toBeNull();
    expect(findProject(prefixedId)).toBeNull();
    expect(findAgent(`${taggedId}assistant`)).toBeNull();
    expect(findAgent(`${prefixedId}assistant`)).toBeNull();
  });
});
