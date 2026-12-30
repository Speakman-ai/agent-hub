/**
 * Tell people what the relay reported and when it has gone silent, and delete what is
 * kept for a time only. Nothing here sends mail.
 */
import { runInOrg } from '../org-context.js';
import { openOrgDatabases, type OrgDatabase } from '../org-databases.js';
import { secondaryHubReason } from '../second-hub.js';
import type { Project } from '../types.js';
import { PRODUCTION_EMAIL_EVENT } from './production-email-event.js';
import { mailSetup, publicMail } from './production-email-settings.js';
import {
  getMailState,
  listSenders,
  listUnsentNotices,
  markNoticeSent,
  pruneMail,
  setMailState,
} from './production-email-store.js';
import { RELAY_SILENCE_MS, removeProductionEmail } from './production-email.js';
import { clearPoolNotice, raisePoolNotice } from './production-host-pool.js';

const DAY = 24 * 60 * 60_000;
const KEEP_MS = { messages: 40 * DAY, sink: 7 * DAY, environments: 90 * DAY };
const SILENT_NOTICE = 'mail_relay_silent';

/**
 * Delete what is kept for a time only. Test environments fill the sink on any Hub with
 * a public address, so this needs no relay and runs in a second Hub too.
 */
export function deleteOldMail(now = Date.now()): void {
  try {
    pruneMail({
      messages: now - KEEP_MS.messages,
      sink: now - KEEP_MS.sink,
      environments: now - KEEP_MS.environments,
    });
  } catch (err) {
    console.error('[production-email] deleting old mail failed:', err);
  }
}

export interface ProductionEmailWatchDeps {
  /** In the organization that is active while it is called. */
  findProject: (id: string) => Project | null;
  notify: (event: Record<string, unknown>) => Promise<{ settled: string[] }>;
  projectViewers: (projectId: string) => string[];
  orgs?: () => OrgDatabase[];
  now?: () => number;
}

export function createProductionEmailWatch(deps: ProductionEmailWatchDeps) {
  const now = deps.now ?? Date.now;
  const orgs = deps.orgs ?? openOrgDatabases;
  const startedAt = now();
  let running = false;

  async function sendNotices(): Promise<void> {
    for (const n of listUnsentNotices()) {
      const org = orgs().find((o) => o.orgId === n.orgId);
      if (!org?.handle) continue;
      await runInOrg({ orgId: n.orgId, handle: org.handle }, async () => {
        const project = deps.findProject(n.projectId);
        // Nobody is left to tell.
        if (!project) return markNoticeSent(n.sourceKey, now());
        const owner = project.autonomy?.ownerUserId;
        const notifyUserIds = owner ? [owner] : deps.projectViewers(n.projectId);
        const { settled } = await deps.notify({
          ...{ type: PRODUCTION_EMAIL_EVENT, projectId: n.projectId, sourceKey: n.sourceKey },
          ...{ title: n.title, message: n.body, notifyUserIds },
        });
        if (notifyUserIds.every((id) => settled.includes(id))) markNoticeSent(n.sourceKey, now());
      });
    }
  }

  function watchRelay(): void {
    const mail = publicMail();
    setMailState('public', mail && JSON.stringify(mail));
    const seen = Number(getMailState('last_seen_at') ?? 0);
    if (mailSetup().state !== 'ready' || now() - seen < RELAY_SILENCE_MS) {
      return clearPoolNotice(SILENT_NOTICE);
    }
    // It cannot have been in contact while the Hub was down.
    if (now() - startedAt < RELAY_SILENCE_MS) return;
    raisePoolNotice(
      SILENT_NOTICE,
      'The mail relay is not in contact with the Hub',
      seen
        ? 'If its machine runs, apps go on sending sign-in mail. Announcements, new apps and domains wait until it is back.'
        : 'It has never been in contact, so no production app can send mail. Check that the machine started, that its token is the one in the Hub, and that it reaches the public address of the Hub.',
      now(),
    );
  }

  return {
    /** Never throws. */
    async tick(): Promise<void> {
      if (secondaryHubReason() || running) return;
      running = true;
      try {
        watchRelay();
        const known = new Set(orgs().map((o) => o.orgId));
        for (const s of listSenders()) {
          if (!known.has(s.orgId)) removeProductionEmail(s.projectId, s.orgId);
        }
        await sendNotices();
      } catch (err) {
        console.error('[production-email] the round failed:', err);
      } finally {
        running = false;
      }
    },
  };
}
