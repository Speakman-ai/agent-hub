import { afterAll, beforeAll, expect, it } from 'vitest';
import { listReports, reportWire } from '../operations-report-store.js';
import { outreachWire } from '../outreach.js';
import { outreachPlatform, setOutreachPlatform } from '../outreach-platform.js';
import { findProject } from '../project-model.js';
import { autonomy } from '../test/autonomy.js';
import { createProject, getRequest } from '../test/helpers.js';
import config from '../config.js';
import { OUTREACH_STATES } from '../../shared/utils/outreach.js';
import {
  seedOutreachDrafts,
  seedOutreachReport,
  startOutreachStandIns,
  type SeedOutreachDrafts,
} from './outreach-drafts.js';

const real = { ...outreachPlatform };
beforeAll(async () => {
  await getRequest();
  startOutreachStandIns(() => true);
  setOutreachPlatform({
    ...{ ownHosts: () => ['orders.example-apps.com'], announcementProblem: () => null },
  });
}, 60_000);
afterAll(() => void setOutreachPlatform(real));

async function seeded(kind: SeedOutreachDrafts) {
  const id = `outreach-seed-${kind}`;
  await createProject({ id, name: id });
  const project = findProject(id)!;
  project.autonomy = autonomy({ ownerUserId: 'owner' });
  seedOutreachDrafts(project, kind);
  seedOutreachDrafts(project, kind);
  const wire = outreachWire(project, {
    ...{ config, canChange: true, canSendWithoutAsking: true, canDecide: () => true },
  })!;
  return { project, wire };
}

it('has a draft of every kind and in every state, one refused and one uncertain', async () => {
  const { drafts, counts } = (await seeded('states')).wire;
  expect(new Set(drafts.map((d) => d.kind)).size).toBe(4);
  expect(new Set(drafts.map((d) => d.state)).size).toBe(OUTREACH_STATES.length);
  // The refused one, and the one a person has to look for.
  expect(counts).toEqual({ drafted: 1, toAnswer: 1, toCheck: 1, needsAttention: 2 });
  const sven = drafts.find((d) => d.target.name === 'Sven Falk')!;
  expect(sven.onApproval.code).toBe('outreach_opted_out');
  expect(drafts.find((d) => d.kind === 'directory')!.state).toBe('unconfirmed');
});

it.each([
  ['approve-all', ['message', 'message']],
  ['small', ['community_post', 'directory', 'message']],
] as const)('%s has drafts that wait and can be answered', async (kind, kinds) => {
  const { drafts } = (await seeded(kind)).wire;
  expect(drafts.map((d) => d.kind).sort()).toEqual(kinds);
  for (const d of drafts) {
    expect(d.state).toBe('drafted');
    expect(d.onApproval.action).toBe(d.kind === 'community_post' ? 'copy' : 'send');
  }
});

it('has a report that counts the drafts that wait', async () => {
  const { project, wire } = await seeded('reported');
  await seedOutreachReport(project, () => {});
  await seedOutreachReport(project, () => {});
  const reports = listReports(project.id, 5).map(reportWire);
  expect(reports).toHaveLength(1);
  expect(wire.counts.needsAttention).toBe(3);
  expect(reports[0]!.content.waiting.map((i) => i.title)).toContain(
    '3 outreach items need your attention: 3 drafts to answer',
  );
});
