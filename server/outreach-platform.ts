/**
 * What outreach uses of the world outside, behind one interface, so that tests and the test
 * data of a preview put stand-ins in its place. Nothing here decides what may be sent.
 */
import { orgIdOfHandle } from './org-databases.js';
import { currentDbHandle } from './db.js';
import {
  mailboxOf,
  repliersIn,
  sendFromGmail,
  type OutgoingMessage,
  type OutreachMailbox,
  type SendOutcome,
} from './outreach-gmail.js';
import {
  submitDirectoryEntry,
  type DirectoryEntry,
  type DirectoryOutcome,
} from './outreach-directory.js';
import { readPublicPage } from './outreach-pages.js';
import {
  mailStatus,
  readAnnouncement,
  recheckAnnouncement,
  submitAnnouncement,
  type MailResult,
} from './preview/production-email.js';
import { getSender } from './preview/production-email-store.js';
import { addressLabelOrNull } from './preview/production-domains-store.js';
import { publicUrlOf, servedNames } from './preview/production-domains.js';
import { secondaryHubReason } from './second-hub.js';
import type { AppConfig, Project } from './types.js';
import { hostOfUrl } from './outreach-platforms.js';

let config: Pick<AppConfig, 'googleOAuth'> = { googleOAuth: null };
/** Call it once at boot. */
export const initOutreachPlatform = (c: Pick<AppConfig, 'googleOAuth'>): void => void (config = c);

/** A second Hub has a copy of the live one's drafts and must not send them as well. */
const notHere = (): string | null => {
  const second = secondaryHubReason();
  return second && `Only the live Hub sends anything, and ${second}.`;
};

export interface OutreachPlatform {
  mailbox: (userId: string | null) => OutreachMailbox;
  sendMessage: (message: OutgoingMessage) => Promise<SendOutcome>;
  repliers: (args: Parameters<typeof repliersIn>[1]) => Promise<string[]>;
  readPage: (url: string) => Promise<string>;
  submitEntry: (entry: DirectoryEntry) => Promise<DirectoryOutcome>;
  /** Why the app cannot send an announcement, or null. */
  announcementProblem: (project: Project) => string | null;
  /** How many people an announcement would go to now. Null: not known. */
  announcementRecipients: (project: Project) => number | null;
  submitAnnouncement: (args: {
    project: Project;
    subject: string;
    text: string;
    allowedBy: string;
    allowedFor: string | null;
    authority: string;
  }) => MailResult<{ id: string }>;
  readAnnouncement: typeof readAnnouncement;
  /** Takes one back that what allowed it is gone for, while that is possible. */
  recheckAnnouncement: typeof recheckAnnouncement;
  /** Every host the app answers at, the one to link to first. Empty: it has no address. */
  ownHosts: (projectId: string) => string[];
}

const real: OutreachPlatform = {
  mailbox: mailboxOf,
  sendMessage(message) {
    const error = notHere();
    return error
      ? Promise.resolve({ sent: false, sure: true, again: false, error })
      : sendFromGmail(config, message);
  },
  repliers: (args) => (notHere() ? Promise.resolve([]) : repliersIn(config, args)),
  readPage: readPublicPage,
  submitEntry(entry) {
    const reason = notHere();
    return reason
      ? Promise.resolve({ submitted: false, sure: true, reason })
      : submitDirectoryEntry(entry);
  },
  announcementProblem(project) {
    const key = { orgId: orgIdOfHandle(currentDbHandle()), projectId: project.id };
    const { state, detail } = mailStatus(key);
    return state === 'ready' || state === 'limited' ? null : detail;
  },
  announcementRecipients(project) {
    const key = { orgId: orgIdOfHandle(currentDbHandle()), projectId: project.id };
    return getSender(key)?.subscribers ?? null;
  },
  submitAnnouncement: (args) => submitAnnouncement({ ...args, askedBy: 'the outreach agent' }),
  readAnnouncement,
  recheckAnnouncement,
  ownHosts(projectId) {
    const key = { orgId: orgIdOfHandle(currentDbHandle()), projectId };
    addressLabelOrNull(key, Date.now());
    const main = hostOfUrl(publicUrlOf(projectId, key.orgId) ?? '');
    return main ? [...new Set([main, ...servedNames(key).domains.map((d) => d.hostname)])] : [];
  },
};

export const outreachPlatform: OutreachPlatform = { ...real };

/** Stand-ins for the preview's test data and for tests. Returns a function that puts the real ones back. */
export function setOutreachPlatform(standIns: Partial<OutreachPlatform>): () => void {
  Object.assign(outreachPlatform, standIns);
  return () => void Object.assign(outreachPlatform, real);
}
