/**
 * What every launched app gets so that people can find it and bring others: a landing page,
 * search basics, sharing links. This file is the whole list. An entry here becomes
 *
 *   - a requirement of the launch plan, which a plan delivers with a ticket or leaves out
 *     with a written reason (`launch-plan-items.ts`);
 *   - a row of the setup status (`setup-status/outreach.ts`), which the product owner has to
 *     plan while the live site lacks it;
 *   - a line of the operations report.
 *
 * Whether an item is there is read from the last check of the live site
 * (`outreach-site-check.ts`), never from the ticket that was to bring it. Each text says
 * what that check looks for, so the ticket and the check agree.
 *
 * The search rules follow Google Search Central (developers.google.com/search/docs: sitemaps,
 * robots.txt, title links, snippets, noindex, spam policies), the Bing Webmaster Guidelines
 * and RFC 9309.
 */
import type Database from 'better-sqlite3';
import { getDb } from './db.js';
import {
  leftOutReason,
  registerLaunchPlanItem,
  type LaunchPlanContext,
} from './launch-plan-items.js';
import { OUTREACH_ITEM_IDS, readSiteCheck, type OutreachItemId } from './outreach-site-store.js';
import { mailSetup } from './preview/production-email-settings.js';

/** What a "made with" link carries. Visits are counted by the campaign they came with. */
export const MADE_WITH_SOURCE = 'utm_campaign=made-with';
export const MADE_WITH_PATH = `/?${MADE_WITH_SOURCE}`;
export const INVITE_SOURCE = 'utm_campaign=invite';
/** Ids in the app's feature map by which the check finds the two it cannot guess. */
export const MADE_WITH_FEATURE = 'made-with-link';
export const INVITE_FEATURE = 'invite';

export interface OutreachItem {
  id: OutreachItemId;
  title: string;
  /** What to build and what the check looks for. Markdown. */
  text: (ctx: LaunchPlanContext) => string;
  /** What an app that has it must not lose. */
  keep: string;
  /** When a plan may leave it out. */
  leaveOut: string;
}

const site = ({ publicUrl }: LaunchPlanContext): string => publicUrl ?? "the app's public address";

export const OUTREACH_BASELINE: readonly OutreachItem[] = [
  {
    id: 'landing_page',
    title: 'Landing page with sign-up',
    text: (ctx) =>
      [
        `A page at the root of ${site(ctx)} that says what the app does, for whom and what it costs today, and that links to sign-up. A signed-in visitor may be sent on to the app.`,
        '',
        '- The server sends its text as HTML, so that it can be read before any script runs.',
        '- It makes no claim that is not true today: no invented customers, numbers or quotes.',
        '- Agent Hub checks after each deploy: a visitor who is not signed in gets a page with status 200 there, not a sign-in page and not a redirect to another site. A test in the repository covers that and the link to sign-up.',
      ].join('\n'),
    keep: 'The root of the public address shows a landing page with a link to sign-up to a visitor who is not signed in.',
    leaveOut: 'the app is not meant for anyone beyond the people who have it already',
  },
  {
    id: 'page_descriptions',
    title: 'Page titles and descriptions',
    text: () =>
      [
        'Every public page has a `<title>` and a `<meta name="description">` in the HTML the server sends.',
        '',
        '- Each page has its own. The title is short and says what the page is, with the name of the app at its end, never only "Home". The description is one or two sentences about that page, and no list of keywords.',
        '- On pages made from data both come from that data, and never show what the page itself does not.',
        '- Agent Hub checks after each deploy: the landing page has a title and a description, and neither is empty.',
      ].join('\n'),
    keep: 'Every public page, also a new one, has its own title and description in the HTML the server sends.',
    leaveOut: 'the app has no public page',
  },
  {
    id: 'sitemap_robots',
    title: 'Sitemap and robots file',
    text: () =>
      [
        '`/sitemap.xml` and `/robots.txt` at the root of the site.',
        '',
        '- The sitemap is XML in UTF-8 and lists every page search engines should show, with its full address (`https://…`) and the landing page first. It lists no page that needs signing in, redirects or is private. A `lastmod` is there only when it is the true date of the last real change. Above 50,000 addresses or 50 MB it is split, with a sitemap index.',
        '- Full addresses use the host of the request, because the app can get a domain of its own later.',
        '- `robots.txt` is plain text, lets every crawler in (`User-agent: *`, `Allow: /`) and names the sitemap with its full address (`Sitemap: https://…/sitemap.xml`). `Disallow: /` is right on no public site, also not as a leftover of a test environment.',
        '- `robots.txt` keeps no page secret. A public page that should not be found has `<meta name="robots" content="noindex">` and stays readable for crawlers. A private one needs signing in.',
        '- Agent Hub checks after each deploy: both files answer, the sitemap lists the landing page, and neither `robots.txt` nor a `noindex` keeps search engines away from it.',
      ].join('\n'),
    keep: 'New public pages are in the sitemap, and `robots.txt` blocks none of them.',
    leaveOut: 'the app has no public page',
  },
  {
    id: 'made_with_link',
    title: '"Made with" link on pages users create',
    text: () =>
      [
        `Every page a user creates and others can open without signing in has one visible link "Made with <name of the app>" to the app's own landing page: \`${MADE_WITH_PATH}\`.`,
        '',
        '- The address is the same on every page. It never carries the name or id of a user or of the page, so it tells nobody more than the page does. The tag counts visits that came this way.',
        '- It is an ordinary link to the same site: readable, not hidden, and with no keywords in its text. Where a page is embedded in other sites it has `rel="nofollow"`.',
        `- \`.agent-hub/features.yaml\` has an entry with the id \`${MADE_WITH_FEATURE}\`, whose \`route\` is the path of one example page that is always there and holds nobody's data. The landing page links to it as an example.`,
        `- Agent Hub checks after each deploy: that page opens without signing in and links to the landing page with \`${MADE_WITH_SOURCE}\`.`,
      ].join('\n'),
    keep: `Every public page a user creates has the "Made with" link, and the example page named by \`${MADE_WITH_FEATURE}\` in \`.agent-hub/features.yaml\` stays.`,
    leaveOut: 'users create no page that others can open without signing in',
  },
  {
    id: 'invite_flow',
    title: 'Invite flow',
    text: () =>
      [
        'A signed-in user can invite somebody else, where the app gets better with more people, and the one invited lands where the invitation was meant to lead.',
        '',
        `- The user gets a link to copy, with \`${INVITE_SOURCE}\` in it. It holds a random code that can be withdrawn and ends after a while, and no name or address of a person.`,
        ...(mailSetup().state === 'ready'
          ? [
              "- The user can also type one address, and the app sends one mail to it through Agent Hub's relay (see **Mail**). Each invitation is a request of its own and counts against the app's daily limits.",
              '- It is no way to mail a list: one address per request, no upload and no paste of several, a small limit per user and day, and no second mail to the same address for the same invitation. When the relay refuses one, the user is told and still has the link.',
              '- The mail names who invites and to what. That text is fixed: what a user types is not sent to strangers.',
            ]
          : ['- This Hub cannot send mail for apps, so the link is all there is.']),
        `- \`.agent-hub/features.yaml\` has an entry with the id \`${INVITE_FEATURE}\`, whose \`route\` is the page where a user invites, with \`requiresSignIn: true\`.`,
        '- Agent Hub checks after each deploy that this page exists. It cannot sign in, so a test in the repository covers the rest.',
      ].join('\n'),
    keep: `Users can invite others one at a time. The page named by \`${INVITE_FEATURE}\` in \`.agent-hub/features.yaml\` stays, and it never becomes a way to mail many people at once.`,
    leaveOut: 'the app is used alone, and another person adds nothing to it',
  },
];

export const outreachTitle = (id: OutreachItemId): string =>
  OUTREACH_BASELINE.find((i) => i.id === id)!.title;

export const isOutreachItem = (id: string): id is OutreachItemId =>
  (OUTREACH_ITEM_IDS as readonly string[]).includes(id);

/** Deploys in a row that leave an item undecided before its row asks for a person. */
export const UNDECIDED_DEPLOYS = 3;

/** How an item stands. Only `ready` was seen on the live site, and `unknown` says neither. */
export interface OutreachStanding {
  id: OutreachItemId;
  title: string;
  state: 'ready' | 'missing' | 'failing' | 'unknown' | 'not_needed';
  reason: string;
  /** The live site was looked at and lacks it, so an epic has to bring it. */
  seenMissing: boolean;
}

/**
 * Why the plan of an epic left an item out, or null. The newest epic that says anything of
 * it decides: a ticket for it takes an earlier reason back.
 */
function leftOut(db: Database.Database, projectId: string): Map<OutreachItemId, string> {
  const epics = db
    .prepare(
      `SELECT e.id, e.description FROM kanban_epics e JOIN (
         SELECT epic_id, created_at FROM launch_runs WHERE project_id = @id
         UNION ALL
         SELECT epic_id, created_at FROM product_owner_runs
          WHERE project_id = @id AND state = 'started'
       ) r ON r.epic_id = e.id ORDER BY r.created_at DESC`,
    )
    .all({ id: projectId }) as Array<{ id: string; description: string | null }>;
  const cards = db
    .prepare('SELECT description FROM kanban_cards WHERE epic_id = ? AND description IS NOT NULL')
    .pluck();
  const open = new Set(OUTREACH_ITEM_IDS);
  const reasons = new Map<OutreachItemId, string>();
  for (const epic of epics) {
    const tickets = (cards.all(epic.id) as string[]).join('\n');
    for (const id of open) {
      const planned = new RegExp(`(?:launch|setup):${id}(?![a-z0-9_])`).test(tickets);
      const reason = planned ? null : leftOutReason(id, epic.description);
      if (reason) reasons.set(id, reason);
      if (planned || reason) open.delete(id);
    }
  }
  return reasons;
}

/** Every item as the last check of the live site left it. Of a self-running project only. */
export function outreachStanding(db: Database.Database, projectId: string): OutreachStanding[] {
  const check = readSiteCheck(db, projectId);
  const reasons = leftOut(db, projectId);
  return OUTREACH_BASELINE.map(({ id, title }): OutreachStanding => {
    const as = (state: OutreachStanding['state'], reason: string, seenMissing = false) => ({
      ...{ id, title, state, reason, seenMissing },
    });
    const reason = reasons.get(id);
    if (reason) return as('not_needed', `The plan left it out: ${reason}`);
    if (!check) {
      return as(
        'missing',
        'Not seen yet. Agent Hub looks for it on the live site after each production deploy that proved healthy.',
      );
    }
    const unknown = check.unknown[id];
    const deploys = unknown?.deploys ?? 0;
    const again = unknown && [
      unknown.reason,
      ...(deploys >= UNDECIDED_DEPLOYS
        ? [`That was so after the last ${deploys} deploys, so somebody has to look at it by hand.`]
        : []),
    ];
    const faults = check.faults.filter((f) => f.item === id);
    if (faults.length > 0) {
      const state = faults.some((f) => f.state === 'failing') ? 'failing' : 'missing';
      return as(
        state,
        [
          ...faults.map((f) => f.text),
          ...(again ? [`The last check could not look at all of it: ${again.join(' ')}`] : []),
        ].join(' '),
        true,
      );
    }
    return again
      ? as('unknown', `The last check could not tell: ${again.join(' ')}`)
      : as('ready', 'The last check of the live site found it.');
  });
}

/** Items no check has to look for, because the plan left them out. */
export const outreachLeftOut = (db: Database.Database, projectId: string): Set<OutreachItemId> =>
  new Set(leftOut(db, projectId).keys());

OUTREACH_BASELINE.forEach((item, i) =>
  registerLaunchPlanItem({
    ...{ id: item.id, kind: 'requirement', title: item.title, order: 100 + i * 10 },
    ...{ text: item.text, mayLeaveOut: item.leaveOut },
    keep: (ctx) => {
      const now = outreachStanding(getDb(), ctx.project.id).find((s) => s.id === item.id)!;
      if (now.state === 'not_needed') {
        return `${now.reason} When that is no longer true, plan a ticket that names \`setup:${item.id}\`:\n\n${item.text(ctx)}`;
      }
      return now.seenMissing
        ? `The live app lacks this. ${now.reason} What it has to be:\n\n${item.text(ctx)}`
        : item.keep;
    },
  }),
);
