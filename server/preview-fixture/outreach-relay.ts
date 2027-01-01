/**
 * The mail relay of three preview projects whose news is queued without anybody being asked.
 * A preview has no relay, so this stands in for one that was away: it counts the recipients
 * only after the owner changed what had allowed the news, and tells the Hub the way the real
 * one does (`recordRelayReport`). It sends nothing.
 */
import { asksPersonFor } from '../always-ask.js';
import { APP_ANNOUNCEMENT } from '../always-ask-kinds.js';
import type { RelayReport } from '../mail-relay/mail-wire.js';
import { getActiveOrgId } from '../orgs.js';
import { listDomainRecords, listDomains } from '../preview/production-domains-store.js';
import { MAIL_RECORDS, recordRelayReport } from '../preview/production-email.js';
import {
  getAnnouncement,
  getMailState,
  listOpenAnnouncements,
  listSenders,
  markAnnouncementAsked,
  type Announcement,
} from '../preview/production-email-store.js';
import { findProject } from '../project-model.js';
import type { Project } from '../types.js';

const LOOK_MS = 5_000;
const AWAY_MS = 20_000;
export const queuedNewsId = (projectId: string): string => `fixture-${projectId}-queued`;

const QUEUED: Record<string, (project: Project) => boolean> = {
  'self-running-outreach-queued-ask': (p) => asksPersonFor(p, APP_ANNOUNCEMENT),
  'self-running-outreach-queued-pause': (p) => p.autonomy!.paused,
  'self-running-outreach-queued-takeover': (p) => (p.autonomy!.ownerChanges ?? []).length > 0,
};

type Told = RelayReport['announcements'][number];
const keyOf = (a: { orgId: string; projectId: string }) => `${a.orgId}/${a.projectId}`;
const tell = (a: Announcement, state: Told['state']): Told => ({
  ...{ id: a.id, key: keyOf(a), state, subject: a.subject, text: a.text },
  ...{ recipients: a.recipients ?? 31, sent: a.sent, createdAt: a.createdAt },
});

/** With everything else the Hub knows left as it is. */
function report(announcements: Told[]): void {
  const named = new Set(announcements.map((a) => a.id));
  const others = listOpenAnnouncements().filter((a) => !named.has(a.id));
  for (const a of others) if (a.state === 'waiting') markAnnouncementAsked(a.id);
  recordRelayReport(
    {
      account: JSON.parse(getMailState('account') ?? 'null') as RelayReport['account'],
      ...{ problem: null, apps: [], messages: [] },
      domains: listSenders().flatMap((s) => {
        const domain = listDomains(s).find((d) => d.hostname === s.domain);
        if (!domain) return [];
        const records = listDomainRecords(domain.id).filter((r) => r.source === MAIL_RECORDS);
        return {
          ...{ key: keyOf(s), hostname: domain.hostname, problem: s.domainProblem },
          ...{ verified: s.domainVerified, records: records as never },
        };
      }),
      announcements: [
        ...others
          .filter((a) => a.relayOpen)
          .map((a) => tell(a, a.state === 'sending' ? 'sending' : 'waiting')),
        ...announcements,
      ],
    },
    { projectIn: (_org, id) => findProject(id) },
  );
}

export function startQueuedNewsRelay(): void {
  const changedAt = new Map<string, number>();
  const reported = new Set<string>();
  const look = (projectId: string): void => {
    const project = findProject(projectId);
    const a = getAnnouncement(queuedNewsId(projectId));
    if (!project?.autonomy || a?.orgId !== getActiveOrgId()) return;
    if (!changedAt.has(a.id) && QUEUED[projectId]!(project)) changedAt.set(a.id, Date.now());
    if (Date.now() - (changedAt.get(a.id) ?? Infinity) < AWAY_MS || !changedAt.has(a.id)) return;
    if (!reported.has(a.id)) {
      reported.add(a.id);
      report([tell(a, 'waiting')]);
    } else if (a.relayOpen && a.state === 'allowed') report([tell(a, 'sending')]);
    else if (a.relayOpen && a.state === 'sending') report([tell({ ...a, sent: 31 }, 'sent')]);
    else if (a.relayOpen && a.state !== 'waiting') report([tell(a, 'denied')]);
  };
  setInterval(() => {
    for (const id of Object.keys(QUEUED)) {
      try {
        look(id);
      } catch (err) {
        console.error(`[preview-fixture] the stand-in relay failed for ${id}:`, err);
      }
    }
  }, LOOK_MS).unref();
}
