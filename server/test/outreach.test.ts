/**
 * The outreach agent of a self-running project on the real board, the real approvals and the
 * real app email. Its agent is a script, and the mailbox, the pages and the forms are
 * stand-ins: nothing is posted, mailed or opened anywhere.
 */
import { randomUUID } from 'crypto';
import express, { type NextFunction, type Request, type Response } from 'express';
import supertest from 'supertest';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { getRequest } from './helpers.js';
import { autonomy, withEverythingRefused } from './autonomy.js';
import { agentAcceptsAutonomousTickets, isAutonomyLockedOff } from '../agent-autonomy.js';
import { ASK_KIND, asksBefore } from '../outreach-ask.js';
import { sweepWaitingApprovals } from '../always-ask.js';
import { answerApprovalRequest } from '../approval-requests.js';
import { getApprovalRequest } from '../approvals-store.js';
import type { AuthenticatedRequest } from '../auth.js';
import { getDb, getStmts } from '../db.js';
import { AGENT_HUB_SESSION_ID_HEADER } from '../kanban-caller-session.js';
import { assignKanbanCard } from '../kanban-assign.js';
import { buildReport } from '../operations-report-content.js';
import { getActiveOrgId, getOrgsDb } from '../orgs.js';
import { createMembership } from '../memberships-store.js';
import {
  findOutreachAgent,
  outreachApiGuard,
  outreachBrowserGate,
  outreachActionRefusal,
} from '../outreach-agent.js';
import { MAX_DRAFTS_PER_RUN, handInOutreach, type HandedIn } from '../outreach-drafting.js';
import {
  getDraft,
  insertDraft,
  listDrafts,
  listOutreachRuns,
  listRefusals,
  optOut,
  patchDraft,
} from '../outreach-drafts-store.js';
import { setOutreachPlatform, type OutreachPlatform } from '../outreach-platform.js';
import type { OutreachDraftRow } from '../outreach-schema.js';
import { approveDraft, initOutreachApproval } from '../outreach-send.js';
import {
  MAX_WAITING,
  OUTREACH_TICK_MS,
  SHIPPED_SETTLE_MS,
  createOutreach,
  outreachWire,
  type OutreachDeps,
} from '../outreach.js';
import { takenOverAutonomy } from '../project-autonomy.js';
import { readSetupStatus } from '../project-setup-status.js';
import { deleteProjectScopedRows } from '../project-owner-cascade.js';
import createOutreachRoutes from '../routes/outreach.js';
import { pickMainDevAgent } from '../routing.js';
import type { ChatMessage, KanbanCardRow, Project, RouteDeps } from '../types.js';
import { __resetPlanningIdle } from '../unattended-epic-plan.js';
import { endUnattendedTurn } from '../unattended-turn.js';
import { createUser } from '../users-store.js';
import type { ProjectAutonomy } from '../../shared/utils/projectAutonomy.js';
import type { OutreachDraftWire, OutreachWire } from '../../shared/utils/outreach.js';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const APP = 'orders.example-apps.com';
let routeDeps: RouteDeps;
let request: supertest.Agent;
let owner: string;
let other: string;
let clock = Date.now();

const MESSAGE = {
  ...{ kind: 'message', target: 'Ada Lovelace', address: 'ada@market.example' },
  ...{ sourceUrl: 'https://market.example/contact', reason: 'She runs the market in Ulm.' },
  subject: 'Orders for the stalls of your market',
  text: `Hello Ada,\n\nour app shows traders tomorrow's orders. Have a look: https://${APP}/`,
};
const POST = {
  ...{ kind: 'community_post', target: 'Traders Forum', url: 'https://forum.example/c/tools' },
  ...{ reason: 'They talk about tools for stalls.', subject: '' },
  text: `We built a list of tomorrow's orders for people who sell at markets. It prints one page for the van. https://${APP}/ Tell us what is missing.`,
  rules: { quotes: ['Show your own tools on Fridays only.'], url: 'https://forum.example/rules' },
};
const ENTRY = {
  ...{ kind: 'directory', target: 'Tool List', url: 'https://tools.example/submit' },
  reason: 'It lists tools for small shops.',
  fields: [
    { selector: '#name', label: 'Name', value: 'Orders' },
    { selector: '#site', label: 'Website', value: `https://${APP}/` },
    { selector: '#mail', label: 'Email', value: '{{contact_email}}' },
  ],
  submit: '#send',
};
const NEWS = {
  ...{ kind: 'announcement', target: 'Everybody', reason: 'The search shipped.' },
  ...{ subject: 'Find an order by its number', text: `There is a search now: https://${APP}/` },
};
const PAGES: Record<string, string> = {
  'https://market.example/contact':
    '<a href="mailto:ada@market.example">Ada</a>, bob&#64;market.example',
  'https://forum.example/rules': '<ul><li>Show your <b>own</b> tools on Fridays only.</li></ul>',
};

beforeAll(async () => {
  request = await getRequest();
  routeDeps = (await import('../index.js')).routeDeps as RouteDeps;
  const user = (name: string, role: 'Owner' | 'Admin') => {
    const { id } = createUser({
      username: `outreach-${name}-${randomUUID()}@example.com`,
      ...{ passwordHash: 'h', createdAt: '2026-01-01T00:00:00Z' },
    });
    createMembership(id, getActiveOrgId(), role);
    return id;
  };
  owner = user('owner', 'Owner');
  other = user('admin', 'Admin');
}, 60_000);

let restore = () => {};
let sendMessage: ReturnType<typeof vi.fn>;
let submitEntry: ReturnType<typeof vi.fn>;
let submitted: Array<{ subject: string; allowedBy: string }> = [];
let announcement: { state: string; detail: string | null; recipients: number; sent: number };
let mailbox: ReturnType<OutreachPlatform['mailbox']>;
const connected = { email: 'me@gmail.example', accountId: 'g1', problem: null, seesReplies: true };
/** As an approval stores the account it was given for. */
const FROM_MINE = { approved_account: 'g1', approved_from: 'me@gmail.example' };
const second = { ...connected, email: 'two@gmail.example', accountId: 'g2' };
const unconnected = {
  email: null,
  accountId: null,
  problem: 'No Gmail is connected.',
  seesReplies: false,
};
let repliers: string[] = [];

beforeEach(() => {
  // Noon, so that an hour more or less is the same UTC day.
  clock = Math.floor(Date.now() / DAY) * DAY + 12 * HOUR;
  vi.useFakeTimers({ toFake: ['Date'], now: clock });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
  mailbox = { ...connected };
  repliers = [];
  submitted = [];
  announcement = { state: 'submitted', detail: null, recipients: 0, sent: 0 };
  let n = 0;
  sendMessage = vi.fn(async () => ({ sent: true, messageId: `gmail-${++n}`, threadId: `t-${n}` }));
  submitEntry = vi.fn(async () => ({
    submitted: true,
    result: 'Handed in. The page then said: Thanks',
  }));
  restore = setOutreachPlatform({
    mailbox: (userId) => (userId === owner ? mailbox : unconnected),
    sendMessage: sendMessage as never,
    submitEntry: submitEntry as never,
    repliers: async () => repliers,
    readPage: async (url) => {
      const page = PAGES[url];
      if (page === undefined) throw new Error('the page answered 404');
      return page;
    },
    announcementProblem: () => null,
    submitAnnouncement: ({ subject, allowedBy }) => {
      submitted.push({ subject, allowedBy });
      return { ok: true, id: 'news-1' };
    },
    readAnnouncement: () => announcement as never,
    ownHosts: () => [APP],
  });
});
afterEach(() => {
  restore();
  vi.useRealTimers();
  vi.restoreAllMocks();
  __resetPlanningIdle();
});

class World {
  id = `outreach-${randomUUID().slice(0, 8)}`;
  project!: Project;
  runner!: ReturnType<typeof createOutreach>;
  prompts: string[] = [];
  sessions: string[] = [];
  handed: HandedIn[] = [];
  notices: string[] = [];
  turn: Promise<void> = Promise.resolve();
  /** What the agent does with its turn. */
  agent: (sessionId: string) => Promise<void> = async (s) => {
    await this.hand(s, 'draft', MESSAGE);
  };
  deps!: OutreachDeps;

  async make(over: Partial<ProjectAutonomy> | null = {}): Promise<this> {
    await request
      .post('/api/projects')
      .send({ id: this.id, name: 'Orders', cwd: `/tmp/${this.id}` })
      .expect(201);
    await request
      .post('/api/agents')
      .send({ id: `${this.id}-dev`, projectId: this.id, name: 'Dev', role: 'dev' })
      .expect(201);
    this.project = routeDeps.findProject(this.id)!;
    if (over) {
      this.project.autonomy = autonomy({
        ownerUserId: owner,
        outreach: { senderName: 'Owner Inc', senderAddress: '1 Main Street, Ulm' },
        ...over,
      });
    }
    this.deps = {
      ...(routeDeps as RouteDeps & OutreachDeps),
      now: () => clock,
      getProjects: () => [this.project],
      isSessionBusy: () => false,
      willResume: () => false,
      projectViewers: () => [],
      notify: async (event) => {
        this.notices.push(String(event.title));
        return { settled: event.notifyUserIds as string[] };
      },
      handleChat: (async (_ws: unknown, msg: ChatMessage) => {
        this.prompts.push(msg.content as string);
        this.sessions.push(msg.sessionId);
        this.turn = this.agent(msg.sessionId).then(() => this.end(msg.sessionId));
        await this.turn;
      }) as never,
    };
    this.runner = createOutreach(this.deps);
    return this;
  }
  end = (sessionId: string, asked: string[] = []) =>
    endUnattendedTurn({ sessionId, text: 'Done.', asked, willResume: false }, null);
  hand = async (sessionId: string, op: string, input: unknown): Promise<HandedIn> => {
    const answer = await handInOutreach(this.project, sessionId, op, input, {
      ...{ broadcast: () => {}, now: () => clock },
    });
    this.handed.push(answer);
    return answer;
  };
  tick = async (ms = OUTREACH_TICK_MS): Promise<void> => {
    clock += ms;
    vi.setSystemTime(clock);
    await this.runner.tick();
    await this.turn;
  };
  /** Until its first scheduled run is over. */
  async run(): Promise<void> {
    await this.tick(0);
    await this.tick(8 * DAY);
    await this.tick();
  }
  drafts = (): OutreachDraftRow[] => listDrafts(this.id);
  draft = (kind: string): OutreachDraftRow => this.drafts().find((d) => d.kind === kind)!;
  cards = () =>
    getDb()
      .prepare(
        `SELECT c.* FROM kanban_cards c JOIN kanban_boards b ON b.id = c.board_id WHERE b.project_id = ?`,
      )
      .all(this.id) as KanbanCardRow[];
  /** A draft as if a run had written it. */
  put(over: Partial<OutreachDraftRow> = {}, target: object = {}): OutreachDraftRow {
    return insertDraft({
      ...{ project_id: this.id, run_id: 'seeded', kind: 'message', reason: MESSAGE.reason },
      ...{ subject: MESSAGE.subject, body: MESSAGE.text, campaign: 'outreach-message-abc123' },
      target_json: JSON.stringify({
        ...{ name: MESSAGE.target, address: MESSAGE.address, sourceUrl: MESSAGE.sourceUrl },
        ...target,
      }),
      created_at: clock,
      ...over,
    });
  }
  withoutAsking(kind: 'message' | 'announcement' | 'directory', limit?: number): void {
    const a = this.project.autonomy!;
    this.project.autonomy = {
      ...a,
      alwaysAskRemoved: [...(a.alwaysAskRemoved ?? []), ASK_KIND[kind]],
      outreach: {
        ...a.outreach,
        ...(limit && { dailyLimits: { [kind]: limit } }),
        ...(kind === 'message' && { unaskedFrom: { accountId: 'g1', email: connected.email } }),
      },
    };
  }
  wire = (): OutreachWire =>
    outreachWire(this.project, {
      ...{ config: routeDeps.config, canChange: true, canSendWithoutAsking: true },
      ...{ canDecide: () => true, now: clock },
    })!;
}

/** The routes as somebody. */
function as(
  who: 'owner' | 'admin' | 'owner-agent' | 'owner-key' | 'user',
  w: World,
  broadcast: (event: Record<string, unknown>) => void = () => {},
): (method: 'get' | 'put' | 'post', url: string, body?: object) => supertest.Test {
  const app = express();
  app.use(express.json());
  app.use((req: Request, _res: Response, next: NextFunction) => {
    const r = req as AuthenticatedRequest;
    r.authUserId = who === 'admin' || who === 'user' ? other : owner;
    r.authRole = who === 'admin' ? 'Admin' : who === 'user' ? 'User' : 'Owner';
    if (who === 'owner-key') r.authViaUserApiKey = true;
    if (who === 'owner-agent') req.headers[AGENT_HUB_SESSION_ID_HEADER] = 'some-session';
    next();
  });
  app.use(
    createOutreachRoutes({
      ...{ findProject: (id) => (id === w.id ? w.project : null), saveProjects: () => {} },
      ...{ broadcast, config: routeDeps.config },
    }),
  );
  return (method, url, body) => {
    const call = supertest(app)[method](`/api/projects/${w.id}/outreach${url}`);
    return body ? call.send(body) : call;
  };
}

describe('a run', () => {
  it('writes drafts of each kind with target and reason, and files the page as a card', async () => {
    const w = await new World().make();
    w.agent = async (s) => {
      for (const d of [MESSAGE, POST, ENTRY, NEWS]) await w.hand(s, 'draft', d);
      await w.hand(s, 'page', {
        ...{ title: 'Orders for market traders', why: 'People search for that.' },
        outline: 'What it does\nWho it is for',
      });
    };
    await w.run();
    expect(w.handed.map((h) => h.message).filter((_, i) => !w.handed[i]!.ok)).toEqual([]);
    expect(listOutreachRuns(w.id)[0]).toMatchObject({ state: 'done', trigger: 'schedule' });
    const wires = w.wire().drafts;
    expect(wires.map((d) => d.kind).sort()).toEqual([
      ...['announcement', 'community_post', 'directory', 'message'],
    ]);
    for (const d of wires) {
      expect(d.state).toBe('drafted');
      expect(d.target.name).toBeTruthy();
      expect(d.reason).toBeTruthy();
      expect(JSON.stringify([d.text, d.form])).toContain(`utm_campaign=${d.campaign}`);
    }
    const post = wires.find((d) => d.kind === 'community_post')!;
    expect(post.rules).toEqual({ ...POST.rules, found: true });
    const card = w
      .cards()
      .find((c) => c.title === 'Add a page to the site: Orders for market traders');
    expect(card).toMatchObject({ assignee: null, session_id: null, epic_id: null });
    expect(wires.some((d) => d.text.includes('What it does'))).toBe(false);
  });

  it('follows an epic that ships, and not one that shipped before there was an agent', async () => {
    const w = await new World().make();
    const epic = async (name: string) => {
      const base = `/api/projects/${w.id}/board`;
      const { body: board } = await request.get(base).expect(200);
      const { body: made } = await request.post(`${base}/epics`).send({ name }).expect(200);
      const { body: card } = await request.post(`${base}/cards`).send({
        ...{ title: `Ticket of ${name}`, columnId: board.columns[0].id, epicId: made.id },
        sessionId: null,
      });
      const done = board.columns.find((c: { name: string }) => c.name === 'Done').id;
      return () =>
        getDb().prepare('UPDATE kanban_cards SET column_id = ? WHERE id = ?').run(done, card.id);
    };
    (await epic('Old'))();
    const ship = await epic('Search');
    await w.tick(0);
    await w.tick(SHIPPED_SETTLE_MS);
    expect(w.prompts).toHaveLength(0);
    ship();
    await w.tick();
    await w.tick(SHIPPED_SETTLE_MS);
    await w.tick();
    expect(listOutreachRuns(w.id)).toMatchObject([{ state: 'done', trigger: 'epic_completed' }]);
    expect(w.prompts[0]).toContain('"Search"');
  });

  it('does not run while the project is paused, over a cap or turned off', async () => {
    const paused = await new World().make({ paused: true });
    const off = await new World().make({ enabled: false });
    await paused.run();
    await off.run();
    const capped = await new World().make();
    await withEverythingRefused(() => capped.run());
    for (const w of [paused, off, capped]) {
      expect(w.prompts).toEqual([]);
      expect(listOutreachRuns(w.id)).toEqual([]);
    }
  });

  it('may write nothing with a reason, and tells the owner after three empty runs', async () => {
    const w = await new World().make();
    w.agent = async (s) => void (await w.hand(s, 'nothing', { reason: 'Nobody fits.' }));
    await w.run();
    expect(w.wire().runs[0]).toMatchObject({ state: 'nothing', reason: 'Nobody fits.', drafts: 0 });

    const empty = await new World().make();
    empty.agent = async () => {};
    await empty.run();
    for (let i = 0; i < 6; i++) await empty.tick(3 * 60_000);
    expect(listOutreachRuns(empty.id)[0]).toMatchObject({ state: 'failed', attempts: 3 });
    expect(empty.notices).toEqual(['The outreach agent of Orders wrote no drafts']);
  });

  it('stops at the drafts per run, and holds while many wait for an answer', async () => {
    const w = await new World().make();
    w.agent = async (s) => {
      const people = 'Ann Bea Cleo Dora Edda Finn Gerd Hans Ida Jon'.split(' ');
      PAGES['https://people.example/'] = people.map((p) => `${p}@people.example`).join(' ');
      for (const p of people) {
        await w.hand(s, 'draft', {
          ...{ ...MESSAGE, target: `${p} Smith`, address: `${p}@people.example` },
          sourceUrl: 'https://people.example/',
        });
      }
    };
    await w.run();
    expect(w.drafts()).toHaveLength(MAX_DRAFTS_PER_RUN);
    expect(w.handed.at(-1)).toMatchObject({ ok: false });
    expect(w.wire().runs[0]).toMatchObject({ drafts: MAX_DRAFTS_PER_RUN, refused: 2 });

    const full = await new World().make();
    for (let i = 0; i < MAX_WAITING; i++) {
      full.put({ kind: 'community_post', created_at: clock - 30 * DAY });
    }
    await full.run();
    expect(full.prompts).toEqual([]);
    expect(full.wire().hold?.code).toBe('too_many_waiting');
  });

  it('reads the visits and sign-ups of the site and the links of a draft that was sent', async () => {
    const w = await new World().make();
    const post = w.put(
      { kind: 'community_post', campaign: 'outreach-post-aa11bb' },
      {
        ...{ name: 'Traders Forum', url: 'https://www.forum.example/c/tools' },
      },
    );
    patchDraft(post.id, { state: 'sent_by_person', sent_at: clock });
    await w.tick(0);
    clock += 8 * DAY;
    const day = new Date(clock - DAY).toISOString().slice(0, 10);
    getOrgsDb()
      .prepare(
        `INSERT INTO visit_counts (org_id, project_id, day, kind, name, visits, sign_ups)
         VALUES (@org, @id, @day, 'referrer', 'forum.example', 14, 3),
                (@org, @id, @day, 'campaign', 'outreach-post-aa11bb', 9, 2)`,
      )
      .run({ org: getActiveOrgId(), id: w.id, day });
    await w.tick();
    expect(w.prompts[0]).toMatch(
      /community post for "Traders Forum".*sent by a person.*Its links brought 9 visits, 2 sign-ups\. From forum\.example: 14 visits, 3 sign-ups\./,
    );
    expect(w.wire().drafts.find((d) => d.id === post.id)!.result).toMatchObject({
      ...{ visits: 9, signUps: 2 },
    });
  });

  it('names nobody by address in what the agent reads', async () => {
    const w = await new World().make();
    patchDraft(w.put().id, { state: 'sent_by_hub', sent_at: clock });
    await w.run();
    expect(w.prompts[0]).toContain('"Ada Lovelace"');
    expect(w.prompts[0]).not.toContain('ada@market.example');
  });
});

describe('what may not be a draft', () => {
  const refused = async (input: object, w?: World) => {
    w ??= await new World().make();
    let answer!: HandedIn;
    w.agent = async (s) => void (answer = await w!.hand(s, 'draft', input));
    await w.run();
    expect(answer.ok, answer.message).toBe(false);
    expect(w.drafts().filter((d) => d.run_id !== 'seeded')).toEqual([]);
    expect(listRefusals(w.id, 0, clock + DAY).length).toBeGreaterThan(0);
    return answer.message;
  };

  it('a second community post with nearly the same text, in one run and weeks later', async () => {
    const w = await new World().make();
    const again = {
      ...{ ...POST, target: 'Stall Talk', url: 'https://stalls.example/' },
      text: POST.text.replace('people who sell at markets', 'folks who sell at fairs'),
    };
    w.agent = async (s) => {
      await w.hand(s, 'draft', POST);
      await w.hand(s, 'draft', again);
    };
    await w.run();
    expect(w.handed).toMatchObject([{ ok: true }, { ok: false }]);
    expect(w.handed[1]!.message).toContain('nearly the same as the post for Traders Forum');
    w.agent = async (s) => void (await w.hand(s, 'draft', again));
    await w.tick(20 * DAY);
    await w.tick();
    expect(w.drafts()).toHaveLength(1);
  });

  it('a message to an address that is not on the page it names', async () => {
    const why = await refused({ ...MESSAGE, address: 'eve@market.example' });
    expect(why).toContain('The address is not on');
    expect(await refused({ ...MESSAGE, sourceUrl: 'https://gone.example/' })).toContain('404');
    expect(await refused({ ...MESSAGE, sourceUrl: undefined })).toContain('sourceUrl');
  });

  it('a message to somebody who was messaged before or asked not to be contacted', async () => {
    const before = await new World().make();
    before.put({ state: 'approved', approved_by: owner, approved_for: owner, ...FROM_MINE });
    await before.tick(0);
    expect(sendMessage).toHaveBeenCalledOnce();
    expect(await refused({ ...MESSAGE, address: 'ADA+new@market.example' }, before)).toContain(
      'messaged before',
    );
    // Another address of the same person.
    PAGES['https://ada.example/'] = 'hello@ada.example';
    expect(
      await refused(
        { ...MESSAGE, address: 'hello@ada.example', sourceUrl: 'https://ada.example/' },
        before,
      ),
    ).toContain('messaged before');

    const out = await new World().make();
    optOut(out.id, { address: 'ada@market.example', name: 'Ada Lovelace' }, clock);
    expect(await refused(MESSAGE, out)).toContain('asked not to be contacted');
  });

  it('quoted rules that are not on the page they are from', async () => {
    const rules = { ...POST.rules, quotes: ['Advertising is always welcome here.'] };
    expect(await refused({ ...POST, rules })).toContain('word for word');
  });

  it('anything handed in by a session that is not the open run', async () => {
    const w = await new World().make();
    expect(await w.hand('another-session', 'draft', MESSAGE)).toMatchObject({ ok: false });
    await w.run();
    expect(await w.hand(w.sessions[0]!, 'draft', NEWS)).toMatchObject({ ok: false });
    expect(w.drafts()).toHaveLength(1);
  });
});

describe('with asking', () => {
  it.each(['supervised', 'self_running'] as const)(
    'nothing leaves a %s project before a person approves it',
    async (level) => {
      const w = await new World().make({ level });
      w.agent = async (s) => {
        for (const d of [MESSAGE, POST, ENTRY, NEWS]) await w.hand(s, 'draft', d);
      };
      await w.run();
      for (let i = 0; i < 5; i++) await w.tick(HOUR);
      expect(w.drafts().map((d) => d.state)).toEqual(Array(4).fill('drafted'));
      expect(sendMessage).not.toHaveBeenCalled();
      expect(submitEntry).not.toHaveBeenCalled();
      expect(submitted).toEqual([]);
      expect(w.wire().settings.kinds.map((k) => k.sendWithoutAsking)).toEqual([
        false,
        false,
        false,
      ]);
      // The three the Hub can send wait in the approvals of the owner.
      const asked = w.drafts().filter((d) => d.approval_id);
      expect(asked.map((d) => d.kind).sort()).toEqual(['announcement', 'directory', 'message']);
      for (const d of asked) {
        expect(getApprovalRequest(d.approval_id!)).toMatchObject({
          ...{ status: 'pending', userId: owner },
        });
      }
    },
  );

  it('sends an approved message once from the Gmail of the owner, with its id', async () => {
    const w = await new World().make();
    const row = w.put();
    await w.tick(0);
    await as('owner', w)('post', `/drafts/${row.id}/approve`, { revision: 1 }).expect(200);
    await w.tick();
    await w.tick();
    expect(sendMessage).toHaveBeenCalledOnce();
    const sent = sendMessage.mock.calls[0]![0];
    expect(sent).toMatchObject({ userId: owner, accountId: 'g1', to: 'ada@market.example' });
    expect(sent.text).toContain('Owner Inc\n1 Main Street, Ulm');
    expect(sent.text).toContain('This message advertises Orders.');
    expect(sent.text).toContain('I found your address at https://market.example/contact.');
    expect(sent.text).toContain('just reply and say so');
    const wire = w.wire().drafts[0]!;
    expect(wire).toMatchObject({
      ...{ state: 'sent_by_hub', sendsFrom: 'me@gmail.example', withoutAsking: false },
      result: { messageId: 'gmail-1' },
      approvalId: null,
    });
    expect(wire.fullText).toBe(sent.text);
    expect(getApprovalRequest(getDraft(row.id)!.approval_id ?? '')).toBeNull();
  });

  it('hears the answer given in the approvals list, and a day without one', async () => {
    const w = await new World().make();
    const yes = w.put();
    const no = w.put({}, { name: 'Bob Ross', address: 'bob@market.example' });
    const late = w.put({}, { name: 'Cy Young', address: 'cy@market.example' });
    await w.tick(0);
    const ask = (id: string) => getDraft(id)!.approval_id!;
    expect(ask(late.id)).toBeTruthy();
    expect(answerApprovalRequest(ask(yes.id), 'allow_once', owner, clock).ok).toBe(true);
    expect(answerApprovalRequest(ask(no.id), 'deny', owner, clock).ok).toBe(true);
    await sweepWaitingApprovals(clock);
    await w.tick();
    expect(getDraft(yes.id)!.state).toBe('sent_by_hub');
    expect(getDraft(no.id)).toMatchObject({ state: 'declined', detail: 'A person said no.' });
    await sweepWaitingApprovals(clock + 2 * DAY);
    expect(getDraft(late.id)).toMatchObject({ state: 'declined' });
    expect(getDraft(late.id)!.detail).toContain('Nobody answered within 24 hours');
    expect(sendMessage).toHaveBeenCalledOnce();
  });

  it('keeps a message as a draft without Gmail, without the right to send and without a sender', async () => {
    for (const box of [
      unconnected,
      { ...unconnected, problem: 'without permission to send mail' },
    ]) {
      const w = await new World().make();
      mailbox = box;
      const row = w.put();
      await w.tick(0);
      const res = await as('owner', w)('post', `/drafts/${row.id}/approve`).expect(409);
      expect(res.body.code).toBe('outreach_no_gmail');
      await w.tick();
      expect(w.wire().drafts[0]).toMatchObject({
        ...{ state: 'drafted', onApproval: { action: 'copy' }, result: { messageId: null } },
      });
      expect(getDraft(row.id)!.approval_id).toBeNull();
    }
    mailbox = { ...connected };
    const nobody = await new World().make({ outreach: {} });
    const row = nobody.put();
    await nobody.tick(0);
    expect(approveDraft(nobody.project, row, owner)).toMatchObject({ code: 'outreach_no_sender' });
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it('refuses an approved draft whose recipient was messaged or opted out since', async () => {
    const w = await new World().make();
    const [first, second] = [w.put(), w.put()];
    const third = w.put({}, { name: 'Bob Ross', address: 'bob@market.example' });
    const api = as('owner', w);
    await api('post', `/drafts/${first.id}/approve`).expect(200);
    await api('post', `/drafts/${second.id}/approve`).expect(200);
    await w.tick(0);
    await w.tick();
    expect(sendMessage).toHaveBeenCalledOnce();
    expect(getDraft(second.id)).toMatchObject({ state: 'drafted', message_id: null });
    const again = await api('post', `/drafts/${second.id}/approve`).expect(409);
    expect(again.body).toMatchObject({ code: 'outreach_messaged_before' });
    expect(again.body.error).toContain('messaged before');
    optOut(w.id, { address: 'bob@market.example', name: 'Bob Ross' }, clock);
    const out = await api('post', `/drafts/${third.id}/approve`).expect(409);
    expect(out.body.error).toContain('asked not to be contacted');
  });

  it('never sends twice when nobody knows whether it left', async () => {
    const w = await new World().make();
    sendMessage.mockResolvedValue({ sent: false, sure: false, again: false, error: 'timeout' });
    const row = w.put();
    await as('owner', w)('post', `/drafts/${row.id}/approve`).expect(200);
    for (let i = 0; i < 4; i++) await w.tick(HOUR);
    expect(sendMessage).toHaveBeenCalledOnce();
    expect(getDraft(row.id)).toMatchObject({ state: 'unconfirmed', person_only: 1 });
    expect(w.wire().drafts[0]).toMatchObject({
      ...{ state: 'unconfirmed', onApproval: { action: 'none' } },
    });
    await as('owner', w)('post', `/drafts/${row.id}/approve`).expect(409);
    // A Hub that stopped while it was sending finds the same.
    const cut = w.put(
      {
        state: 'approved',
        approved_by: owner,
        approved_for: owner,
        ...FROM_MINE,
        sending_at: clock,
      },
      {
        ...{ name: 'Bob Ross', address: 'bob@market.example' },
      },
    );
    await w.tick();
    expect(getDraft(cut.id)).toMatchObject({ state: 'unconfirmed', person_only: 1 });
    // A person settles it.
    await as('owner', w)('post', `/drafts/${cut.id}/sent`).expect(200);
    expect(getDraft(cut.id)!.state).toBe('sent_by_person');
    expect(sendMessage).toHaveBeenCalledOnce();
  });

  it('frees the recipient again when Gmail surely refused it', async () => {
    const w = await new World().make();
    sendMessage.mockResolvedValueOnce({ sent: false, sure: true, again: true, error: 'busy' });
    const row = w.put();
    await as('owner', w)('post', `/drafts/${row.id}/approve`).expect(200);
    await w.tick(0);
    expect(getDraft(row.id)).toMatchObject({ state: 'approved' });
    await w.tick(HOUR);
    expect(getDraft(row.id)).toMatchObject({ state: 'sent_by_hub', message_id: 'gmail-1' });
  });

  it('asks again after an edit, and refuses an edit that breaks a rule', async () => {
    const w = await new World().make();
    const row = w.put();
    await w.tick(0);
    const old = getDraft(row.id)!.approval_id!;
    const api = as('owner', w);
    await api('put', `/drafts/${row.id}`, { text: 'See https://evil.example/' }).expect(422);
    await api('put', `/drafts/${row.id}`, { subject: 'RE: our call' }).expect(422);
    await api('put', `/drafts/${row.id}`, { text: 'Hello Ada, short and new.' }).expect(200);
    expect(getApprovalRequest(old)!.status).toBe('cancelled');
    await api('post', `/drafts/${row.id}/approve`, { revision: 1 })
      .expect(409)
      .expect((r) => expect(r.body.code).toBe('outreach_draft_changed'));
    await w.tick();
    expect(getDraft(row.id)!.approval_id).not.toBe(old);
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it('submits an approved directory entry and records the result, or leaves it to the person', async () => {
    const w = await new World().make();
    w.agent = async (s) => void (await w.hand(s, 'draft', ENTRY));
    await w.run();
    const id = w.draft('directory').id;
    await as('admin', w)('post', `/drafts/${id}/approve`).expect(200);
    await w.tick();
    expect(submitEntry.mock.calls[0]![0]).toMatchObject({
      ...{ url: ENTRY.url, contact: { email: 'me@gmail.example', name: 'Owner Inc' } },
    });
    expect(w.wire().drafts[0]).toMatchObject({
      ...{ state: 'sent_by_hub', result: { text: 'Handed in. The page then said: Thanks' } },
    });
    submitEntry.mockResolvedValueOnce({
      submitted: false,
      sure: true,
      reason: 'It has a CAPTCHA.',
    });
    const next = w.put({
      ...{ kind: 'directory', body: '', subject: '', form_json: getDraft(id)!.form_json },
      target_json: getDraft(id)!.target_json,
    });
    await as('owner', w)('post', `/drafts/${next.id}/approve`).expect(200);
    await w.tick();
    expect(getDraft(next.id)).toMatchObject({ state: 'drafted', person_only: 1 });
    expect(getDraft(next.id)!.detail).toContain('It has a CAPTCHA.');
  });

  it('tags the links in a form a person changed, hands them in so, and finds their visits', async () => {
    const w = await new World().make();
    w.agent = async (s) => void (await w.hand(s, 'draft', ENTRY));
    await w.run();
    const row = w.draft('directory');
    const form = {
      fields: [
        { selector: '#site', label: 'Website', value: `https://${APP}/start` },
        { selector: '#mail', label: 'Email', value: '{{contact_email}}' },
      ],
      submit: '#send',
    };
    const api = as('owner', w);
    await api('put', `/drafts/${row.id}`, { form }).expect(200);
    await api('post', `/drafts/${row.id}/approve`, { revision: 2 }).expect(200);
    await w.tick();
    const handed = submitEntry.mock.calls[0]![0].form.fields[0].value;
    expect(handed).toBe(`https://${APP}/start?utm_campaign=${row.campaign}`);
    getOrgsDb()
      .prepare(
        `INSERT INTO visit_counts (org_id, project_id, day, kind, name, visits, sign_ups)
         VALUES (?, ?, ?, 'campaign', ?, 6, 1)`,
      )
      .run(
        ...[getActiveOrgId(), w.id, new Date(clock).toISOString().slice(0, 10)],
        new URL(handed).searchParams.get('utm_campaign'),
      );
    expect(w.wire().drafts.find((d) => d.id === row.id)!.result).toMatchObject({
      ...{ visits: 6, signUps: 1 },
    });
  });

  it('hands an approved announcement to the app email and follows it', async () => {
    const w = await new World().make();
    w.agent = async (s) => void (await w.hand(s, 'draft', NEWS));
    await w.run();
    const { id } = w.draft('announcement');
    await as('admin', w)('post', `/drafts/${id}/approve`).expect(200);
    await w.tick();
    await w.tick();
    expect(submitted).toEqual([{ subject: NEWS.subject, allowedBy: other }]);
    expect(getDraft(id)).toMatchObject({ state: 'approved', announcement_id: 'news-1' });
    announcement = { state: 'sent', detail: null, recipients: 31, sent: 31 };
    await w.tick();
    expect(getDraft(id)).toMatchObject({ state: 'sent_by_hub', result: 'Sent to 31 people.' });
    expect(sendMessage).not.toHaveBeenCalled();
  });
});

describe('without asking', () => {
  it('sends messages up to the daily limit and the rest on the next day', async () => {
    const w = await new World().make();
    const ids = ['Ann Lee', 'Bea Moe', 'Cleo Ray'].map(
      (name) => w.put({}, { name, address: `${name.split(' ')[0]}@people.example` }).id,
    );
    w.withoutAsking('message', 2);
    for (let i = 0; i < 6; i++) await w.tick();
    expect(sendMessage).toHaveBeenCalledTimes(2);
    expect(ids.map((id) => getDraft(id)!.state)).toEqual(['sent_by_hub', 'sent_by_hub', 'drafted']);
    expect(w.wire().settings.kinds[0]).toMatchObject({ dailyLimit: 2, sentToday: 2 });
    expect(w.wire().drafts.at(-1)).toMatchObject({ withoutAsking: true });
    await w.tick(DAY);
    await w.tick();
    expect(sendMessage).toHaveBeenCalledTimes(3);
  });

  it('holds what was let through already to a limit that is lowered before it is sent', async () => {
    const w = await new World().make();
    const ids = ['Ann Lee', 'Bea Moe', 'Cleo Ray', 'Dora Fox', 'Edda Kay'].map(
      (name) => w.put({}, { name, address: `${name.split(' ')[0]}@people.example` }).id,
    );
    w.withoutAsking('message', 20);
    await w.tick();
    await w.tick();
    expect(sendMessage).toHaveBeenCalledOnce();
    expect(ids.slice(1).map((id) => getDraft(id)!.state)).toEqual(Array(4).fill('approved'));
    await as('owner', w)('put', '/settings', { dailyLimits: { message: 2 } }).expect(200);
    for (let i = 0; i < 6; i++) await w.tick();
    expect(sendMessage).toHaveBeenCalledTimes(2);
    expect(ids.slice(2).map((id) => getDraft(id)!.state)).toEqual(Array(3).fill('drafted'));
    expect(getDraft(ids[4]!)!.detail).toContain('daily limit');
    // A person's own word is not held to it, and the rest goes on the next day.
    await as('owner', w)('post', `/drafts/${ids[4]}/approve`).expect(200);
    await w.tick();
    expect(getDraft(ids[4]!)!.state).toBe('sent_by_hub');
    await w.tick(DAY);
    for (let i = 0; i < 4; i++) await w.tick();
    expect(sendMessage).toHaveBeenCalledTimes(5);
  });

  it('has 20 messages a day as the default, and sends nothing of the other kinds', async () => {
    const w = await new World().make();
    expect(w.wire().settings.kinds[0]!.dailyLimit).toBe(20);
    w.withoutAsking('message');
    w.put({
      ...{ kind: 'announcement', target_json: '{"name":"Signed-up users"}' },
    });
    w.put(
      { kind: 'community_post', rules_json: JSON.stringify({ ...POST.rules, found: true }) },
      {
        ...{ name: 'Traders Forum', url: POST.url },
      },
    );
    for (let i = 0; i < 3; i++) await w.tick();
    expect(submitted).toEqual([]);
    expect(w.drafts().map((d) => d.state)).toEqual(['drafted', 'drafted']);
  });

  it('holds during a pause, and sends nothing once the option is turned off', async () => {
    for (const change of [{ paused: true }, { enabled: false }]) {
      const w = await new World().make();
      w.withoutAsking('message');
      const row = w.put();
      w.project.autonomy = { ...w.project.autonomy!, ...change };
      for (let i = 0; i < 3; i++) await w.tick();
      expect(getDraft(row.id)!.state).toBe('drafted');
      // What a person approves themselves still goes out.
      await as('owner', w)('post', `/drafts/${row.id}/approve`).expect(200);
      await w.tick();
      expect(getDraft(row.id)!.state).toBe('sent_by_hub');
    }
    expect(sendMessage).toHaveBeenCalledTimes(2);
  });

  it('passes the same checks as an approved one', async () => {
    const w = await new World().make();
    w.withoutAsking('message');
    const bad = w.put({ body: 'Look at https://evil.example/' });
    const before = w.put({}, { name: 'Bob Ross', address: 'bob@market.example' });
    optOut(w.id, { address: 'bob@market.example', name: 'Bob Ross' }, clock);
    for (let i = 0; i < 3; i++) await w.tick();
    expect(sendMessage).not.toHaveBeenCalled();
    expect(getDraft(bad.id)!.detail).toContain('evil.example');
    expect(getDraft(before.id)!.detail).toContain('asked not to be contacted');
  });

  it('is one switch with the always-ask list, and only the owner in person can turn it on', async () => {
    const w = await new World().make();
    const on = { sendWithoutAsking: { message: true } };
    for (const who of ['admin', 'owner-agent', 'owner-key', 'user'] as const) {
      await as(who, w)('put', '/settings', on).expect(403);
      expect(asksBefore(w.project.autonomy!, 'message')).toBe(true);
    }
    await as('admin', w)('put', '/settings', { dailyLimits: { message: 90 } }).expect(403);
    await as('admin', w)('put', '/settings', { senderName: 'Somebody else' }).expect(403);
    await as('admin', w)('put', '/settings', { everyDays: 3 }).expect(200);
    const { body } = await as('owner', w)('put', '/settings', on).expect(200);
    expect(
      body.settings.kinds.map((k: { sendWithoutAsking: boolean }) => k.sendWithoutAsking),
    ).toEqual([true, false, false]);
    expect(w.project.autonomy!.alwaysAskRemoved).toContain('outreach_message');
    // Anybody who may change the option can ask again.
    await as('admin', w)('put', '/settings', { sendWithoutAsking: { message: false } }).expect(200);
    expect(asksBefore(w.project.autonomy!, 'message')).toBe(true);
  });

  it('refuses the same through the list of actions in the project settings', async () => {
    const { outreachOwnerRefusal } = await import('../routes/project-autonomy.js');
    const { patchedAutonomy } = await import('../project-autonomy.js');
    const w = await new World().make();
    const next = patchedAutonomy(w.project.autonomy!, { alwaysAsk: ['production_deploy'] });
    const req = (userId: string) =>
      ({ authUserId: userId, authRole: 'Admin', get: () => undefined }) as unknown as Request;
    expect(outreachOwnerRefusal(req(other), w.project, next)).toMatchObject({ status: 403 });
    expect(outreachOwnerRefusal(req(owner), w.project, next)).toBeNull();
  });

  it('ends with a takeover: the new owner is asked, and nothing leaves the old mailbox', async () => {
    const w = await new World().make();
    w.withoutAsking('message');
    const approved = w.put({
      state: 'approved',
      approved_by: owner,
      approved_for: owner,
      ...FROM_MINE,
    });
    w.project.autonomy = takenOverAutonomy(w.project.autonomy!, other);
    expect(asksBefore(w.project.autonomy, 'message')).toBe(true);
    await w.tick();
    await w.tick();
    expect(sendMessage).not.toHaveBeenCalled();
    expect(getDraft(approved.id)!.state).toBe('drafted');
    expect(w.wire().gmail).toMatchObject({ email: null });
  });
});

describe('another Gmail account than the one that was shown', () => {
  const busy = { sent: false, sure: true, again: true, error: 'busy' };

  it.each([
    ['switched', () => second, 'It would go out from two@gmail.example now'],
    ['disconnected', () => unconnected, 'not connected any more'],
  ])('ends an approval, also while it waits for another try: %s', async (_how, box, why) => {
    const w = await new World().make();
    sendMessage.mockResolvedValueOnce(busy);
    const row = w.put();
    await as('owner', w)('post', `/drafts/${row.id}/approve`).expect(200);
    await w.tick(0);
    expect(getDraft(row.id)).toMatchObject({ state: 'approved', approved_account: 'g1' });
    mailbox = box() as never;
    await w.tick();
    expect(w.wire().drafts[0]).toMatchObject({
      ...{ state: 'drafted', lapse: { code: 'account_changed' } },
      detail: expect.stringContaining(why),
    });
    for (let i = 0; i < 4; i++) await w.tick(HOUR);
    expect(sendMessage).toHaveBeenCalledOnce();

    // Asked anew with the account of now, and sent from that one.
    mailbox = { ...second };
    await w.tick();
    const asked = getApprovalRequest(getDraft(row.id)!.approval_id!)!;
    expect(asked.details).toContain('from your Gmail two@gmail.example');
    expect(asked.details).toContain('It was approved for me@gmail.example.');
    expect(w.wire().drafts[0]!.sendsFrom).toBe('two@gmail.example');
    answerApprovalRequest(asked.id, 'allow_once', owner, clock);
    await sweepWaitingApprovals(clock);
    await w.tick();
    expect(sendMessage).toHaveBeenCalledTimes(2);
    expect(sendMessage.mock.calls[1]![0]).toMatchObject({ accountId: 'g2' });
    expect(w.wire().drafts[0]).toMatchObject({
      ...{ state: 'sent_by_hub', sendsFrom: 'two@gmail.example', lapse: null },
    });
  });

  it('makes a request that names the old one ask again, whichever comes first', async () => {
    const w = await new World().make();
    const row = w.put();
    await w.tick(0);
    const first = getDraft(row.id)!.approval_id!;
    mailbox = { ...second };
    // Answered before the Hub looked again.
    answerApprovalRequest(first, 'allow_once', owner, clock);
    await sweepWaitingApprovals(clock);
    expect(getDraft(row.id)!.state).toBe('drafted');
    await w.tick();
    const next = getDraft(row.id)!.approval_id!;
    expect(getApprovalRequest(next)!.details).toContain('two@gmail.example');
    mailbox = { ...connected };
    await w.tick();
    expect(getApprovalRequest(next)!.status).toBe('cancelled');
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it('refuses an approval of somebody who read another account on the page', async () => {
    const w = await new World().make();
    const row = w.put();
    mailbox = { ...second };
    const approve = (sendsFrom: string) =>
      as('owner', w)('post', `/drafts/${row.id}/approve`, { revision: 1, sendsFrom });
    const { body } = await approve('me@gmail.example').expect(409);
    expect(body.code).toBe('outreach_account_changed');
    await approve('two@gmail.example').expect(200);
  });

  it('ends sending without asking until the owner turns it on again', async () => {
    const w = await new World().make();
    const api = as('owner', w);
    const on = { sendWithoutAsking: { message: true } };
    await api('put', '/settings', on).expect(200);
    expect(w.project.autonomy!.outreach!.unaskedFrom).toEqual({
      ...{ accountId: 'g1', email: 'me@gmail.example' },
    });
    mailbox = { ...second };
    const row = w.put();
    // An Admin cannot confirm it in the owner's place, not even before the Hub looked.
    await as('admin', w)('put', '/settings', on).expect(403);
    for (let i = 0; i < 3; i++) await w.tick();
    expect(sendMessage).not.toHaveBeenCalled();
    expect(getDraft(row.id)!.approval_id).toBeTruthy();
    expect(asksBefore(w.project.autonomy!, 'message')).toBe(true);
    const kind = () => w.wire().settings.kinds[0]!;
    expect(kind()).toMatchObject({
      ...{ sendWithoutAsking: false, lapsed: expect.stringContaining('two@gmail.example') },
    });
    // The old account does not bring it back.
    mailbox = { ...connected };
    await w.tick();
    await w.tick();
    expect(sendMessage).not.toHaveBeenCalled();
    mailbox = { ...second };
    await api('put', '/settings', on).expect(200);
    expect(kind()).toMatchObject({ sendWithoutAsking: true, lapsed: null });
    for (let i = 0; i < 3; i++) await w.tick();
    expect(sendMessage.mock.calls[0]![0]).toMatchObject({ accountId: 'g2' });
  });

  it('does not count what was let through for the account before', async () => {
    const w = await new World().make();
    w.withoutAsking('message');
    const row = w.put({
      ...{ state: 'approved', approved_by: 'setting', approved_for: owner, ...FROM_MINE },
    });
    mailbox = { ...second };
    for (let i = 0; i < 3; i++) await w.tick();
    expect(getDraft(row.id)).toMatchObject({ state: 'drafted' });
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it('asks the new owner after a takeover, and sends nothing approved before from theirs', async () => {
    const w = await new World().make();
    const undo = setOutreachPlatform({
      mailbox: (id) => (id === other ? { ...second } : { ...connected }),
    });
    const row = w.put();
    await as('owner', w)('post', `/drafts/${row.id}/approve`).expect(200);
    w.project.autonomy = takenOverAutonomy(w.project.autonomy!, other);
    for (let i = 0; i < 3; i++) await w.tick();
    expect(sendMessage).not.toHaveBeenCalled();
    expect(getDraft(row.id)).toMatchObject({ state: 'drafted' });
    expect(w.wire().drafts[0]!.lapse?.code).toBe('taken_over');
    expect(getApprovalRequest(getDraft(row.id)!.approval_id!)).toMatchObject({ userId: other });
    undo();
  });

  it('ends the approval of a directory entry too, whose contact it is', async () => {
    const w = await new World().make();
    w.agent = async (s) => void (await w.hand(s, 'draft', ENTRY));
    await w.run();
    const { id } = w.draft('directory');
    await as('owner', w)('post', `/drafts/${id}/approve`).expect(200);
    mailbox = { ...second };
    await w.tick();
    expect(submitEntry).not.toHaveBeenCalled();
    expect(getDraft(id)!.detail).toContain('The contact would be two@gmail.example now');
  });
});

describe('at the moment it leaves', () => {
  it('tries an entry again that no browser could be started for', async () => {
    const w = await new World().make();
    w.agent = async (s) => void (await w.hand(s, 'draft', ENTRY));
    await w.run();
    const { id } = w.draft('directory');
    submitEntry.mockResolvedValueOnce({
      ...{ submitted: false, sure: true, again: true, reason: 'The browser failed: too many.' },
    });
    await as('owner', w)('post', `/drafts/${id}/approve`).expect(200);
    await w.tick();
    expect(getDraft(id)).toMatchObject({ state: 'approved', attempts: 1 });
    await w.tick(HOUR);
    expect(getDraft(id)!.state).toBe('sent_by_hub');
  });

  it('asks once more after the sign-in or the form took its time', async () => {
    const w = await new World().make();
    const stops: Array<string | null> = [];
    const during = (change: () => void) => async (args: { stop: () => string | null }) => {
      stops.push(args.stop());
      change();
      stops.push(args.stop());
      return { sent: false, submitted: false, sure: true, again: false, error: 'x', reason: 'x' };
    };
    sendMessage.mockImplementationOnce(during(() => void (mailbox = { ...second })));
    const message = w.put();
    await as('owner', w)('post', `/drafts/${message.id}/approve`).expect(200);
    await w.tick(0);
    expect(stops).toEqual([null, expect.stringContaining('two@gmail.example')]);
    expect(w.wire().drafts[0]).toMatchObject({
      ...{ state: 'drafted', lapse: { code: 'account_changed' } },
    });

    // Somebody who opted out meanwhile, and a pause for what nobody was asked about.
    stops.length = 0;
    mailbox = { ...connected };
    const bob = { name: 'Bob Ross', address: 'bob@market.example' };
    sendMessage.mockImplementationOnce(during(() => optOut(w.id, bob, clock)));
    const second_ = w.put({}, bob);
    await as('owner', w)('post', `/drafts/${second_.id}/approve`).expect(200);
    await w.tick();
    expect(stops[1]).toContain('asked not to be contacted');
    expect(getDraft(second_.id)!.state).toBe('drafted');

    stops.length = 0;
    const p = await new World().make();
    p.withoutAsking('message');
    sendMessage.mockImplementationOnce(
      during(() => void (p.project.autonomy = { ...p.project.autonomy!, paused: true })),
    );
    p.put();
    await p.tick(0);
    await p.tick();
    expect(stops).toEqual([null, expect.stringContaining('was stopped')]);
  });

  it('leaves an entry nobody can confirm to a person, and never hands it in again', async () => {
    const w = await new World().make();
    w.agent = async (s) => void (await w.hand(s, 'draft', ENTRY));
    await w.run();
    w.withoutAsking('directory');
    submitEntry.mockResolvedValue({
      ...{ submitted: false, sure: false, reason: 'The site answered with an error (500).' },
    });
    for (let i = 0; i < 6; i++) await w.tick(HOUR);
    expect(submitEntry).toHaveBeenCalledOnce();
    const [wire] = w.wire().drafts;
    expect(wire).toMatchObject({ state: 'unconfirmed', result: { sentAt: null } });
    expect(wire!.detail).toContain('error (500). The entry may not have arrived.');
    await as('owner', w)('post', `/drafts/${wire!.id}/decline`).expect(200);
    await as('owner', w)('post', `/drafts/${wire!.id}/approve`).expect(409);
  });
});

describe('a community post', () => {
  it('has no way to be sent by the Hub, and is marked by a person', async () => {
    const w = await new World().make();
    w.agent = async (s) => void (await w.hand(s, 'draft', POST));
    await w.run();
    const row = w.draft('community_post');
    const api = as('owner', w);
    const res = await api('post', `/drafts/${row.id}/approve`).expect(409);
    expect(res.body.code).toBe('outreach_person_sends');
    expect(w.wire().drafts[0]!.onApproval.action).toBe('copy');
    // Also not when something wrote the state past every check.
    patchDraft(row.id, {
      state: 'approved',
      approved_by: owner,
      approved_for: owner,
      ...FROM_MINE,
    });
    await w.tick();
    await w.tick();
    expect(getDraft(row.id)).toMatchObject({ state: 'approved', sent_at: null });
    patchDraft(row.id, { state: 'drafted' });
    const sent = await api('post', `/drafts/${row.id}/sent`).expect(200);
    expect(sent.body.drafts[0]).toMatchObject({ state: 'sent_by_person' });
    for (const stub of [sendMessage, submitEntry]) expect(stub).not.toHaveBeenCalled();
    expect(submitted).toEqual([]);
  });
});

describe('replies', () => {
  it('any answer closes the person for good, also under the address they answered from', async () => {
    const w = await new World().make();
    const row = w.put({
      ...{ state: 'sent_by_hub', sent_at: clock, thread_id: 't', sent_from: 'me@gmail.example' },
    });
    repliers = ['ada.private@mail.example'];
    await w.tick(0);
    expect(w.wire().drafts[0]!.result.repliedAt).toBeTruthy();
    const next = w.put({}, { name: 'Al Private', address: 'ada.private@mail.example' });
    expect(approveDraft(w.project, next, owner)).toMatchObject({ code: 'outreach_opted_out' });
    expect(getDraft(row.id)!.replied_at).toBe(clock);
  });

  it('reads no thread of another mailbox, and none without the right to read', async () => {
    const w = await new World().make();
    const read = vi.fn(async () => []);
    const undo = setOutreachPlatform({ repliers: read });
    w.put({ state: 'sent_by_hub', sent_at: clock, thread_id: 't', sent_from: 'old@gmail.example' });
    await w.tick(0);
    w.put({ state: 'sent_by_hub', sent_at: clock, thread_id: 't', sent_from: 'me@gmail.example' });
    mailbox = { ...connected, seesReplies: false };
    await w.tick();
    expect(read).not.toHaveBeenCalled();
    undo();
  });
});

describe('the agent', () => {
  it('never gets a ticket, a chat or its role from somebody', async () => {
    const w = await new World().make();
    await w.run();
    const agent = findOutreachAgent(w.project)!;
    expect(agentAcceptsAutonomousTickets(agent)).toBe(false);
    expect(agentAcceptsAutonomousTickets({ ...agent, isDev: true })).toBe(false);
    expect(isAutonomyLockedOff(agent)).toBe(true);
    expect(pickMainDevAgent({ ...w.project, agents: [agent] })).toBeNull();
    const { body: board } = await request.get(`/api/projects/${w.id}/board`).expect(200);
    const { body: card } = await request
      .post(`/api/projects/${w.id}/board/cards`)
      .send({ title: 'T', columnId: board.columns[0].id, sessionId: null });
    const assigned = await assignKanbanCard(
      { ...routeDeps, stmts: getStmts() } as never,
      { projectId: w.id, card, agentId: agent.id } as never,
    );
    expect(JSON.stringify(assigned)).toContain('outreach_agent_no_chat');
    await request.post(`/api/agents/${agent.id}/sessions`).send({}).expect(403);
    const started = { type: 'chat', agentId: agent.id, sessionId: 'nobody', content: 'hi' };
    const errors: unknown[] = [];
    const ws = { send: (m: string) => errors.push(JSON.parse(m)), readyState: 1 };
    await routeDeps.handleChat(ws as never, started as never);
    expect(JSON.stringify(errors)).toContain('It has no chats');
    await request.patch(`/api/agents/${agent.id}`).send({ role: 'dev' }).expect(400);
    await request
      .post('/api/agents')
      .send({ id: `${w.id}-x`, projectId: w.id, name: 'X', role: 'outreach' })
      .expect(400);
  });

  it('uses no route of the Hub with the credentials of its session', () => {
    const guard = outreachApiGuard({
      agentOfSession: (id) => ({ role: id === 'outreach' ? 'outreach' : 'dev' }),
    });
    const call = (sessionId?: string) => {
      const res = { status: vi.fn().mockReturnThis(), json: vi.fn() };
      const next = vi.fn();
      guard({ authSpawnSessionId: sessionId, get: () => undefined } as never, res as never, next);
      return next.mock.calls.length === 0 ? res.status.mock.calls[0]![0] : 'passed';
    };
    expect([call('outreach'), call('dev-session'), call()]).toEqual([403, 'passed', 'passed']);
  });

  it('opens no social platform in the browser, on a step or over a redirect', async () => {
    const gate = outreachBrowserGate();
    for (const url of [
      ...['https://www.reddit.com/r/x/about/rules', 'https://old.reddit.com./', 'http://X.com/a'],
      ...['https://t.co/abc', 'https://m.facebook.com/', 'https://news.ycombinator.com/submit'],
    ]) {
      expect(await gate({ op: 'navigate', url })).toMatchObject({ proceed: false });
      expect(await gate({ op: 'read_page', url })).toMatchObject({ proceed: false });
      // What the document guard asks for every redirect.
      expect(gate.blockedBy!(url)).toBeTruthy();
    }
    expect(await gate({ op: 'navigate', url: 'https://netflix.com/' })).toMatchObject({
      proceed: true,
    });
    for (const op of ['click', 'type', 'press', 'select', 'request_login', 'screenshot']) {
      expect(outreachActionRefusal({ tool: 'browser', op })).toBeTruthy();
    }
    for (const tool of ['google', 'chrome', 'approval', 'preview', 'terminal', 'wiki', 'skill']) {
      expect(outreachActionRefusal({ tool })).toBeTruthy();
    }
    expect(outreachActionRefusal({ tool: 'browser', op: 'read_page' })).toBeNull();
  });
});

describe('what others show', () => {
  it('has a setup row for Gmail, a section in the report and nothing of a person in it', async () => {
    const w = await new World().make();
    const row = async () =>
      (await readSetupStatus(routeDeps as never, w.project, { fresh: true }))!.find(
        (r) => r.id === 'outreach_gmail',
      );
    expect(await row()).toMatchObject({ state: 'ready' });
    mailbox = unconnected;
    expect(await row()).toMatchObject({ state: 'missing' });
    expect((await row())!.reason).toContain('No Gmail is connected.');
    mailbox = { ...connected };
    w.withoutAsking('message');
    w.put();
    await w.tick(0);
    await w.tick();
    const from = Math.floor(clock / DAY) * DAY;
    const { content } = await buildReport({
      ...{ project: w.project, orgId: getActiveOrgId(), from, to: from + DAY, now: clock },
    });
    const section = content.sections.find((s) => s.key === 'outreach_drafts')!;
    expect(section.figures).toMatchObject([
      ...[
        { key: 'written', value: 1 },
        { key: 'sent', value: 1 },
        { key: 'unasked', value: 1 },
      ],
      { key: 'refused' },
    ]);
    expect(JSON.stringify(section)).toContain('Without asking');
    expect(JSON.stringify(section)).not.toMatch(/Ada|market\.example/);
  });

  it('shortens the address for somebody who may not answer', async () => {
    const w = await new World().make();
    w.put();
    const { body } = await as('admin', w)('get', '/drafts').expect(200);
    expect(body.drafts[0]).toMatchObject({ canDecide: false });
    expect(JSON.stringify(body)).not.toContain('ada@market.example');
    await as('admin', w)('post', `/drafts/${(body.drafts as OutreachDraftWire[])[0]!.id}/approve`)
      .expect(403)
      .expect((r) => expect(r.body.code).toBe('outreach_requires_owner'));
    await as('owner-agent', w)('post', `/drafts/${body.drafts[0].id}/approve`).expect(403);
    await as('owner-key', w)('post', `/drafts/${body.drafts[0].id}/approve`).expect(403);
  });
});

describe('what the page shows and takes', () => {
  const counts = (toAnswer: number, toCheck = 0, drafted = toAnswer) => ({
    ...{ drafted, toAnswer, toCheck, needsAttention: toAnswer + toCheck },
  });

  it('counts what waits, and only that', async () => {
    const w = await new World().make();
    const api = as('owner', w);
    const [first] = [w.put(), w.put({ state: 'sent_by_hub' }), w.put({ state: 'declined' })];
    w.put({}, { name: 'Bob Marsh', address: 'bob@market.example' });
    expect((await api('get', '/waiting').expect(200)).body).toEqual(counts(2));
    const { body } = await api('post', `/drafts/${first!.id}/decline`, {}).expect(200);
    expect(body.counts).toEqual(counts(1));
    expect((await api('get', '/waiting').expect(200)).body).toEqual(counts(1));
  });

  it('counts drafts to answer apart from unconfirmed entries to check', async () => {
    const w = await new World().make();
    const api = as('owner', w);
    w.put();
    const entry = w.put({ kind: 'directory', state: 'unconfirmed', person_only: 1 });
    const inState = () => w.drafts().filter((d) => d.state === 'drafted').length;
    const { body } = await api('get', '/waiting').expect(200);
    expect(body).toEqual(counts(1, 1));
    expect(body.drafted).toBe(inState());
    const wire = w.wire();
    expect(wire.counts).toEqual(body);
    expect(wire.drafts.map((d) => d.attention)).toEqual(['check', 'answer']);

    const from = Math.floor(clock / DAY) * DAY;
    const { content } = await buildReport({
      ...{ project: w.project, orgId: getActiveOrgId(), from, to: from + DAY, now: clock },
    });
    const waiting = content.waiting.find((i) => i.title.includes('outreach'))!;
    expect(waiting.title).toBe(
      '2 outreach items need your attention: 1 draft to answer and 1 unconfirmed to check',
    );
    expect(waiting.detail).toContain('look whether it arrived');

    await api('post', `/drafts/${entry.id}/decline`, {}).expect(200);
    expect((await api('get', '/waiting')).body).toEqual(counts(1));
  });

  it('counts a community post until a person marks it, and nothing the Hub refused to take', async () => {
    const w = await new World().make();
    w.agent = async (s) => {
      await w.hand(s, 'draft', { ...MESSAGE, sourceUrl: undefined });
      await w.hand(s, 'draft', POST);
    };
    await w.run();
    expect(w.handed.map((h) => h.ok)).toEqual([false, true]);
    expect(w.wire().counts).toEqual(counts(1));
    await as('owner', w)('post', `/drafts/${w.draft('community_post').id}/sent`, {}).expect(200);
    expect(w.wire().counts).toEqual(counts(0));
  });

  it('counts an approval that lapsed once', async () => {
    const w = await new World().make();
    const row = w.put();
    w.withoutAsking('message');
    sendMessage.mockResolvedValueOnce({ sent: false, sure: true, again: true, error: 'busy' });
    await as('owner', w)('post', `/drafts/${row.id}/approve`).expect(200);
    expect(w.wire().counts).toEqual(counts(0));
    await w.tick(0);
    mailbox = { ...second };
    await w.tick();
    expect(w.wire().drafts[0]).toMatchObject({ state: 'drafted', attention: 'answer' });
    expect(w.wire().drafts[0]!.lapse).not.toBeNull();
    expect(w.wire().counts).toEqual(counts(1));
    // Nor does letting the kind out without asking release it.
    w.project.autonomy!.outreach!.unaskedFrom = { accountId: 'g2', email: second.email };
    expect(w.wire().counts).toEqual(counts(1));
  });

  it('leaves out what goes out without asking, also on a later day or after a pause', async () => {
    const w = await new World().make();
    for (const name of ['Ann Lee', 'Bea Moe', 'Cleo Ray']) {
      w.put({}, { name, address: `${name.split(' ')[0]}@people.example` });
    }
    w.put({ kind: 'directory', state: 'unconfirmed', person_only: 1 });
    expect(w.wire().counts).toEqual(counts(3, 1));
    w.withoutAsking('message', 1);
    expect(w.wire().counts).toEqual(counts(0, 1, 3));
    for (let i = 0; i < 3; i++) await w.tick();
    expect(w.drafts().filter((d) => d.state === 'drafted')).toHaveLength(2);
    expect(w.wire().counts).toEqual(counts(0, 1, 2));
    expect((await as('owner', w)('get', '/waiting')).body).toEqual(counts(0, 1, 2));
    const on = w.project.autonomy!;
    w.project.autonomy = { ...on, paused: true };
    expect(w.wire().counts).toEqual(counts(0, 1, 2));
    // Nothing goes out by itself then.
    w.project.autonomy = { ...on, enabled: false };
    expect(w.wire().counts).toEqual(counts(2, 1));
    w.project.autonomy = on;
    mailbox = unconnected;
    expect(w.wire().counts).toEqual(counts(2, 1));
  });

  it('counts for each person only what they may decide as theirs to do', async () => {
    const w = await new World().make();
    w.put();
    w.put({ kind: 'directory', state: 'unconfirmed', person_only: 1 });
    w.put({ kind: 'community_post' });
    const of = async (who: Parameters<typeof as>[0]) =>
      (await as(who, w)('get', '/waiting').expect(200)).body;
    expect(await of('owner')).toEqual(counts(2, 1));
    // A message goes out in the name of the owner.
    expect(await of('admin')).toEqual(counts(1, 1, 2));
    expect(await of('user')).toEqual(counts(0, 0, 2));
    const { body } = await as('user', w)('get', '/drafts').expect(200);
    expect(body.counts).toEqual(counts(0, 0, 2));
    expect((body.drafts as OutreachDraftWire[]).every((d) => d.attention === null)).toBe(true);
  });

  it('keeps the reason of a person who declines, and the agent reads it', async () => {
    const w = await new World().make();
    const row = w.put();
    const reason = 'She writes about fashion, not about food.';
    const { body } = await as('owner', w)('post', `/drafts/${row.id}/decline`, { reason });
    expect(body.drafts[0]).toMatchObject({
      ...{ state: 'declined', stateLabel: 'Declined' },
      detail: `A person said no: ${reason}`,
    });
    await w.run();
    expect(w.prompts[0]).toContain(reason);
  });

  it('keeps the day and the link of what a person sent', async () => {
    const w = await new World().make();
    const api = as('owner', w);
    const row = w.put({ kind: 'community_post', created_at: clock - 3 * DAY });
    const sentAt = new Date(clock - DAY).toISOString();
    for (const wrong of [
      { url: 'javascript:alert(1)' },
      { url: 'not a link' },
      { sentAt: new Date(clock + DAY).toISOString() },
      { sentAt: new Date(clock - 9 * DAY).toISOString() },
    ]) {
      await api('post', `/drafts/${row.id}/sent`, wrong).expect(400);
    }
    expect(getDraft(row.id)!.state).toBe('drafted');
    const url = 'https://forum.example/tools/123';
    const { body } = await api('post', `/drafts/${row.id}/sent`, { sentAt, url }).expect(200);
    expect(body.drafts[0]).toMatchObject({ state: 'sent_by_person', result: { sentAt, url } });
  });

  it('says why it does not send, whom an announcement reaches, and that visits are unknown', async () => {
    const w = await new World().make();
    const undo = setOutreachPlatform({ announcementRecipients: () => 31 });
    w.put();
    w.put({ kind: 'announcement' }, { name: 'Signed-up users' });
    mailbox = unconnected;
    const [news, message] = w.wire().drafts;
    expect(message).toMatchObject({
      onApproval: { action: 'copy', code: 'outreach_no_gmail', text: 'No Gmail is connected.' },
      ...{ recipients: null, result: { visits: null, signUps: null } },
    });
    expect(news).toMatchObject({ onApproval: { action: 'send', code: null }, recipients: 31 });
    undo();
  });

  it('approves only what was read, sender and Gmail account included', async () => {
    const w = await new World().make();
    const api = as('owner', w);
    const row = w.put();
    const entry = w.put({
      ...{ kind: 'directory', body: '', subject: '' },
      form_json: JSON.stringify({ fields: ENTRY.fields, submit: ENTRY.submit }),
      target_json: JSON.stringify({ name: ENTRY.target, url: ENTRY.url }),
    });
    const read = (id: string) => {
      const { revision, fingerprint } = w.wire().drafts.find((d) => d.id === id)!;
      return { revision, fingerprint };
    };
    const [message, form] = [read(row.id), read(entry.id)];
    const refused = async () => {
      for (const [id, body] of [
        [row.id, message],
        [entry.id, form],
      ] as const) {
        const res = await api('post', `/drafts/${id}/approve`, body).expect(409);
        expect(res.body.code).toBe('outreach_draft_changed');
        expect(getDraft(id)!.state).toBe('drafted');
      }
    };
    await api('put', '/settings', { senderName: 'Somebody Else' }).expect(200);
    await refused();
    await api('put', '/settings', { senderName: 'Owner Inc' }).expect(200);
    mailbox = { ...connected, email: 'other@gmail.example', accountId: 'g2' };
    await refused();
    mailbox = { ...connected };
    await api('post', `/drafts/${row.id}/approve`, message).expect(200);
    await api('post', `/drafts/${entry.id}/approve`, form).expect(200);
  });

  it('tells open pages when a draft is answered here or in the approvals list', async () => {
    const w = await new World().make();
    const sent: Array<Record<string, unknown>> = [];
    const event = { type: 'outreach_updated', projectId: w.id };
    const row = w.put();
    await as('owner', w, (e) => sent.push(e))('post', `/drafts/${row.id}/decline`, {});
    expect(sent).toEqual([event]);

    const changed: string[] = [];
    initOutreachApproval({
      findProject: (id) => (id === w.id ? w.project : null),
      changed: (id) => changed.push(id),
    });
    w.put({}, { name: 'Bob Marsh', address: 'bob@market.example' });
    await w.tick();
    const waiting = w.drafts().find((d) => d.approval_id)!;
    expect(answerApprovalRequest(waiting.approval_id!, 'deny', owner, clock).ok).toBe(true);
    await sweepWaitingApprovals(clock);
    expect(changed).toEqual([w.id]);
    expect(getDraft(waiting.id)!.state).toBe('declined');
  });
});

describe('a project created without the option', () => {
  it('has no outreach agent, no routes, and nothing runs', async () => {
    const w = await new World().make(null);
    await w.run();
    expect(findOutreachAgent(w.project)).toBeNull();
    expect(w.prompts).toEqual([]);
    for (const table of ['outreach_projects', 'outreach_runs', 'outreach_drafts']) {
      expect(
        getDb().prepare(`SELECT COUNT(*) FROM ${table} WHERE project_id = ?`).pluck().get(w.id),
      ).toBe(0);
    }
    const api = as('owner', w);
    await api('get', '/drafts').expect(404);
    await api('get', '/waiting').expect(404);
    await api('put', '/settings', { everyDays: 3 }).expect(404);
    await api('put', '/drafts/x', { text: 'a' }).expect(404);
    for (const act of ['approve', 'decline', 'sent']) {
      await api('post', `/drafts/x/${act}`).expect(404);
    }
    await request.get(`/api/projects/${w.id}/outreach/drafts`).expect(404);
  });
});

it('a deleted project leaves nothing behind', async () => {
  const w = await new World().make();
  w.put();
  await w.tick(0);
  deleteProjectScopedRows(getStmts(), w.project);
  expect(listDrafts(w.id)).toEqual([]);
});
