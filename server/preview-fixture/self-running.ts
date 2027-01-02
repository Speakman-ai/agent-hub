/**
 * Projects created with the self-running option, which New Project does not offer yet:
 *
 *   - one paused for good, and one where the option is off and a pause was kept;
 *   - a supervised one, with two epics an agent asked to start, which wait for the
 *     Owner (one to allow, one to deny), and one nobody started;
 *   - a running one, whose epic finished while its manager was busy and the
 *     project was then paused and resumed (`finishEpicWhilePaused`), and with an
 *     epic an agent started that keeps running. An agent asked to deploy it to
 *     production, which waits for the Owner because the project always asks;
 *   - one whose runs today cost as much as its daily model spend cap, and one
 *     whose runs did so yesterday, so its epic is offered today;
 *   - one whose runs cost its monthly cap on the last day of last month;
 *   - three for the Costs page: a month of figures, one at 82% and one at its monthly
 *     total cap (`project-costs.ts`);
 *   - two for the Reports page: one with three weekly reports (`operations-reports.ts`)
 *     and one whose report schedule nobody changed;
 *   - one with nothing spent, where the message "write a long reply" and the
 *     summary of its answer cost $4.50 of its $5 cap (`fake-agent-cli.sh`);
 *   - two whose agent runs on Cursor, with nothing spent, one of them without an
 *     output count on its runs (`fake-cursor-cli.sh`). An ordinary project with
 *     such an agent is made here too;
 *   - one with a single Cursor run today on a model that has no list price, which
 *     nobody can start: every Cursor model on offer has one;
 *   - a supervised one with no cap and a run whose cost nobody reported, for
 *     changing its Autonomy settings;
 *   - two whose owner is gone, one removed and one who can no longer open it, each
 *     with an epic the Owner started and nothing offered. In the second an agent
 *     asked to send something, which waits for the person who lost access;
 *   - two more whose owner lost access, each with an answer that is held until
 *     someone takes over: a request to send nobody answered for a day, and a
 *     production deploy that person allowed;
 *   - one each for a deploy a schedule or a merge asked for, a deploy nobody
 *     answered for a day, an agent that asks to send, and one that asks from a
 *     session on a computer that is not connected (`always-ask.ts`);
 *   - one each for a deploy and a request to send that the Owner allowed, where the
 *     answer could not be passed on, and one for a request whose session is gone;
 *   - one on a repository this Hub hosts, for an unattended setup of its CI:
 *     `fake-agent-cli.sh` ends that run with a setup record;
 *   - four for the Setup list: everything set up that can be, as created, one with a
 *     setup run that stopped, and one whose CI config was deleted after its setup
 *     completed (`setup-status.ts`). The first also has recordings of its app, and so
 *     has the ordinary project Harbor Ledger (`recordings.ts`);
 *   - five with an unattended setup whose change is in Finalize: two that stay there,
 *     one that waits for a credential and one with a disputed review, which the Hub
 *     stops, and one that asked while another organization was active (`setup-in-finalize.ts`);
 *   - one with deploys whose app was checked: verified, rolled back and unhealthy
 *     (`deploy-health.ts`);
 *   - five of the ones above with a production app, one in each state, four of them
 *     with a custom domain, and one whose agent asked for a domain, which waits for
 *     the Owner (`production-environment.ts`);
 *   - three of the ones above with email: an announcement that waits and test mail, the
 *     daily limit reached, announcements stopped (`production-email.ts`);
 *   - the paused one also with deploys of its production app: verified, switched
 *     back, and one whose migration failed (`production-deploys.ts`);
 *   - one whose live production app has a deploy that waits for approval;
 *   - four of the ones above with a production database: ready, full with a failed
 *     restore test, being created and failed (`production-database.ts`);
 *   - one with goals, one whose goals file is malformed, and one made from a
 *     description (`project-goals.ts`);
 *   - ten that are being launched or were: three waiting for the plan to be approved (to
 *     allow, to deny, and to change the level of), one waiting for its first deploy to be
 *     allowed, live, stopped, paused and at its spend cap, and two whose repository
 *     was still being created when a pause or the spend cap came (`launch-runs.ts`);
 *   - three with visits of their app by source: one with a report, one that only its
 *     members can open, and one whose product owner reads them (`visitor-sources.ts`);
 *   - seven whose product owner plans the next epic by itself after the boot, or may not
 *     because one is running (`product-owner.ts`);
 *   - twenty-one with drafts of an outreach agent, or about to get some (`outreach-drafts.ts`);
 *   - eleven for security: a scan that finds something critical, scans after a deploy, a
 *     critical finding on a paused project and on one at its cap, a week in the evidence
 *     log, and six whose merged fix stands in different ways (`security.ts`);
 *   - eleven whose live site is looked at after a deploy by hand: one complete, four with one
 *     thing missing, one that its second deploy repairs, and five with a file too long to
 *     read. And one whose visitors are being moved to another version (`outreach.ts`);
 *   - fifteen for the Payments settings: four with no Stripe account, two whose agent asked to
 *     disconnect it, one whose key stopped working, one with Managed Payments off, three
 *     whose product owner did something about a price, one whose account took the place of
 *     another, two whose account is slow to answer, and one whose Hub key cannot write
 *     (`stripe.ts`);
 *   - four for the billing tickets and their checks: a launch planned with a Stripe account,
 *     a pricing page that leaves out a plan, an app whose test event unlocks nothing, and one
 *     with everything (`billing-baseline.ts`). One more gets its account only by hand, and
 *     its product owner plans billing then (`product-owner.ts`);
 *   - nine with a Stripe account that sells something: with goals measured by it, for
 *     members only and at a loss, with a report, in euros, one Stripe does not answer for,
 *     one whose product owner reads it, one with a refund, a dispute and a failed renewal,
 *     one with too many disputes and one with few (`revenue.ts`);
 *   - one with a request left waiting while the Hub had another organization
 *     active, and in that second organization one whose agent asks to send.
 *
 * Through the routes, signed in as the Owner: only project creation stores the
 * option, and it refuses an agent's key.
 */
import { existsSync } from 'node:fs';
import path from 'node:path';
import { getDb, getStmts } from '../db.js';
import { AGENT_HUB_SESSION_ID_HEADER } from '../kanban-caller-session.js';
import type { BroadcastFn, KanbanEpicRow } from '../types.js';
import {
  askedBefore,
  OTHER_ORGANIZATION,
  inOtherOrganization,
  seedProductionDeploy,
  seedRequestToSend,
  type SeedDeploy,
  type SeedSend,
} from './always-ask.js';
import {
  commitGoals,
  seedDescribedProject,
  seedGoalMeasures,
  type SeedGoals,
} from './project-goals.js';
import {
  BILLING_PROJECTS,
  seedBilling,
  startBillingChecks,
  type SeedBilling,
} from './billing-baseline.js';
import { seedDeployHealth } from './deploy-health.js';
import { seedProductionDatabase } from './production-database.js';
import { seedLostDomainMail, seedProductionEmail } from './production-email.js';
import { seedProductionDeploys, seedStartedApp } from './production-deploys.js';
import { seedProductionObservations } from './production-observations.js';
import {
  seedBrokenStylesPage,
  seedMenuPage,
  seedOddAddressesPage,
  seedOffersPage,
  seedRecordings,
  seedSignUpVisit,
} from './recordings.js';
import { commitSetupFiles, seedSetupStatus, type SeedSetup } from './setup-status.js';
import { seedLaunchRun, type SeedLaunch } from './launch-runs.js';
import {
  seedOutreachDrafts,
  seedOutreachReport,
  startOutreachStandIns,
  type SeedOutreachDrafts,
} from './outreach-drafts.js';
import { seedProductOwner, type SeedProductOwner } from './product-owner.js';
import {
  OUTREACH_PROJECTS,
  commitOutreachFeatures,
  seedOutreach,
  type SeedOutreach,
} from './outreach.js';
import { seedSetupInFinalize, type SeedSetupInFinalize } from './setup-in-finalize.js';
import {
  SECURITY_PROJECTS,
  guardsOrders,
  commitFeatureMap,
  seedSecurity,
  startSecurityStandIns,
  type SeedSecurity,
} from './security.js';
import {
  REVENUE_HISTORY_PROJECTS,
  seedRevenueHistory,
  type SeedRevenueHistory,
} from './revenue-history.js';
import {
  REVENUE_PROJECTS,
  keepReadingRevenue,
  seedQuotedButtonRequest,
  seedRevenue,
  type SeedRevenue,
} from './revenue.js';
import { seedOrdinaryRefusal, seedStripe, startStripeStandIn, type SeedStripe } from './stripe.js';
import { seedTicketReleases } from './ticket-releases.js';
import {
  ASKS_FOR_DOMAIN,
  seedProductionDomain,
  seedTakenAddresses,
  seedProductionEnvironment,
  COMMIT as PRODUCTION_COMMIT,
} from './production-environment.js';
import {
  COST_EPICS,
  SEEDED_TOTAL_CAP_USD,
  seedProjectCosts,
  type SeedCosts,
} from './project-costs.js';
import {
  REPORTS_OFF_PROJECT,
  REPORTS_PROJECT,
  seedOperationsReports,
} from './operations-reports.js';
import {
  SIGN_UP_PROJECTS,
  SOURCES_PLANNED_PROJECT,
  SOURCES_PRIVATE_PROJECT,
  SOURCES_PROJECT,
  commitSignUpPage,
  seedVisitorSources,
} from './visitor-sources.js';
import { createCheckout, createEmptyRepository } from './bulk/create-hub.js';
import { BULK_COLLEAGUES, BULK_USERS } from './bulk/projects.js';
import { PRODUCTION_DEPLOY, asksPersonFor, describeAlwaysAsk } from '../always-ask-kinds.js';
import { findProject, saveProjects } from '../project-model.js';
import { createSpendRecorder } from '../spend-ledger.js';
import type { HubRequest } from './seed.js';

interface SeedEpic {
  name: string;
  description?: string;
  phase: string;
  ticket: string;
  /** Default "To Do". */
  column?: string;
  /** What happens to it once it is made. */
  then?: 'agent-starts' | 'person-starts' | 'finishes-while-paused';
}

type SpentWhen = 'today' | 'yesterday' | 'last-month';

/** One epic per case that changes its ticket. */
const PAUSED_EPICS: SeedEpic[] = [
  { name: 'Weekly summary', phase: 'Build', ticket: 'Send the weekly summary on Mondays' },
  { name: 'Start a ticket by hand', phase: 'Build', ticket: 'Add a footer to the start page' },
];

const SUPERVISED_EPICS: SeedEpic[] = [
  {
    name: 'Agent asked to start',
    phase: 'Build',
    ticket: 'Show the opening hours on the start page',
    then: 'agent-starts',
  },
  {
    name: 'Agent asked to start, to deny',
    phase: 'Build',
    ticket: 'Show the phone number on the start page',
    then: 'agent-starts',
  },
  { name: 'Waiting for approval', phase: 'Build', ticket: 'Add a contact form' },
];

/** `fake-agent-cli.sh` answers slowly for this epic, so its manager is busy for a while. */
const ACTIVE_EPICS: SeedEpic[] = [
  {
    name: 'Finished while paused',
    phase: 'Build',
    ticket: 'Compress the start page images',
    // Not To Do: the manager would be offered it.
    column: 'In Progress',
    then: 'finishes-while-paused',
  },
  // Its ticket stays In Progress, so the epic never completes.
  {
    name: 'Started by an agent',
    phase: 'Build',
    ticket: 'Show the opening hours in the footer',
    column: 'In Progress',
    then: 'agent-starts',
  },
];

const CAPPED_EPICS: SeedEpic[] = [
  {
    name: 'Held by the spend cap',
    phase: 'Build',
    ticket: 'Add a dark theme',
    then: 'person-starts',
  },
];

/** `fake-agent-cli.sh` reports a small cost for this epic, or its manager's turns would fill the cap. */
const CAPPED_YESTERDAY_EPICS: SeedEpic[] = [
  {
    name: 'Free again after the spend cap',
    phase: 'Build',
    ticket: 'Add a search box to the start page',
    then: 'person-starts',
  },
];

/** Its ticket stays In Progress, so it runs for good. */
const REPORTS_EPICS: SeedEpic[] = [
  {
    name: 'Gift cards',
    description: 'Guests buy a gift card on the site and pay with it at the table.',
    phase: 'Build',
    ticket: 'Sell a gift card on the start page',
    column: 'In Progress',
    then: 'person-starts',
  },
];

/** Nothing starts them: the seed records who did. */
const COSTS_EPICS: SeedEpic[] = [
  { name: COST_EPICS.person, phase: 'Build', ticket: 'Add an order button' },
  { name: COST_EPICS.agent, phase: 'Build', ticket: 'Load the start page images later' },
];

/** Its ticket stays In Progress, so it runs while a scan finds something. */
const SECURITY_EPICS: SeedEpic[] = [
  {
    name: 'Opening hours',
    phase: 'Build',
    ticket: 'Show the opening hours on every page',
    column: 'In Progress',
    then: 'person-starts',
  },
];

/** Once its ticket is done the outreach agent has news. */
const OUTREACH_EPICS: SeedEpic[] = [
  {
    name: 'List of stops',
    description: 'Traders see the stops of tomorrow in the order the van drives.',
    phase: 'Build',
    ticket: 'Print the list of stops',
    column: 'In Progress',
    then: 'person-starts',
  },
];

const OWNER_GONE_EPICS: SeedEpic[] = [
  {
    name: 'Held until someone takes over',
    phase: 'Build',
    ticket: 'Add an about page',
    then: 'person-starts',
  },
];

const PROJECTS: Array<{
  id: string;
  name: string;
  color: string;
  icon: string;
  level?: 'supervised';
  /** People besides the Owner who can open it. */
  members?: string[];
  /** Why it is paused; without one it is not. */
  reason?: string;
  epics: SeedEpic[];
  /** Created without the option. */
  ordinary?: boolean;
  /** The engine of its Dev agent, Claude Code unless given. */
  engine?: 'cursor-agent';
  off?: boolean;
  /** USD per UTC day, 100 unless given. Null: no cap. */
  dailyCap?: number | null;
  monthlyCap?: number;
  /** USD per UTC month for model, hosting and database together. */
  totalCap?: number;
  /** What its Costs page shows. */
  costs?: SeedCosts;
  /** What its earlier run cost, null when it reported nothing, and how many UTC days ago that was. */
  spent?: { usd: number | null; when: SpentWhen; cursorModel?: string };
  /** A production deploy no person started, which waits for one. */
  deploy?: SeedDeploy;
  /** Deploys with a health check, the last of which paused it. */
  deployHealth?: true;
  /** An agent asked to send something the Owner once always allowed. */
  asksToSend?: SeedSend;
  /** Its repository is hosted here, which work that ships through Finalize needs. */
  hosted?: true;
  /** The goals file it has. */
  goals?: SeedGoals;
  /** What its Setup list shows. */
  setup?: SeedSetup;
  /** Where its launch is. */
  launch?: SeedLaunch;
  /** What its product owner planned, or is about to. */
  productOwner?: SeedProductOwner;
  /** What its outreach agent wrote, or is about to. */
  outreachDrafts?: SeedOutreachDrafts;
  /** Who it runs as instead of the Owner, who made it. */
  ownedBy?: string;
  /** What its Security page and evidence log show. */
  security?: SeedSecurity;
  /** Visits of its app were counted. */
  sources?: true;
  /** What its live site has, which is looked at after a deploy by hand. */
  outreach?: SeedOutreach;
  /** A person took production deploys off the always-ask list. */
  deploysFreely?: true;
  /** What its Stripe account earned. */
  revenue?: SeedRevenue;
  /** A Stripe account with a past (`revenue-history.ts`). */
  revenueHistory?: SeedRevenueHistory;
  /** What its app has of the billing baseline. */
  billing?: SeedBilling;
  /** What its Payments settings show. */
  stripe?: SeedStripe;
  /** An unattended setup of it is in Finalize. */
  setupInFinalize?: SeedSetupInFinalize;
  /** Who it ran as, set once it exists: no route can store someone else. */
  goneOwnerId?: string;
}> = [
  // First: it switches organization, which no running epic may see.
  {
    id: 'self-running-switched',
    name: 'Self-running (asked before a switch)',
    color: '#0EA5E9',
    icon: '🔁',
    level: 'supervised',
    epics: [],
    asksToSend: 'after-switch',
  },
  // Here for the same reason.
  {
    id: 'self-running-finalizing-switched',
    name: 'Self-running (setup asked during a switch)',
    color: '#14B8A6',
    icon: '🔀',
    level: 'supervised',
    epics: [],
    hosted: true,
    setupInFinalize: 'switched',
  },
  {
    id: 'self-running-paused',
    name: 'Self-running (paused)',
    color: '#8B5CF6',
    icon: '⏸️',
    reason: 'Paused in the test data.',
    epics: PAUSED_EPICS,
  },
  {
    id: 'self-running-off',
    name: 'Self-running (turned off)',
    color: '#64748B',
    icon: '⏹️',
    reason: 'Paused before the option was turned off.',
    epics: [],
    off: true,
  },
  {
    id: 'self-running-supervised',
    name: 'Self-running (supervised)',
    color: '#0EA5E9',
    icon: '👀',
    level: 'supervised',
    // An Admin sets up a background agent in it.
    members: [BULK_USERS.admin.id],
    epics: SUPERVISED_EPICS,
  },
  {
    id: 'self-running-active',
    name: 'Self-running (active)',
    color: '#22C55E',
    icon: '▶️',
    epics: ACTIVE_EPICS,
    deploy: 'agent',
  },
  {
    id: 'self-running-setup',
    name: 'Self-running (unattended setup)',
    color: '#84CC16',
    icon: '🧰',
    epics: [],
    hosted: true,
  },
  // The Admin may start a setup in these, the User only sees the list.
  {
    id: 'self-running-setup-ready',
    name: 'Self-running (all set up)',
    color: '#22C55E',
    icon: '✅',
    level: 'supervised',
    members: [BULK_USERS.admin.id, BULK_USERS.user.id],
    epics: [],
    hosted: true,
    setup: 'ready',
  },
  {
    id: 'self-running-setup-fresh',
    name: 'Self-running (nothing set up)',
    color: '#0EA5E9',
    icon: '🌱',
    level: 'supervised',
    members: [BULK_USERS.admin.id, BULK_USERS.user.id],
    epics: [],
    hosted: true,
    setup: 'fresh',
  },
  {
    id: 'self-running-setup-stopped',
    name: 'Self-running (setup stopped)',
    color: '#F97316',
    icon: '🛑',
    level: 'supervised',
    members: [BULK_USERS.admin.id, BULK_USERS.user.id],
    epics: [],
    hosted: true,
    setup: 'stopped',
  },
  {
    id: 'self-running-setup-deleted',
    name: 'Self-running (checks deleted)',
    color: '#EF4444',
    icon: '🗑️',
    level: 'supervised',
    members: [BULK_USERS.admin.id, BULK_USERS.user.id],
    epics: [],
    hosted: true,
    setup: 'deleted',
  },
  // `fake-agent-cli.sh` knows what to ask in the first one.
  {
    id: 'self-running-finalizing-asks',
    name: 'Self-running (setup in Finalize, to ask in)',
    color: '#0EA5E9',
    icon: '❓',
    level: 'supervised',
    epics: [],
    hosted: true,
    setupInFinalize: 'asks',
  },
  {
    id: 'self-running-finalizing-quiet',
    name: 'Self-running (setup in Finalize, to leave there)',
    color: '#22C55E',
    icon: '⏳',
    level: 'supervised',
    epics: [],
    hosted: true,
    setupInFinalize: 'quiet',
  },
  {
    id: 'self-running-finalizing-credential',
    name: 'Self-running (setup in Finalize, asked for a token)',
    color: '#F59E0B',
    icon: '🔑',
    level: 'supervised',
    epics: [],
    hosted: true,
    setupInFinalize: 'credential',
  },
  {
    id: 'self-running-finalizing-disputed',
    name: 'Self-running (setup in Finalize, disputed review)',
    color: '#EF4444',
    icon: '⚖️',
    level: 'supervised',
    epics: [],
    hosted: true,
    setupInFinalize: 'disputed',
  },
  // A project per deploy, so that a case never changes what another one looks at.
  {
    id: 'self-running-scheduled',
    name: 'Self-running (scheduled deploy)',
    color: '#F59E0B',
    icon: '🗓️',
    level: 'supervised',
    epics: [],
    deploy: 'schedule',
  },
  {
    id: 'self-running-merged',
    name: 'Self-running (merged deploy)',
    color: '#EC4899',
    icon: '🔀',
    level: 'supervised',
    epics: [],
    deploy: 'merge',
  },
  {
    id: 'self-running-unanswered',
    name: 'Self-running (unanswered deploy)',
    color: '#EF4444',
    icon: '⌛',
    level: 'supervised',
    epics: [],
    deploy: 'merge-unanswered',
  },
  {
    id: 'self-running-sends',
    name: 'Self-running (asks to send)',
    color: '#14B8A6',
    icon: '✉️',
    level: 'supervised',
    epics: [],
    asksToSend: 'hub',
  },
  {
    id: 'self-running-computer',
    name: 'Self-running (asks from a computer)',
    color: '#0D9488',
    icon: '💻',
    level: 'supervised',
    epics: [],
    asksToSend: 'offline-computer',
  },
  {
    id: 'self-running-capped',
    name: 'Self-running (at its cap)',
    color: '#F59E0B',
    icon: '💰',
    epics: CAPPED_EPICS,
    dailyCap: 5,
    spent: { usd: 5, when: 'today' },
  },
  {
    id: 'self-running-capped-yesterday',
    name: 'Self-running (cap reached yesterday)',
    color: '#14B8A6',
    icon: '🌅',
    epics: CAPPED_YESTERDAY_EPICS,
    dailyCap: 5,
    spent: { usd: 5, when: 'yesterday' },
  },
  {
    id: 'self-running-capped-last-month',
    name: 'Self-running (cap reached last month)',
    color: '#8B5CF6',
    icon: '📅',
    epics: [],
    dailyCap: null,
    monthlyCap: 5,
    spent: { usd: 5, when: 'last-month' },
  },
  {
    id: 'self-running-costs',
    name: 'Self-running (costs)',
    color: '#10B981',
    icon: '🧾',
    level: 'supervised',
    members: [BULK_USERS.user.id],
    epics: COSTS_EPICS,
    totalCap: 500,
    costs: 'month',
  },
  {
    id: 'self-running-costs-warned',
    name: 'Self-running (82% of its total cap)',
    color: '#F59E0B',
    icon: '📈',
    epics: [],
    totalCap: SEEDED_TOTAL_CAP_USD,
    costs: 'warned',
  },
  {
    id: 'self-running-costs-capped',
    name: 'Self-running (at its total cap)',
    color: '#EF4444',
    icon: '🧱',
    epics: [],
    totalCap: SEEDED_TOTAL_CAP_USD,
    costs: 'capped',
  },
  {
    id: 'self-running-costs-corrected',
    name: 'Self-running (total cap cleared by the AWS bill)',
    color: '#22C55E',
    icon: '🧮',
    epics: [],
    totalCap: SEEDED_TOTAL_CAP_USD,
    costs: 'corrected',
  },
  {
    id: 'self-running-costs-provisional',
    name: 'Self-running (total cap, AWS bill not final)',
    color: '#F97316',
    icon: '⏳',
    epics: [],
    totalCap: SEEDED_TOTAL_CAP_USD,
    costs: 'provisional',
  },
  {
    id: REPORTS_PROJECT,
    name: 'Self-running (reports)',
    color: '#10B981',
    icon: '📰',
    epics: REPORTS_EPICS,
    totalCap: 500,
    deploy: 'merge',
  },
  {
    id: SOURCES_PROJECT,
    name: 'Self-running (sources)',
    color: '#0EA5E9',
    icon: '🧭',
    members: [BULK_USERS.user.id],
    epics: [],
    hosted: true,
    sources: true,
  },
  {
    id: SOURCES_PRIVATE_PROJECT,
    name: 'Self-running (sources, members only)',
    color: '#0EA5E9',
    icon: '🔐',
    members: [BULK_USERS.admin.id],
    epics: [],
    hosted: true,
    sources: true,
  },
  {
    id: SIGN_UP_PROJECTS.unmeasured,
    name: 'Self-running (sign-ups not measured)',
    color: '#0EA5E9',
    icon: '❔',
    members: [BULK_USERS.admin.id, BULK_USERS.user.id],
    epics: [],
    hosted: true,
    goals: 'visitors',
    sources: true,
  },
  {
    id: SIGN_UP_PROJECTS.none,
    name: 'Self-running (visits without a sign-up)',
    color: '#0EA5E9',
    icon: '0️⃣',
    members: [BULK_USERS.admin.id, BULK_USERS.user.id],
    epics: [],
    hosted: true,
    goals: 'visitors',
    sources: true,
  },
  {
    id: SIGN_UP_PROJECTS.quiet,
    name: 'Self-running (no visits this week)',
    color: '#0EA5E9',
    icon: '🌙',
    members: [BULK_USERS.admin.id, BULK_USERS.user.id],
    epics: [],
    hosted: true,
    goals: 'visitors',
    sources: true,
  },
  {
    id: SIGN_UP_PROJECTS.partly,
    name: 'Self-running (sign-ups partly measured)',
    color: '#0EA5E9',
    icon: '🌗',
    members: [BULK_USERS.admin.id, BULK_USERS.user.id],
    epics: [],
    hosted: true,
    goals: 'visitors',
    sources: true,
  },
  {
    id: SIGN_UP_PROJECTS.reported,
    name: 'Self-running (report, sign-ups not measured)',
    color: '#0EA5E9',
    icon: '🗒️',
    members: [BULK_USERS.admin.id, BULK_USERS.user.id],
    epics: [],
    hosted: true,
    goals: 'visitors',
    sources: true,
  },
  {
    id: 'self-running-reports-schedule',
    name: 'Self-running (report schedule)',
    color: '#0EA5E9',
    icon: '🗞️',
    level: 'supervised',
    // The Admin may change the schedule, the User only reads it.
    members: [BULK_USERS.admin.id, BULK_USERS.user.id],
    epics: [],
  },
  // `fake-agent-cli.sh` knows this id.
  {
    id: 'self-running-long-reply',
    name: 'Self-running (long reply)',
    color: '#6366F1',
    icon: '📝',
    epics: [],
    dailyCap: 5,
  },
  // `fake-cursor-cli.sh` and `fake-agent-cli.sh` know the ids of these two.
  {
    id: 'self-running-cursor',
    name: 'Self-running (Cursor)',
    color: '#0EA5E9',
    icon: '🧮',
    level: 'supervised',
    epics: [],
    dailyCap: 5,
    engine: 'cursor-agent',
  },
  {
    id: 'self-running-cursor-no-output',
    name: 'Self-running (Cursor, no output count)',
    color: '#64748B',
    icon: '❔',
    level: 'supervised',
    epics: [],
    dailyCap: 5,
    engine: 'cursor-agent',
  },
  {
    id: 'self-running-cursor-unlisted',
    name: 'Self-running (Cursor, unlisted model)',
    color: '#A855F7',
    icon: '🏷️',
    level: 'supervised',
    epics: [],
    dailyCap: 5,
    engine: 'cursor-agent',
    spent: { usd: null, when: 'today', cursorModel: 'unlisted-model' },
  },
  {
    id: 'ordinary-cursor',
    name: 'Ordinary (Cursor)',
    color: '#22C55E',
    icon: '🖱️',
    epics: [],
    ordinary: true,
    engine: 'cursor-agent',
  },
  {
    id: 'self-running-owner-removed',
    name: 'Self-running (owner removed)',
    color: '#EF4444',
    icon: '👻',
    members: [BULK_USERS.admin.id, BULK_USERS.user.id],
    epics: OWNER_GONE_EPICS,
    goneOwnerId: 'removed-account',
  },
  {
    id: 'self-running-owner-no-access',
    name: 'Self-running (owner lost access)',
    color: '#F97316',
    icon: '🚪',
    members: [BULK_USERS.admin.id, BULK_USERS.user.id],
    epics: OWNER_GONE_EPICS,
    asksToSend: 'hub',
    // Has an account, but is not a member of this project.
    goneOwnerId: BULK_COLLEAGUES[1]!.id,
  },
  {
    id: 'self-running-owner-gone-expired',
    name: 'Self-running (owner gone, request expired)',
    color: '#DC2626',
    icon: '⏰',
    members: [BULK_USERS.admin.id],
    epics: [],
    asksToSend: 'expired',
    goneOwnerId: BULK_COLLEAGUES[1]!.id,
  },
  {
    id: 'self-running-owner-gone-deploy',
    name: 'Self-running (owner gone, deploy allowed)',
    color: '#D97706',
    icon: '🚧',
    members: [BULK_USERS.admin.id],
    epics: [],
    deploy: 'merge-held',
    goneOwnerId: BULK_COLLEAGUES[1]!.id,
  },
  {
    id: 'self-running-settings',
    name: 'Self-running (settings)',
    color: '#6366F1',
    icon: '🎚️',
    level: 'supervised',
    // The Admin may change its settings, the User only reads them.
    members: [BULK_USERS.admin.id, BULK_USERS.user.id],
    epics: [],
    dailyCap: null,
    spent: { usd: null, when: 'today' },
  },
  {
    id: 'self-running-deploy-health',
    name: 'Self-running (deploy health)',
    color: '#10B981',
    icon: '🩺',
    level: 'supervised',
    epics: [],
    deployHealth: true,
  },
  {
    id: 'self-running-deploy-waits',
    name: 'Self-running (deploy waits)',
    color: '#8B5CF6',
    icon: '🚦',
    level: 'supervised',
    members: [BULK_USERS.admin.id, BULK_USERS.user.id],
    epics: [],
  },
  {
    id: 'self-running-goals',
    name: 'Self-running (goals)',
    color: '#22C55E',
    icon: '🎯',
    level: 'supervised',
    members: [BULK_USERS.admin.id, BULK_USERS.user.id],
    epics: [],
    hosted: true,
    goals: 'readable',
  },
  {
    id: 'self-running-goals-malformed',
    name: 'Self-running (malformed goals)',
    color: '#EF4444',
    icon: '🧩',
    level: 'supervised',
    members: [BULK_USERS.admin.id, BULK_USERS.user.id],
    epics: [],
    hosted: true,
    goals: 'malformed',
  },
  {
    id: 'self-running-launch-approval',
    name: 'Self-running (launch, plan to approve)',
    color: '#0EA5E9',
    icon: '🚀',
    level: 'supervised',
    epics: [],
    launch: 'approval',
  },
  {
    id: BILLING_PROJECTS.launch,
    name: 'Self-running (launch, plan with billing)',
    color: '#635BFF',
    icon: '🧮',
    level: 'supervised',
    epics: [],
    billing: 'launch',
    launch: 'approval',
  },
  // One each for denying the plan and for changing the level, which use up the request.
  {
    id: 'self-running-launch-deny',
    name: 'Self-running (launch, plan to deny)',
    color: '#EF4444',
    icon: '🙅',
    level: 'supervised',
    epics: [],
    launch: 'approval',
  },
  {
    id: 'self-running-launch-level',
    name: 'Self-running (launch, level to change)',
    color: '#6366F1',
    icon: '🎛️',
    level: 'supervised',
    epics: [],
    launch: 'approval',
  },
  {
    id: 'self-running-launch-deploy',
    name: 'Self-running (launch, deploy to allow)',
    color: '#0EA5E9',
    icon: '🚦',
    epics: [],
    deploy: 'merge',
    launch: 'deploy-approval',
  },
  {
    id: 'self-running-launch-live',
    name: 'Self-running (launched)',
    color: '#22C55E',
    icon: '🛰️',
    epics: [],
    deploysFreely: true,
    launch: 'live',
  },
  {
    id: 'self-running-launch-paused',
    name: 'Self-running (launch paused)',
    color: '#8B5CF6',
    icon: '🌙',
    reason: 'Paused in the test data.',
    epics: [],
    launch: 'paused',
  },
  {
    id: 'self-running-launch-capped',
    name: 'Self-running (launch at its cap)',
    color: '#F59E0B',
    icon: '🪙',
    epics: [],
    dailyCap: 5,
    spent: { usd: 5, when: 'today' },
    launch: 'capped',
  },
  {
    id: 'self-running-launch-repository-paused',
    name: 'Self-running (launch paused, no repository yet)',
    color: '#8B5CF6',
    icon: '🌒',
    reason: 'Paused in the test data.',
    epics: [],
    launch: 'no-repository',
  },
  {
    id: 'self-running-launch-repository-capped',
    name: 'Self-running (launch at its cap, no repository yet)',
    color: '#F59E0B',
    icon: '🥉',
    epics: [],
    dailyCap: 5,
    spent: { usd: 5, when: 'today' },
    launch: 'no-repository',
  },
  {
    id: 'self-running-next-next',
    name: 'Self-running (next epic, self-running)',
    color: '#0EA5E9',
    icon: '▶️',
    epics: [],
    hosted: true,
    goals: 'plain',
    productOwner: 'next',
  },
  {
    id: 'self-running-next-waits',
    name: 'Self-running (next epic, to approve)',
    color: '#0EA5E9',
    icon: '🗳️',
    level: 'supervised',
    epics: [],
    hosted: true,
    goals: 'plain',
    productOwner: 'waits',
  },
  {
    id: 'self-running-next-signals',
    name: 'Self-running (next epic, problems in production)',
    color: '#0EA5E9',
    icon: '🚨',
    level: 'supervised',
    epics: [],
    hosted: true,
    goals: 'plain',
    productOwner: 'signals',
  },
  {
    id: SOURCES_PLANNED_PROJECT,
    name: 'Self-running (next epic, with visitor sources)',
    color: '#0EA5E9',
    icon: '🧲',
    level: 'supervised',
    epics: [],
    hosted: true,
    goals: 'plain',
    sources: true,
    productOwner: 'waits',
  },
  {
    id: 'self-running-next-unmoved',
    name: 'Self-running (next epic, measure did not move)',
    color: '#0EA5E9',
    icon: '📉',
    level: 'supervised',
    epics: [],
    hosted: true,
    goals: 'plain',
    productOwner: 'unmoved',
  },
  {
    id: SIGN_UP_PROJECTS.judged,
    name: 'Self-running (next epic, sign-ups not measured)',
    color: '#0EA5E9',
    icon: '🫥',
    level: 'supervised',
    members: [BULK_USERS.admin.id, BULK_USERS.user.id],
    epics: [],
    hosted: true,
    goals: 'visitors',
    sources: true,
    productOwner: 'unmeasured',
  },
  {
    id: 'self-running-next-backlog',
    name: 'Self-running (next epic, from the backlog)',
    color: '#0EA5E9',
    icon: '🗂️',
    level: 'supervised',
    epics: [],
    hosted: true,
    goals: 'plain',
    productOwner: 'backlog',
  },
  {
    id: 'self-running-next-busy',
    name: 'Self-running (next epic, two running)',
    color: '#0EA5E9',
    icon: '🚧',
    epics: [],
    hosted: true,
    goals: 'plain',
    productOwner: 'busy',
  },
  {
    id: 'self-running-next-billing',
    name: 'Self-running (next epic, Stripe account to connect)',
    color: '#635BFF',
    icon: '🪪',
    epics: [],
    hosted: true,
    goals: 'plain',
    productOwner: 'next',
  },
  {
    id: BILLING_PROJECTS.missing_plan,
    name: 'Self-running (billing, a plan missing on the site)',
    color: '#635BFF',
    icon: '🏷️',
    epics: [],
    hosted: true,
    billing: 'missing_plan',
  },
  {
    id: BILLING_PROJECTS.no_unlock,
    name: 'Self-running (billing, paid but not unlocked)',
    color: '#635BFF',
    icon: '🔒',
    epics: [],
    hosted: true,
    billing: 'no_unlock',
  },
  {
    id: BILLING_PROJECTS.never_unlocks,
    name: 'Self-running (billing, never unlocks)',
    color: '#635BFF',
    icon: '🔒',
    epics: [],
    hosted: true,
    billing: 'never_unlocks',
  },
  {
    id: BILLING_PROJECTS.read_error,
    name: 'Self-running (billing, paywall reads incorrectly)',
    color: '#635BFF',
    icon: '🔒',
    epics: [],
    hosted: true,
    billing: 'read_error',
  },
  {
    id: BILLING_PROJECTS.product_fallback,
    name: 'Self-running (billing, product fallback)',
    color: '#635BFF',
    icon: '🔒',
    epics: [],
    hosted: true,
    billing: 'product_fallback',
  },
  {
    id: BILLING_PROJECTS.signature_accepted,
    name: 'Self-running (billing, wrong signature accepted)',
    color: '#635BFF',
    icon: '🔒',
    epics: [],
    hosted: true,
    billing: 'signature_accepted',
  },
  {
    id: BILLING_PROJECTS.signed_event_refused,
    name: 'Self-running (billing, signed event refused)',
    color: '#635BFF',
    icon: '🔒',
    epics: [],
    hosted: true,
    billing: 'signed_event_refused',
  },
  {
    id: BILLING_PROJECTS.no_subscription_plan,
    name: 'Self-running (billing, subscription plans removed)',
    color: '#635BFF',
    icon: '🔒',
    epics: [],
    hosted: true,
    billing: 'no_subscription_plan',
  },
  {
    id: BILLING_PROJECTS.complete,
    name: 'Self-running (billing, everything there)',
    color: '#635BFF',
    icon: '🔓',
    epics: [],
    hosted: true,
    billing: 'complete',
  },
  {
    id: 'self-running-payments-connect',
    name: 'Self-running (payments, to connect)',
    color: '#635BFF',
    icon: '💳',
    epics: [],
    stripe: 'connect',
  },
  {
    id: 'self-running-payments-refused',
    name: 'Self-running (payments, refused keys)',
    color: '#635BFF',
    icon: '🚫',
    epics: [],
    stripe: 'refused',
  },
  {
    id: 'self-running-payments-sandbox',
    name: 'Self-running (payments, live and sandbox)',
    color: '#635BFF',
    icon: '🧪',
    epics: [],
    stripe: 'sandbox',
  },
  {
    id: 'self-running-payments-masked',
    name: 'Self-running (payments, masked keys)',
    color: '#635BFF',
    icon: '🙈',
    epics: [],
    stripe: 'masked',
  },
  {
    id: 'self-running-payments-asked-1',
    name: 'Self-running (payments, agent asks to disconnect 1)',
    color: '#635BFF',
    icon: '🔌',
    epics: [],
    stripe: 'asked',
  },
  {
    id: 'self-running-payments-asked-2',
    name: 'Self-running (payments, agent asks to disconnect 2)',
    color: '#635BFF',
    icon: '🔌',
    epics: [],
    stripe: 'asked',
  },
  {
    id: 'self-running-payments-key-gone',
    name: 'Self-running (payments, key stopped working)',
    color: '#635BFF',
    icon: '🔑',
    epics: [],
    stripe: 'key-gone',
  },
  {
    id: 'self-running-payments-managed-off',
    name: 'Self-running (payments, Managed Payments off)',
    color: '#635BFF',
    icon: '📴',
    epics: [],
    stripe: 'managed-off',
  },
  {
    id: 'self-running-payments-checkout-refused',
    name: 'Self-running (payments, Stripe refuses checkouts)',
    color: '#635BFF',
    icon: '⛔',
    epics: [],
    stripe: 'checkout-refused',
  },
  {
    id: 'self-running-payments-checkout-other-error',
    name: 'Self-running (payments, one checkout failed for another reason)',
    color: '#635BFF',
    icon: '🧾',
    epics: [],
    stripe: 'checkout-other-error',
  },
  {
    id: 'self-running-payments-checkout-again',
    name: 'Self-running (payments, checkouts work again)',
    color: '#635BFF',
    icon: '✅',
    epics: [],
    stripe: 'checkout-again',
  },
  {
    id: 'self-running-payments-app-key-checkout',
    name: 'Self-running (payments, app key cannot start checkouts)',
    color: '#635BFF',
    icon: '🗝️',
    epics: [],
    stripe: 'app-key-checkout',
  },
  {
    id: 'self-running-payments-app-key-portal',
    name: 'Self-running (payments, app key cannot open the portal)',
    color: '#635BFF',
    icon: '🚪',
    epics: [],
    stripe: 'app-key-portal',
  },
  {
    id: 'self-running-payments-app-key-fixed',
    name: 'Self-running (payments, app key can start checkouts again)',
    color: '#635BFF',
    icon: '🔧',
    epics: [],
    stripe: 'app-key-fixed',
  },
  {
    id: 'self-running-payments-price-applied',
    name: 'Self-running (payments, price changed by its product owner)',
    color: '#635BFF',
    icon: '📈',
    epics: [],
    stripe: 'price-applied',
  },
  {
    id: 'self-running-payments-price-asked',
    name: 'Self-running (payments, price waits for the Owner)',
    color: '#635BFF',
    icon: '🙋',
    epics: [],
    stripe: 'price-asked',
  },
  {
    id: 'self-running-payments-price-move',
    name: 'Self-running (payments, subscribers to move)',
    color: '#635BFF',
    icon: '🚚',
    epics: [],
    stripe: 'price-move',
  },
  {
    id: 'self-running-payments-price-replaced',
    name: 'Self-running (payments, account replaced, subscribers to move)',
    color: '#635BFF',
    icon: '🔁',
    epics: [],
    stripe: 'price-replaced',
  },
  {
    id: 'self-running-payments-slow-live',
    name: 'Self-running (payments, slow live account)',
    color: '#635BFF',
    icon: '🐢',
    epics: [],
    stripe: 'slow-live',
  },
  {
    id: 'self-running-payments-slow-sandbox',
    name: 'Self-running (payments, slow sandbox only)',
    color: '#635BFF',
    icon: '🐌',
    epics: [],
    stripe: 'slow-sandbox',
  },
  {
    id: 'self-running-payments-price-read-only',
    name: 'Self-running (payments, Hub key cannot write)',
    color: '#635BFF',
    icon: '🔏',
    epics: [],
    stripe: 'price-read-only',
  },
  {
    id: 'self-running-outreach-approve-supervised',
    name: 'Self-running (outreach, to approve, supervised)',
    color: '#F59E0B',
    icon: '📨',
    level: 'supervised',
    epics: [],
    outreachDrafts: 'approve',
  },
  {
    id: 'self-running-outreach-approve',
    name: 'Self-running (outreach, to approve)',
    color: '#F59E0B',
    icon: '✉️',
    epics: [],
    outreachDrafts: 'approve',
  },
  {
    id: 'self-running-outreach-run',
    name: 'Self-running (outreach, about to write)',
    color: '#F59E0B',
    icon: '✍️',
    epics: OUTREACH_EPICS,
    outreachDrafts: 'run',
  },
  {
    id: 'self-running-outreach-limit',
    name: 'Self-running (outreach, daily limit)',
    color: '#F59E0B',
    icon: '🔢',
    epics: [],
    outreachDrafts: 'limit',
  },
  {
    id: 'self-running-outreach-people',
    name: 'Self-running (outreach, people messaged before)',
    color: '#F59E0B',
    icon: '🙅',
    epics: [],
    outreachDrafts: 'people',
  },
  {
    id: 'self-running-outreach-switches',
    name: 'Self-running (outreach, settings)',
    color: '#F59E0B',
    icon: '🎚️',
    members: [BULK_USERS.admin.id],
    epics: [],
    outreachDrafts: 'switches',
  },
  {
    id: 'self-running-outreach-no-gmail',
    name: 'Self-running (outreach, no Gmail)',
    color: '#F59E0B',
    icon: '📭',
    members: [BULK_USERS.admin.id],
    epics: [],
    ownedBy: BULK_USERS.admin.id,
    outreachDrafts: 'no-gmail',
  },
  {
    id: 'self-running-outreach-sources',
    name: 'Self-running (outreach, results of a post)',
    color: '#F59E0B',
    icon: '📣',
    epics: OUTREACH_EPICS,
    hosted: true,
    sources: true,
    outreachDrafts: 'sources',
  },
  {
    id: 'self-running-outreach-send',
    name: 'Self-running (outreach, news and a directory)',
    color: '#F59E0B',
    icon: '📰',
    epics: [],
    outreachDrafts: 'send',
  },
  {
    id: 'self-running-outreach-queued-ask',
    name: 'Self-running (outreach, queued news, to ask again)',
    color: '#F59E0B',
    icon: '📬',
    epics: [],
    outreachDrafts: 'queued',
  },
  {
    id: 'self-running-outreach-queued-pause',
    name: 'Self-running (outreach, queued news, to pause)',
    color: '#F59E0B',
    icon: '📫',
    epics: [],
    outreachDrafts: 'queued',
  },
  {
    id: 'self-running-outreach-queued-takeover',
    name: 'Self-running (outreach, queued news, to take over)',
    color: '#F59E0B',
    icon: '📪',
    members: [BULK_USERS.admin.id],
    epics: [],
    outreachDrafts: 'queued',
  },
  {
    id: 'self-running-outreach-account',
    name: 'Self-running (outreach, approved for another Gmail)',
    color: '#F59E0B',
    icon: '🔑',
    epics: [],
    outreachDrafts: 'account',
  },
  {
    id: 'self-running-outreach-rejects',
    name: 'Self-running (outreach, a directory that refuses)',
    color: '#F59E0B',
    icon: '🚫',
    epics: [],
    outreachDrafts: 'rejects',
  },
  {
    id: 'self-running-outreach-phone',
    name: 'Self-running (outreach, a directory that wants a phone number)',
    color: '#F59E0B',
    icon: '📞',
    epics: [],
    outreachDrafts: 'phone',
  },
  {
    id: 'self-running-outreach-approve-all',
    name: 'Self-running (outreach, two to approve at once)',
    color: '#F59E0B',
    icon: '✅',
    epics: OUTREACH_EPICS,
    outreachDrafts: 'approve-all',
  },
  {
    id: 'self-running-outreach-reported',
    name: 'Self-running (outreach, waiting in a report)',
    color: '#F59E0B',
    icon: '📋',
    epics: [],
    outreachDrafts: 'reported',
  },
  {
    id: 'self-running-outreach-small',
    name: 'Self-running (outreach, to answer on a phone)',
    color: '#F59E0B',
    icon: '📱',
    epics: [],
    outreachDrafts: 'small',
  },
  {
    id: 'self-running-outreach-preview',
    name: 'Self-running (outreach, a directory with a preview button)',
    color: '#F59E0B',
    icon: '👓',
    epics: [],
    outreachDrafts: 'preview',
  },
  {
    id: 'self-running-outreach-mixed',
    name: 'Self-running (outreach, one to answer and one to check)',
    color: '#F59E0B',
    icon: '🔎',
    epics: [],
    outreachDrafts: 'mixed',
  },
  {
    id: 'self-running-outreach-states',
    name: 'Self-running (outreach, one in each state)',
    color: '#F59E0B',
    icon: '🗂️',
    epics: [],
    outreachDrafts: 'states',
  },
  // One per case: a fix, a deploy or a pause in one would change what another looks at.
  {
    id: SECURITY_PROJECTS.critical,
    name: 'Self-running (a scan finds something critical)',
    color: '#EF4444',
    icon: '🛡️',
    epics: SECURITY_EPICS,
    hosted: true,
    security: 'critical',
  },
  {
    id: SECURITY_PROJECTS.deploy,
    name: 'Self-running (scans after a deploy)',
    color: '#0EA5E9',
    icon: '🔎',
    epics: [],
    hosted: true,
    security: 'deploy',
  },
  {
    id: SECURITY_PROJECTS.paused,
    name: 'Self-running (critical finding, paused)',
    color: '#8B5CF6',
    icon: '🔒',
    reason: 'Paused in the test data.',
    epics: [],
    security: 'paused',
  },
  {
    id: SECURITY_PROJECTS.capped,
    name: 'Self-running (critical finding, at its cap)',
    color: '#F59E0B',
    icon: '🔐',
    epics: [],
    dailyCap: 5,
    spent: { usd: 5, when: 'today' },
    security: 'capped',
  },
  {
    id: SECURITY_PROJECTS.evidence,
    name: 'Self-running (evidence log)',
    color: '#10B981',
    icon: '🗃️',
    members: [BULK_USERS.admin.id, BULK_USERS.user.id],
    epics: [],
    hosted: true,
    security: 'evidence',
  },
  {
    id: SECURITY_PROJECTS.refound,
    name: 'Self-running (critical finding, its fix did not work)',
    color: '#EF4444',
    icon: '🩹',
    epics: [],
    hosted: true,
    security: 'refound',
  },
  {
    id: SECURITY_PROJECTS.undeployed,
    name: 'Self-running (critical finding, its fix not deployed)',
    color: '#F59E0B',
    icon: '📦',
    epics: [],
    hosted: true,
    security: 'undeployed',
  },
  {
    id: SECURITY_PROJECTS.unscanned,
    name: 'Self-running (critical finding, its fix live and not scanned)',
    color: '#0EA5E9',
    icon: '🔭',
    epics: [],
    hosted: true,
    security: 'unscanned',
  },
  {
    id: SECURITY_PROJECTS.neverdeployed,
    name: 'Self-running (critical finding, its fix never deployed)',
    color: '#B45309',
    icon: '🧊',
    epics: [],
    hosted: true,
    security: 'neverdeployed',
  },
  {
    id: SECURITY_PROJECTS.oldscan,
    name: 'Self-running (critical finding, its fix not deployed, old scan)',
    color: '#A16207',
    icon: '🕰️',
    epics: [],
    hosted: true,
    security: 'oldscan',
  },
  {
    id: SECURITY_PROJECTS.working,
    name: 'Self-running (critical finding, its fix live and working)',
    color: '#16A34A',
    icon: '✅',
    epics: [],
    hosted: true,
    security: 'working',
  },
  {
    id: SECURITY_PROJECTS.unconfirmed,
    name: 'Self-running (critical finding, its fix live and its check skipped)',
    color: '#D97706',
    icon: '🌫️',
    epics: [],
    hosted: true,
    security: 'unconfirmed',
  },
  {
    id: SECURITY_PROJECTS.confirmable,
    name: 'Self-running (critical finding, its fix missed by an older scan)',
    color: '#65A30D',
    icon: '🔎',
    epics: [],
    hosted: true,
    security: 'confirmable',
  },
  {
    id: 'self-running-next-security',
    name: 'Self-running (next epic, security findings)',
    color: '#0EA5E9',
    icon: '🧱',
    level: 'supervised',
    epics: [],
    hosted: true,
    goals: 'plain',
    productOwner: 'security',
  },
  // One per case: a deploy in one files the card another looks for.
  {
    id: OUTREACH_PROJECTS.description,
    name: 'Self-running (site without a description)',
    color: '#F59E0B',
    icon: '🏷️',
    epics: [],
    hosted: true,
    outreach: 'description',
  },
  {
    id: OUTREACH_PROJECTS.complete,
    name: 'Self-running (site with everything)',
    color: '#22C55E',
    icon: '🌍',
    epics: [],
    hosted: true,
    outreach: 'complete',
  },
  {
    id: OUTREACH_PROJECTS.walled,
    name: 'Self-running (site behind a sign-in)',
    color: '#EF4444',
    icon: '🚪',
    epics: [],
    hosted: true,
    outreach: 'walled',
  },
  {
    id: OUTREACH_PROJECTS.unlisted,
    name: 'Self-running (site not in its sitemap)',
    color: '#F97316',
    icon: '🗺️',
    epics: [],
    hosted: true,
    outreach: 'unlisted',
  },
  {
    id: OUTREACH_PROJECTS.blocked,
    name: 'Self-running (site blocked by robots.txt)',
    color: '#64748B',
    icon: '🤖',
    epics: [],
    hosted: true,
    outreach: 'blocked',
  },
  {
    id: OUTREACH_PROJECTS.repaired,
    name: 'Self-running (site repaired by its second deploy)',
    color: '#0EA5E9',
    icon: '🔧',
    epics: [],
    hosted: true,
    outreach: 'repaired',
  },
  {
    id: OUTREACH_PROJECTS.robots_grows,
    name: 'Self-running (site, its robots.txt grows too long)',
    color: '#64748B',
    icon: '📜',
    epics: [],
    hosted: true,
    outreach: 'robots_grows',
  },
  {
    id: OUTREACH_PROJECTS.robots_then_description,
    name: 'Self-running (site, robots.txt grows and the description goes)',
    color: '#78716C',
    icon: '🧾',
    epics: [],
    hosted: true,
    outreach: 'robots_then_description',
  },
  {
    id: OUTREACH_PROJECTS.noindex_late,
    name: 'Self-running (site, its noindex moves too far down)',
    color: '#A855F7',
    icon: '🙈',
    epics: [],
    hosted: true,
    outreach: 'noindex_late',
  },
  {
    id: OUTREACH_PROJECTS.late_title,
    name: 'Self-running (site, title too far down the page)',
    color: '#14B8A6',
    icon: '📏',
    epics: [],
    hosted: true,
    outreach: 'late_title',
  },
  {
    id: OUTREACH_PROJECTS.long_robots,
    name: 'Self-running (site, robots.txt too long to read)',
    color: '#64748B',
    icon: '📚',
    epics: [],
    hosted: true,
    outreach: 'long_robots',
  },
  {
    id: OUTREACH_PROJECTS.switching,
    name: 'Self-running (site, visitors being moved to a new version)',
    color: '#0EA5E9',
    icon: '🚦',
    epics: [],
    hosted: true,
    outreach: 'switching',
  },
  // Last, so their notices are among the newest in the bell.
  {
    id: 'self-running-launch-failed',
    name: 'Self-running (launch stopped)',
    color: '#EF4444',
    icon: '🧯',
    epics: [],
    launch: 'failed',
  },
  {
    id: 'self-running-undelivered-deploy',
    name: 'Self-running (undelivered deploy)',
    color: '#EF4444',
    icon: '📭',
    level: 'supervised',
    epics: [],
    deploy: 'merge-undelivered',
  },
  {
    id: 'self-running-undelivered-send',
    name: 'Self-running (undelivered send)',
    color: '#F97316',
    icon: '📪',
    level: 'supervised',
    epics: [],
    asksToSend: 'undelivered',
  },
  {
    id: 'self-running-session-gone',
    name: 'Self-running (session removed)',
    color: '#64748B',
    icon: '🫥',
    level: 'supervised',
    epics: [],
    asksToSend: 'session-gone',
  },
  {
    id: REVENUE_PROJECTS.shop,
    name: 'Self-running (revenue)',
    color: '#16A34A',
    icon: '💶',
    members: [BULK_USERS.admin.id, BULK_USERS.user.id],
    epics: [],
    hosted: true,
    goals: 'revenue',
    revenue: 'shop',
  },
  {
    id: REVENUE_PROJECTS.private,
    name: 'Self-running (revenue, members only, at a loss)',
    color: '#16A34A',
    icon: '🔏',
    members: [BULK_USERS.admin.id],
    epics: [],
    // What it cost may all be of today.
    dailyCap: 1000,
    revenue: 'private',
  },
  {
    id: REVENUE_PROJECTS.reported,
    name: 'Self-running (revenue, with a report)',
    color: '#16A34A',
    icon: '🧾',
    members: [BULK_USERS.admin.id, BULK_USERS.user.id],
    epics: [],
    revenue: 'reported',
  },
  {
    id: REVENUE_PROJECTS.euro,
    name: 'Self-running (revenue in euros)',
    color: '#16A34A',
    icon: '🇪🇺',
    members: [BULK_USERS.admin.id, BULK_USERS.user.id],
    epics: [],
    hosted: true,
    goals: 'revenue',
    revenue: 'euro',
  },
  {
    id: REVENUE_PROJECTS.unread,
    name: 'Self-running (revenue, Stripe does not answer)',
    color: '#16A34A',
    icon: '📡',
    members: [BULK_USERS.admin.id, BULK_USERS.user.id],
    epics: [],
    hosted: true,
    goals: 'revenue',
    revenue: 'unread',
  },
  {
    id: REVENUE_PROJECTS.planned,
    name: 'Self-running (next epic, with revenue)',
    color: '#16A34A',
    icon: '💹',
    level: 'supervised',
    epics: [],
    hosted: true,
    goals: 'plain',
    revenue: 'planned',
    productOwner: 'waits',
  },
  {
    id: REVENUE_PROJECTS.events,
    name: 'Self-running (billing events)',
    color: '#16A34A',
    icon: '↩️',
    level: 'supervised',
    members: [BULK_USERS.admin.id, BULK_USERS.user.id],
    epics: [],
    revenue: 'events',
  },
  {
    id: REVENUE_PROJECTS.disputed,
    name: 'Self-running (next epic, many disputes)',
    color: '#DC2626',
    icon: '⚖️',
    level: 'supervised',
    epics: [],
    hosted: true,
    goals: 'plain',
    revenue: 'disputed',
    productOwner: 'waits',
  },
  {
    id: REVENUE_PROJECTS.calm,
    name: 'Self-running (few disputes)',
    color: '#16A34A',
    icon: '🍃',
    level: 'supervised',
    epics: [],
    revenue: 'calm',
  },
  {
    id: REVENUE_HISTORY_PROJECTS.reversed,
    name: 'Self-running (dispute won after a failed read)',
    color: '#16A34A',
    icon: '🪃',
    level: 'supervised',
    members: [BULK_USERS.admin.id, BULK_USERS.user.id],
    epics: [],
    revenueHistory: 'reversed',
  },
  {
    id: REVENUE_HISTORY_PROJECTS.upgraded,
    name: 'Self-running (buyers upgraded after paying)',
    color: '#16A34A',
    icon: '🪜',
    level: 'supervised',
    members: [BULK_USERS.admin.id, BULK_USERS.user.id],
    epics: [],
    revenueHistory: 'upgraded',
  },
  {
    id: REVENUE_HISTORY_PROJECTS.switched,
    name: 'Self-running (next epic, Stripe account changed)',
    color: '#16A34A',
    icon: '🔀',
    level: 'supervised',
    epics: [],
    hosted: true,
    goals: 'revenue',
    revenueHistory: 'switched',
    productOwner: 'switched',
  },
  {
    id: REVENUE_HISTORY_PROJECTS.rekeyed,
    name: 'Self-running (next epic, Stripe keys replaced)',
    color: '#16A34A',
    icon: '🗝️',
    level: 'supervised',
    epics: [],
    hosted: true,
    goals: 'revenue',
    revenueHistory: 'rekeyed',
    productOwner: 'rekeyed',
  },
  {
    id: REVENUE_HISTORY_PROJECTS.unrecorded,
    name: 'Self-running (next epic, Stripe account not recorded)',
    color: '#16A34A',
    icon: '❔',
    level: 'supervised',
    epics: [],
    hosted: true,
    goals: 'revenue',
    revenueHistory: 'unrecorded',
    productOwner: 'unrecorded',
  },
  // Their addresses belong to projects of the second organization (`seedTakenAddresses`).
  {
    id: 'self-running-address-taken',
    name: 'Self-running (web address taken)',
    color: '#0EA5E9',
    icon: '🌐',
    level: 'supervised',
    epics: [],
  },
  {
    id: 'self-running-no-address',
    name: 'Self-running (no web address)',
    color: '#64748B',
    icon: '🚫',
    level: 'supervised',
    epics: [],
  },
];

/** In the second organization, so it is not in the project list. */
const ELSEWHERE = { id: 'self-running-elsewhere', name: 'Self-running (second organization)' };

/** Created without the option: its scheduled deploy asks nobody. */
const ORDINARY_PROJECT = 'harbor-ledger';

/** What `fake-cursor-cli.sh` reports for each run. */
const CURSOR_TOKENS = {
  inputTokens: 7,
  cachedInputTokens: 147_695,
  cacheWriteTokens: 39_331,
  outputTokens: 548,
};

/** Polls until `done`, and says whether it came true in time. */
async function until(done: () => boolean, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (!done()) {
    if (Date.now() > end) return false;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return true;
}

/** `last-month` is noon on its last UTC day. */
function spentAt(when: SpentWhen, now: Date): Date {
  if (when === 'last-month')
    return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 0, 12));
  return new Date(now.getTime() - (when === 'yesterday' ? 86_400_000 : 0));
}

/** Adds what is missing, so a container that restarts keeps what QA changed. */
export async function seedSelfRunningProjects(opts: {
  request: HubRequest;
  dataDir: string;
  broadcast: BroadcastFn;
}): Promise<void> {
  const { broadcast } = opts;
  async function send<T>(
    method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
    url: string,
    json?: unknown,
    headers?: Record<string, string>,
  ): Promise<T> {
    const res = await opts.request(method, url, json === undefined ? undefined : { json }, headers);
    if (res.status < 200 || res.status > 202) {
      throw new Error(
        `Preview fixture: ${method} ${url} failed with ${res.status}: ${JSON.stringify(res.body)}`,
      );
    }
    return res.body as T;
  }
  type Listed = {
    id: string;
    agents: Array<{ id: string }>;
    autonomy?: { enabled: boolean; paused: boolean };
  };

  /**
   * The Owner starts the epic, its last ticket is done while the manager is
   * busy, the project is paused before the manager hears of it, and resumed.
   */
  async function finishEpicWhilePaused(ids: {
    base: string;
    epicId: string;
    cardId: string;
    doneId: string;
  }): Promise<void> {
    const { base, epicId, cardId, doneId } = ids;
    await send('PUT', `${base}/board/epics/${epicId}`, { autonomous: 1 });
    const managerBusy = () => {
      const epic = getStmts().getKanbanEpic.get(epicId) as KanbanEpicRow;
      return !!getStmts().getActiveTask.get(epic.manager_session_id ?? '');
    };
    const wasBusy = await until(managerBusy, 30_000);
    await send('POST', `${base}/board/cards/${cardId}/move`, { columnId: doneId, position: 0 });
    // The tick that finds the epic complete, now rather than within a minute.
    await send('POST', `${base}/board/autonomous/run`);
    await send('POST', `${base}/autonomy/pause`, { reason: 'Paused in the test data.' });
    const queued = getDb()
      .prepare("SELECT 1 FROM epic_manager_wake_queue WHERE epic_id = ? AND kind = 'epic_complete'")
      .get(epicId);
    // Its turn ends while the project is paused, which is when the wake is held.
    await until(() => !managerBusy(), 60_000);
    await new Promise((resolve) => setTimeout(resolve, 500));
    if (!wasBusy || !queued) {
      console.error('[preview-fixture] the completion wake of a self-running epic was not held');
    }
    await send('POST', `${base}/autonomy/resume`);
  }

  startSecurityStandIns(broadcast);
  startStripeStandIn();
  startBillingChecks(broadcast);
  // Everybody but the Admin: only the Owner has an account connected.
  startOutreachStandIns((userId) => userId !== BULK_USERS.admin.id);

  // Signs the Owner in to the stand-in Cursor CLI.
  await send('PUT', '/api/auth/me/cursor-auth', { apiKey: 'preview-stand-in' });

  if (!askedBefore(ELSEWHERE.id)) {
    await inOtherOrganization(send, async () => {
      const { id: projectId, name } = ELSEWHERE;
      const agentId = `${projectId}-dev`;
      const cwd = path.join(opts.dataDir, 'fixture-checkouts', projectId);
      if (!existsSync(path.join(cwd, '.git'))) createCheckout(cwd, name);
      if (!findProject(projectId)) {
        await send('POST', '/api/projects', {
          ...{ ...ELSEWHERE, color: '#A855F7', icon: '🏢', cwd },
          commands: { install: 'true' },
          autonomy: { level: 'supervised', modelSpend: { dailyUsd: 100, monthlyUsd: null } },
        });
      }
      if (!findProject(projectId)!.agents.some((a) => a.id === agentId)) {
        await send('POST', '/api/agents', {
          ...{ id: agentId, projectId, name: 'Dev', role: 'dev', color: '#A855F7' },
          engine: 'claude-code',
          systemPrompt: `You are the engineer of ${name}.`,
        });
      }
      await seedRequestToSend({ send, broadcast, projectId, agentId, on: 'other-organization' });
    });
  }

  // Ordinary projects. Before the others, whose notices should be the newest.
  await seedTicketReleases({ send, dataDir: opts.dataDir });

  seedTakenAddresses(OTHER_ORGANIZATION.id);

  for (const seed of PROJECTS) {
    const { id, name, color, icon, level, members, reason, epics, off } = seed;
    const { deploy, asksToSend } = seed;
    const base = `/api/projects/${id}`;
    let project = (await send<Listed[]>('GET', '/api/projects')).find((p) => p.id === id);
    if (!project) {
      const cwd = path.join(opts.dataDir, 'fixture-checkouts', id);
      if (seed.launch === 'no-repository') createEmptyRepository(cwd);
      else if (!existsSync(path.join(cwd, '.git'))) createCheckout(cwd, name);
      project = await send<Listed>('POST', '/api/projects', {
        ...{ id, name, color, icon, cwd },
        // The stand-in agent runs nothing, so there is nothing to install.
        commands: { install: 'true' },
        ...(!seed.ordinary && {
          autonomy: {
            level: level ?? 'self_running',
            modelSpend: {
              dailyUsd: seed.dailyCap === undefined ? 100 : seed.dailyCap,
              monthlyUsd: seed.monthlyCap ?? null,
            },
            ...(seed.totalCap && { totalSpend: { monthlyUsd: seed.totalCap } }),
          },
        }),
      });
      if (seed.goneOwnerId) {
        findProject(id)!.autonomy!.ownerUserId = seed.goneOwnerId;
        saveProjects();
      }
      if (seed.spent) {
        const at = spentAt(seed.spent.when, new Date())
          .toISOString()
          .slice(0, 19)
          .replace('T', ' ');
        const spentRun = {
          turnId: `${id}-spent`,
          projectId: id,
          sessionId: `${id}-earlier-session`,
          agentId: `${id}-dev`,
          engine: seed.engine ?? 'claude-code',
          model: seed.spent.cursorModel ?? null,
        };
        createSpendRecorder(getDb(), spentRun, { replayedAt: () => at }).onEvent({
          type: 'result',
          text: '',
          durationMs: null,
          costUsd: seed.spent.usd,
          numTurns: 1,
          isError: false,
          ...(seed.spent.cursorModel && { spendTokens: CURSOR_TOKENS }),
        });
        // As if the Hub last checked the caps before that spend.
        const checked: Array<[window: string, start: string, cap: number | null | undefined]> = [
          ['day', at.slice(0, 10), seed.dailyCap],
          ['month', `${at.slice(0, 7)}-01`, seed.monthlyCap],
        ];
        for (const [window, start, cap] of checked) {
          if (seed.spent.when === 'today' || !cap) continue;
          getDb()
            .prepare(
              `INSERT OR REPLACE INTO spend_limit_checks
                 (project_id, limit_name, window, window_start, cap_usd)
               VALUES (?, 'model_spend', ?, ?, ?)`,
            )
            .run(id, window, `${start}T00:00:00.000Z`, cap);
        }
      }
    }
    for (const userId of members ?? []) await send('POST', `${base}/members`, { userId });
    // Paused before there is anything to start. A pause needs the option on.
    if (reason && project.autonomy?.enabled && !project.autonomy.paused) {
      await send('POST', `${base}/autonomy/pause`, { reason });
    }
    // A container that stopped between the two leaves it paused.
    if (!reason && !seed.deployHealth && project.autonomy?.paused)
      await send('POST', `${base}/autonomy/resume`);
    if (off && project.autonomy?.enabled) {
      await send('PATCH', base, { autonomy: { enabled: false } });
    }
    const agentId = `${id}-dev`;
    if (!project.agents.some((a) => a.id === agentId)) {
      await send('POST', '/api/agents', {
        ...{ id: agentId, projectId: id, name: 'Dev', role: 'dev', color },
        engine: seed.engine ?? 'claude-code',
        systemPrompt: `You are the engineer of ${name}.`,
      });
      if (seed.engine) {
        await send('PUT', `/api/auth/me/agent-model-overrides/${agentId}`, {
          model: 'composer-2.5',
        });
      }
    }

    if (seed.hosted && !findProject(id)!.gitHost) {
      if (seed.setup) commitSetupFiles(findProject(id)!.cwd!, seed.setup);
      else if (seed.setupInFinalize && seed.setupInFinalize !== 'disputed') {
        // A dev server setup starts only in a project that has its checks.
        commitSetupFiles(findProject(id)!.cwd!, 'ready');
      }
      if (seed.security && guardsOrders(seed.security))
        commitFeatureMap(findProject(id)!.cwd!, seed.security);
      if (seed.sources) commitSignUpPage(findProject(id)!.cwd!);
      if (seed.outreach) commitOutreachFeatures(findProject(id)!.cwd!, seed.outreach);
      if (seed.goals) commitGoals(findProject(id)!.cwd!, seed.goals);
      await send('POST', `${base}/git-host/enable`, { importFrom: 'cwd' });
      // It goes on in the background, and a switch before its end would lose what it saves.
      if (seed.setupInFinalize === 'switched') {
        await until(() => findProject(id)!.agents.some((a) => a.role === 'reviewer'), 60_000);
      }
    }
    if (seed.setup) {
      await send('POST', `${base}/qa/agent`);
      await seedSetupStatus(id, seed.setup);
    }
    if (seed.goals === 'readable') seedGoalMeasures(id);
    if (seed.setupInFinalize) {
      await seedSetupInFinalize({
        ...{ projectId: id, agentId, kind: seed.setupInFinalize },
        elsewhere: (work) => inOtherOrganization(send, work),
        createSession: (sessionName) =>
          send('POST', `/api/agents/${agentId}/sessions`, { name: sessionName }),
      });
    }
    if (deploy) {
      await seedProductionDeploy({ send, broadcast, projectId: id, agentId, by: deploy });
    }
    if (seed.deployHealth) await seedDeployHealth(id, broadcast);
    seedProductionEnvironment(id);
    seedProductionObservations(findProject(id)!);
    seedProductionDeploys(id, PRODUCTION_COMMIT);
    seedStartedApp(id);
    seedProductionDatabase(id);
    seedProductionDomain(id);
    seedProductionEmail(id, name);
    await seedLostDomainMail(id, name);
    if (id === ASKS_FOR_DOMAIN.projectId && project.autonomy?.enabled) {
      const domainUrl = `${base}/production/domain`;
      const { request } = await send<{ request: unknown }>('GET', domainUrl);
      if (!request) {
        await send(
          'PUT',
          domainUrl,
          { hostname: ASKS_FOR_DOMAIN.hostname },
          { [AGENT_HUB_SESSION_ID_HEADER]: `${id}-domain` },
        );
      }
    }
    if (asksToSend) {
      await seedRequestToSend({ send, broadcast, projectId: id, agentId, on: asksToSend });
    }

    const known = await send<Array<{ name: string }>>('GET', `${base}/board/epics`);
    const { columns } = await send<{ columns: Array<{ id: string; name: string }> }>(
      'GET',
      `${base}/board`,
    );
    const columnId = (column: string) => columns.find((c) => c.name === column)?.id;
    for (const epic of epics) {
      if (known.some((e) => e.name === epic.name)) continue;
      const { id: epicId } = await send<{ id: string }>('POST', `${base}/board/epics`, {
        name: epic.name,
        ...(epic.description && { description: epic.description }),
        color,
      });
      const { id: phaseId } = await send<{ id: string }>('POST', `${base}/board/phases`, {
        epicId,
        name: epic.phase,
      });
      const card = await send<{ id: string }>('POST', `${base}/board/cards`, {
        ...{ title: epic.ticket, columnId: columnId(epic.column ?? 'To Do'), epicId, phaseId },
        description: 'A small change, only here to be started.',
        priority: 'medium',
      });
      if (epic.then === 'agent-starts') {
        const { sessionId } = await send<{ sessionId: string }>(
          'POST',
          `${base}/board/epics/${epicId}/scope`,
          {},
        );
        await send('POST', `/api/sessions/${sessionId}/start-epic`, undefined, {
          [AGENT_HUB_SESSION_ID_HEADER]: sessionId,
        });
      }
      // At the cap an agent's start is refused, a person's is not.
      if (epic.then === 'person-starts') {
        await send('PUT', `${base}/board/phases/${phaseId}`, { autonomous: 1 });
        await send('POST', `${base}/board/phases/${phaseId}/run`);
      }
      if (epic.then === 'finishes-while-paused') {
        const doneId = columnId('Done')!;
        await finishEpicWhilePaused({ base, epicId, cardId: card.id, doneId });
      }
    }
    if (seed.deploysFreely) {
      const autonomy = findProject(id)!.autonomy!;
      if (asksPersonFor(findProject(id), PRODUCTION_DEPLOY)) {
        const alwaysAsk = describeAlwaysAsk(autonomy)
          .filter((kind) => kind.asks && kind.kind !== PRODUCTION_DEPLOY)
          .map((kind) => kind.kind);
        await send('PATCH', base, { autonomy: { alwaysAsk } });
      }
    }
    if (seed.billing) await seedBilling(findProject(id)!, seed.billing, send);
    if (seed.launch) {
      await seedLaunchRun({
        ...{ send, project: findProject(id)!, kind: seed.launch, agentId },
        live: PRODUCTION_COMMIT,
      });
    }
    if (seed.sources) {
      await until(() => findProject(id)!.gitHost === 'agenthub', 60_000);
      await seedVisitorSources(findProject(id)!, broadcast);
    }
    // Before the product owner, which reads it.
    if (seed.revenue) await seedRevenue(findProject(id)!, seed.revenue, broadcast);
    if (seed.revenue === 'events') await seedQuotedButtonRequest(findProject(id)!, broadcast);
    if (seed.revenueHistory) {
      await seedRevenueHistory(findProject(id)!, seed.revenueHistory, Date.now(), broadcast);
    }
    if (seed.productOwner) {
      await seedProductOwner({
        ...{ send, project: findProject(id)!, kind: seed.productOwner, agentId },
      });
    }
    if (seed.ownedBy && findProject(id)!.autonomy!.ownerUserId !== seed.ownedBy) {
      findProject(id)!.autonomy!.ownerUserId = seed.ownedBy;
      saveProjects();
    }
    if (seed.outreachDrafts) seedOutreachDrafts(findProject(id)!, seed.outreachDrafts);
    if (seed.outreachDrafts === 'reported') await seedOutreachReport(findProject(id)!, broadcast);
    if (seed.security) {
      // Only a hosted project is scanned by itself, and its import goes on in the background.
      if (seed.hosted) await until(() => findProject(id)!.gitHost === 'agenthub', 60_000);
      seedSecurity(seed.security);
    }
    if (seed.outreach) seedOutreach(seed.outreach);
    if (seed.stripe) await seedStripe(findProject(id)!, seed.stripe, { broadcast, send });
    if (id === REPORTS_PROJECT || id === REPORTS_OFF_PROJECT) {
      await seedOperationsReports({ send, broadcast, projectId: id });
    }
    if (seed.costs) {
      seedProjectCosts(id, findProject(id)!.autonomy!.ownerUserId, seed.costs);
    }
  }

  const ordinary = (await send<Listed[]>('GET', '/api/projects')).find(
    (p) => p.id === ORDINARY_PROJECT,
  );
  if (ordinary) {
    await seedProductionDeploy({
      ...{ send, broadcast, projectId: ordinary.id, by: 'schedule' },
      agentId: ordinary.agents[0]!.id,
    });
    seedOrdinaryRefusal(ordinary.id);
  }
  keepReadingRevenue(broadcast);
  await seedDescribedProject(send);
  await seedRecordings(opts.request);
  await seedSignUpVisit(opts.request);
  await seedOffersPage(opts.request);
  await seedBrokenStylesPage(opts.request);
  await seedOddAddressesPage(opts.request);
  await seedMenuPage(opts.request);
}
