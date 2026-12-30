import type supertest from 'supertest';
import { getRequest, createProject } from './helpers.js';

// ═══════════════════════════════════════════════════════════════════
// PATCH /api/projects/:projectId — securityAutoPr toggle
//
// `securityAutoPr.enabled` gates Dependabot-style auto-PR generation for
// the dependency security audit. Mirrors the ciOnPush object-setting
// validation: an object with an optional boolean `enabled`, `null` clears
// it, a non-boolean enabled / non-object value is rejected with 400.
// ═══════════════════════════════════════════════════════════════════

let request: supertest.Agent;

beforeAll(async () => {
  request = await getRequest();
});

describe('PATCH /api/projects/:projectId — securityAutoPr', () => {
  it('persists securityAutoPr.enabled=true', async () => {
    const project = await createProject();
    const projectId = project.id as string;
    const res = await request
      .patch(`/api/projects/${projectId}`)
      .send({ securityAutoPr: { enabled: true } })
      .expect(200);
    expect((res.body as { securityAutoPr?: { enabled?: boolean } }).securityAutoPr).toEqual({
      enabled: true,
    });
  });

  it('clears the setting when null is sent', async () => {
    const project = await createProject();
    const projectId = project.id as string;
    await request
      .patch(`/api/projects/${projectId}`)
      .send({ securityAutoPr: { enabled: true } })
      .expect(200);
    const res = await request
      .patch(`/api/projects/${projectId}`)
      .send({ securityAutoPr: null })
      .expect(200);
    expect((res.body as { securityAutoPr?: { enabled?: boolean } }).securityAutoPr).toBeUndefined();
  });

  it('rejects a non-object value with 400', async () => {
    const project = await createProject();
    const projectId = project.id as string;
    const res = await request
      .patch(`/api/projects/${projectId}`)
      .send({ securityAutoPr: 'yes' })
      .expect(400);
    expect((res.body as { error: string }).error).toMatch(/securityAutoPr must be an object/);
  });

  it('rejects a non-boolean enabled with 400', async () => {
    const project = await createProject();
    const projectId = project.id as string;
    const res = await request
      .patch(`/api/projects/${projectId}`)
      .send({ securityAutoPr: { enabled: 'yes' } })
      .expect(400);
    expect((res.body as { error: string }).error).toMatch(
      /securityAutoPr.enabled must be a boolean/,
    );
  });

  // auto-merge + actor user (unattended automation identity)
  // The harness runs auth-disabled, so getMembershipRole is null and actor
  // eligibility falls back to isKnownHubUserId, which accepts any non-sentinel
  // string in no-auth mode. That's enough to exercise persistence + coupling.

  it('persists autoMerge + actorUserId together', async () => {
    const project = await createProject();
    const projectId = project.id as string;
    const res = await request
      .patch(`/api/projects/${projectId}`)
      .send({ securityAutoPr: { enabled: true, autoMerge: true, actorUserId: 'user-1' } })
      .expect(200);
    expect((res.body as { securityAutoPr?: Record<string, unknown> }).securityAutoPr).toEqual({
      enabled: true,
      autoMerge: true,
      actorUserId: 'user-1',
    });
  });

  it('rejects autoMerge:true without an actorUserId (fail-safe coupling)', async () => {
    const project = await createProject();
    const projectId = project.id as string;
    const res = await request
      .patch(`/api/projects/${projectId}`)
      .send({ securityAutoPr: { autoMerge: true } })
      .expect(400);
    expect((res.body as { error: string }).error).toMatch(/autoMerge requires.*actorUserId/);
  });

  it('clearing the actorUserId while autoMerge is on is rejected', async () => {
    const project = await createProject();
    const projectId = project.id as string;
    await request
      .patch(`/api/projects/${projectId}`)
      .send({ securityAutoPr: { autoMerge: true, actorUserId: 'user-1' } })
      .expect(200);
    // Now try to null the actor without turning autoMerge off — must 400.
    const res = await request
      .patch(`/api/projects/${projectId}`)
      .send({ securityAutoPr: { actorUserId: null } })
      .expect(400);
    expect((res.body as { error: string }).error).toMatch(/autoMerge requires.*actorUserId/);
  });

  it('rejects a non-string actorUserId with 400', async () => {
    const project = await createProject();
    const projectId = project.id as string;
    const res = await request
      .patch(`/api/projects/${projectId}`)
      .send({ securityAutoPr: { actorUserId: 42 } })
      .expect(400);
    expect((res.body as { error: string }).error).toMatch(/actorUserId must be a user id string/);
  });

  it('rejects a non-boolean autoMerge with 400', async () => {
    const project = await createProject();
    const projectId = project.id as string;
    const res = await request
      .patch(`/api/projects/${projectId}`)
      .send({ securityAutoPr: { autoMerge: 'yes' } })
      .expect(400);
    expect((res.body as { error: string }).error).toMatch(/securityAutoPr.autoMerge must be/);
  });
  it('merges securityAutoPr.categories per key', async () => {
    const project = await createProject();
    const projectId = project.id as string;
    await request
      .patch(`/api/projects/${projectId}`)
      .send({ securityAutoPr: { enabled: true, categories: { code: true } } })
      .expect(200);
    const res = await request
      .patch(`/api/projects/${projectId}`)
      .send({ securityAutoPr: { categories: { dependency: false } } })
      .expect(200);
    expect((res.body as { securityAutoPr?: Record<string, unknown> }).securityAutoPr).toEqual({
      enabled: true,
      categories: { code: true, dependency: false },
    });
  });

  it('rejects an unknown or non-boolean category with 400', async () => {
    const project = await createProject();
    const projectId = project.id as string;
    const cloud = await request
      .patch(`/api/projects/${projectId}`)
      .send({ securityAutoPr: { categories: { cloud: true } } })
      .expect(400);
    expect((cloud.body as { error: string }).error).toMatch(/categories.cloud is not a category/);
    const notBool = await request
      .patch(`/api/projects/${projectId}`)
      .send({ securityAutoPr: { categories: { iac: 'yes' } } })
      .expect(400);
    expect((notBool.body as { error: string }).error).toMatch(/categories.iac must be a boolean/);
  });
});
