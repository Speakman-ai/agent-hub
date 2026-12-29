/** The generated projects, people and amounts. Rows are made in hub-rows.ts. */

/** Changing it changes every generated row. */
export const BULK_SEED = 20261;

/**
 * Who owns what. `ownerId` stands for the Owner the Hub makes at its first start,
 * whose id is not known before; `accounts.ts` puts the real one in its place.
 */
export const BULK_USERS = {
  owner: { id: 'bulk-user-owner', role: 'Owner' },
  admin: {
    id: 'bulk-user-admin',
    role: 'Admin',
    username: 'team-admin@example.com',
    password: 'preview-team-admin',
  },
  user: {
    id: 'bulk-user-member',
    role: 'User',
    username: 'team-user@example.com',
    password: 'preview-team-user',
  },
} as const;

/** People nobody signs in as: they only have sessions. */
export const BULK_COLLEAGUES = [
  { id: 'bulk-user-colleague-1', username: 'avery.lindqvist@example.com', role: 'User' },
  { id: 'bulk-user-colleague-2', username: 'noor.haddad@example.com', role: 'User' },
  { id: 'bulk-user-colleague-3', username: 'tomasz.wrona@example.com', role: 'Admin' },
  {
    id: 'bulk-user-colleague-4',
    username: 'mei-ling.okonkwo-vandermeer@example.com',
    role: 'User',
  },
] as const;

export interface BulkProject {
  id: string;
  name: string;
  color: string;
  icon: string;
  agents: ReadonlyArray<{ key: string; name: string; role: string }>;
  /** Ids of the only people who can open it, next to Owners. Absent: everyone. */
  members?: readonly string[];
  cards: { done: number; todo: number; progress: number; canceled: number };
  epics: number;
  wiki: number;
  sessions: number;
  finalizeRuns: number;
  /** Of the newest Finalize runs, how many had a QA round with cases. */
  qaRounds: number;
}

const DEV = { key: 'dev', name: 'Dev', role: 'dev' };
const DOCS = { key: 'docs', name: 'Docs', role: 'docs' };
const REVIEWER = { key: 'reviewer', name: 'Reviewer', role: 'reviewer' };

/** The extremes are those of a Hub in use; the totals are smaller. */
export const BULK_PROJECTS: readonly BulkProject[] = [
  {
    id: 'harbor-ledger',
    name: 'Harbor Ledger',
    color: '#0EA5E9',
    icon: '⚓',
    agents: [DEV, DOCS, REVIEWER],
    cards: { done: 2600, todo: 340, progress: 14, canceled: 120 },
    epics: 90,
    wiki: 600,
    sessions: 1800,
    finalizeRuns: 2200,
    qaRounds: 120,
  },
  {
    id: 'orchard-planner',
    name: 'Orchard Planner',
    color: '#22C55E',
    icon: '🍏',
    agents: [DEV, REVIEWER],
    cards: { done: 380, todo: 90, progress: 6, canceled: 24 },
    epics: 12,
    wiki: 140,
    sessions: 320,
    finalizeRuns: 260,
    qaRounds: 30,
  },
  {
    id: 'payroll-restricted',
    name: 'Payroll (restricted)',
    color: '#EF4444',
    icon: '🔒',
    agents: [DEV],
    members: [BULK_USERS.admin.id],
    cards: { done: 20, todo: 12, progress: 2, canceled: 1 },
    epics: 2,
    wiki: 8,
    sessions: 14,
    finalizeRuns: 6,
    qaRounds: 0,
  },
  {
    id: 'long-names',
    name: 'International Warehouse Reconciliation and Supplier Settlement Platform (2nd generation)',
    color: '#F59E0B',
    icon: '🏗️',
    agents: [
      { ...DEV, name: 'Warehouse Reconciliation Full-Stack Engineer for the Northern Region' },
    ],
    cards: { done: 9, todo: 5, progress: 1, canceled: 0 },
    epics: 1,
    wiki: 3,
    sessions: 6,
    finalizeRuns: 0,
    qaRounds: 0,
  },
  {
    id: 'empty-project',
    name: 'Empty project',
    color: '#64748B',
    icon: '📭',
    agents: [DEV],
    cards: { done: 0, todo: 0, progress: 0, canceled: 0 },
    epics: 0,
    wiki: 0,
    sessions: 0,
    finalizeRuns: 0,
    qaRounds: 0,
  },
];

/** The extreme records, by the name to look for. All are in Harbor Ledger. */
export const BULK_LANDMARKS = {
  /** 4,000 messages, a third of them with tool calls. */
  longestSession: 'Longest session: reconcile the yearly ledger',
  /** One message of 400,000 characters. */
  longestMessage: 'Longest message: paste of the whole import log',
  mixedSession: 'Mixed content: wide tables, code, emoji and right-to-left text',
  /** 600 comments and a description of 30,000 characters. */
  busiestCard: 'Card with 600 comments',
  /** Goes on for 700 characters. */
  longTitleStart: 'Card with a very long title',
  /** 450,000 characters. */
  longestPage: 'Longest page: ledger field reference',
  mixedPage: 'Mixed content on one page',
} as const;

/** Messages of the longest sessions; the others have a few each. */
export const LONG_SESSIONS = [
  { name: BULK_LANDMARKS.longestSession, messages: 4000 },
  { name: 'Move the invoice import to the new queue', messages: 1300 },
  { name: 'Find out why the monthly report is slow', messages: 750 },
  { name: 'Rebuild the settings pages', messages: 520 },
] as const;

export const bulkAgentId = (projectId: string, key: string) => `${projectId}-${key}`;
