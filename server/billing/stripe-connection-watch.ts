/**
 * The daily check of every connected Stripe account, and what owners are told of it
 * (`stripe-connections` in `hub-jobs.ts`, which a second Hub does not run). It protects
 * the person, so a pause, a cap or turning the option off does not hold it.
 */
import { runInOrg } from '../org-context.js';
import { openOrgDatabases, type OrgDatabase } from '../org-databases.js';
import type { Project } from '../types.js';
import { STRIPE_CONNECTION_EVENT } from './stripe-connection-event.js';
import { checkStripeConnection, forgetStripe, lookAtRefusals } from './stripe-connection.js';
import {
  listDueStripeConnections,
  listRefusedStripeConnections,
  listStripeConnectionOrgs,
  listStripeProjects,
  listUnsentStripeNotices,
  markStripeNoticeSent,
} from './stripe-connection-store.js';

/** Looks for what is due. Each connection is checked once a day. */
export const STRIPE_CONNECTIONS_CRON = '*/10 * * * *';

export interface StripeWatchDeps {
  /** In the organization that is active while it is called. */
  findProject: (id: string) => Project | null;
  notify: (event: Record<string, unknown>) => Promise<{ settled: string[] }>;
  projectViewers: (projectId: string) => string[];
  orgs?: () => OrgDatabase[];
  now?: () => number;
}

export function createStripeConnectionWatch(deps: StripeWatchDeps) {
  const now = deps.now ?? Date.now;
  const orgs = deps.orgs ?? openOrgDatabases;
  let running = false;

  /** Keys of an organization that is gone are not kept. */
  function forgetGoneOrganizations(): void {
    const known = new Set(orgs().map((o) => o.orgId));
    for (const orgId of listStripeConnectionOrgs()) {
      if (known.has(orgId)) continue;
      for (const projectId of listStripeProjects(orgId)) forgetStripe({ orgId, projectId });
    }
  }

  const sending = new Set<string>();

  async function sendNotices(only?: string): Promise<void> {
    for (const n of listUnsentStripeNotices()) {
      if ((only && n.sourceKey !== only) || sending.has(n.sourceKey)) continue;
      sending.add(n.sourceKey);
      try {
        const org = orgs().find((o) => o.orgId === n.orgId);
        if (!org?.handle) continue;
        await runInOrg({ orgId: n.orgId, handle: org.handle }, async () => {
          const project = deps.findProject(n.projectId);
          // Nobody is left to tell.
          if (!project) return markStripeNoticeSent(n.sourceKey, now());
          const owner = project.autonomy?.ownerUserId;
          const notifyUserIds = owner ? [owner] : deps.projectViewers(n.projectId);
          const { settled } = await deps.notify({
            ...{ type: STRIPE_CONNECTION_EVENT, projectId: n.projectId, sourceKey: n.sourceKey },
            ...{ title: n.title, message: n.body, notifyUserIds },
          });
          if (notifyUserIds.every((id) => settled.includes(id))) {
            markStripeNoticeSent(n.sourceKey, now());
          }
        });
      } catch (err) {
        console.error(`[stripe] a notice about ${n.projectId} was not sent:`, err);
      } finally {
        sending.delete(n.sourceKey);
      }
    }
  }

  return {
    /** Send one notice that was just stored. Never throws. */
    async sendNotice(sourceKey: string): Promise<void> {
      await sendNotices(sourceKey).catch((err: unknown) =>
        console.error('[stripe] a notice waits for the next round:', err),
      );
    },

    /** Never throws. */
    async tick(): Promise<void> {
      if (running) return;
      running = true;
      try {
        forgetGoneOrganizations();
        for (const c of listDueStripeConnections(now()))
          await checkStripeConnection(c, c.mode, now);
        // Not once a day: nobody may be able to pay until it is over.
        for (const c of listRefusedStripeConnections()) await lookAtRefusals(c, now);
        await sendNotices();
      } catch (err) {
        console.error('[stripe] the round failed:', err);
      } finally {
        running = false;
      }
    },
  };
}
