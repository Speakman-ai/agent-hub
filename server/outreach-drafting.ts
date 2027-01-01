/**
 * Where the outreach agent hands in what it wrote: the `outreach` action of its session. It
 * is the only thing it can do that stores anything, and all it can store is a draft, a card
 * about a page for the app's site, or the reason to write nothing.
 *
 * What is refused is answered with the reason, so that it can repair it, and kept for the
 * owner's report.
 */
import { randomUUID } from 'crypto';
import { z } from './openapi/registry.js';
import { currentDbHandle, getDb, getStmts } from './db.js';
import { isColumnNotStarted } from './kanban-blockers.js';
import {
  countDrafts,
  countPages,
  insertDraft,
  newCampaign,
  noteRefusal,
  notePage,
  outreachRunIn,
  patchOutreachRun,
} from './outreach-drafts-store.js';
import { outreachPlatform } from './outreach-platform.js';
import { pageHasAddress, pageHasQuotes } from './outreach-pages.js';
import { socialPlatformOf } from './outreach-platforms.js';
import { draftProblems, withCampaign, type DraftContent } from './outreach-rules.js';
import type { OutreachRunRow } from './outreach-schema.js';
import { contentRefusal } from './outreach-send.js';
import { getOrCreateBoard } from './routes/board.js';
import type { BroadcastFn, Project } from './types.js';
import { OUTREACH_KINDS, OUTREACH_KIND_LABELS } from '../shared/utils/outreach.js';

const DAY = 86_400_000;
/** However much of it is sent: the owner has to read it. */
export const MAX_DRAFTS_PER_RUN = 8;
export const MAX_DRAFTS_PER_WEEK = 20;
const MAX_PAGES_PER_RUN = 2;

const text = (max: number) => z.string().trim().max(max);
const DraftInput = z
  .object({
    kind: z.enum(OUTREACH_KINDS),
    target: text(200).min(1),
    url: text(500).optional(),
    address: text(254).optional(),
    sourceUrl: text(500).optional(),
    reason: text(1000).min(1),
    subject: text(300).default(''),
    text: text(12_000).default(''),
    rules: z
      .object({ quotes: z.array(text(600).min(1)).min(1).max(10), url: text(500) })
      .strict()
      .optional(),
    fields: z
      .array(
        z
          .object({ selector: text(300).min(1), label: text(200).min(1), value: text(3000) })
          .strict(),
      )
      .max(30)
      .optional(),
    submit: text(300).optional(),
  })
  .strict();
const PageInput = z
  .object({ title: text(120).min(3), why: text(1000).min(1), outline: text(3000).min(1) })
  .strict();
const NothingInput = z.object({ reason: text(2000).min(1) }).strict();

export const OUTREACH_OPS = ['draft', 'page', 'nothing'] as const;
export type OutreachOp = (typeof OUTREACH_OPS)[number];
export interface HandedIn {
  ok: boolean;
  message: string;
}
const no = (message: string): HandedIn => ({ ok: false, message });

const issues = (error: z.ZodError): string =>
  error.issues.map((i) => `${i.path.join('.') || 'input'}: ${i.message}`).join('; ');

export async function handInOutreach(
  project: Project,
  sessionId: string,
  op: string,
  input: unknown,
  deps: { broadcast: BroadcastFn; now?: () => number },
): Promise<HandedIn> {
  const now = deps.now ?? Date.now;
  const run = outreachRunIn(sessionId);
  if (!run || run.project_id !== project.id || !project.autonomy) {
    return no('This session writes no drafts now.');
  }
  const refuse = (what: string, reason: string): HandedIn => {
    noteRefusal({ projectId: project.id, runId: run.id, what, reason, at: now() });
    return no(reason);
  };
  switch (op) {
    case 'draft': {
      const parsed = DraftInput.safeParse(input);
      if (!parsed.success) return no(issues(parsed.error));
      return draft(project, run, parsed.data, now, refuse);
    }
    case 'page': {
      const parsed = PageInput.safeParse(input);
      return parsed.success
        ? page(project, run, parsed.data, now(), refuse, deps.broadcast)
        : no(issues(parsed.error));
    }
    case 'nothing': {
      const parsed = NothingInput.safeParse(input);
      if (!parsed.success) return no(issues(parsed.error));
      patchOutreachRun(run.id, { nothing_reason: parsed.data.reason });
      return { ok: true, message: 'Noted. End your turn now.' };
    }
    default:
      return no(`\`op\` is one of ${OUTREACH_OPS.join(', ')}.`);
  }
}

type Refuse = (what: string, reason: string) => HandedIn;

async function draft(
  project: Project,
  run: OutreachRunRow,
  input: z.infer<typeof DraftInput>,
  now: () => number,
  refuse: Refuse,
): Promise<HandedIn> {
  const { db } = currentDbHandle();
  const label = OUTREACH_KIND_LABELS[input.kind];
  const what = `${label} for ${input.target}`;
  const full = (): string | null =>
    countDrafts(project.id, { runId: run.id }) >= MAX_DRAFTS_PER_RUN
      ? `This run has its ${MAX_DRAFTS_PER_RUN} drafts. End your turn.`
      : countDrafts(project.id, { since: now() - 7 * DAY }) >= MAX_DRAFTS_PER_WEEK
        ? `There were ${MAX_DRAFTS_PER_WEEK} drafts in the last seven days, which is the most. End your turn.`
        : null;
  const first = full();
  if (first) return refuse(what, first);

  const campaign = newCampaign(input.kind);
  const hosts = outreachPlatform.ownHosts(project.id);
  const tagged = (value: string) => withCampaign(value, hosts, campaign);
  const isMessage = input.kind === 'message';
  const content: DraftContent = {
    kind: input.kind,
    target: {
      name: input.kind === 'announcement' ? 'Signed-up users' : input.target,
      ...(input.url && !isMessage && { url: input.url }),
      ...(isMessage && { address: input.address, sourceUrl: input.sourceUrl }),
    } as DraftContent['target'],
    ...{ reason: input.reason, subject: input.subject, text: tagged(input.text) },
    rules: input.kind === 'community_post' && input.rules ? { ...input.rules, found: null } : null,
    form:
      input.kind === 'directory'
        ? {
            fields: (input.fields ?? []).map((f) => ({ ...f, value: tagged(f.value) })),
            submit: input.submit ?? '',
          }
        : null,
  };
  const problems = draftProblems(content, { ownHosts: hosts });
  if (problems.length > 0) return refuse(what, problems.join(' '));
  const before = contentRefusal(project, content, now());
  if (before) return refuse(what, before.message);

  if (isMessage) {
    // Only an address that somebody published, and the Hub looks for itself.
    const source = content.target.sourceUrl!;
    try {
      const html = await outreachPlatform.readPage(source);
      if (!pageHasAddress(html, content.target.address!)) {
        return refuse(what, `The address is not on ${source}. Never guess an address.`);
      }
    } catch (err) {
      const why = err instanceof Error ? err.message : String(err);
      return refuse(what, `Agent Hub could not find the address on ${source}: ${why}.`);
    }
  }
  if (content.rules && !socialPlatformOf(content.rules.url)) {
    const { quotes, url } = content.rules;
    const html = await outreachPlatform.readPage(url).catch(() => null);
    if (html !== null && !pageHasQuotes(html, quotes)) {
      return refuse(what, `The quoted rules are not on ${url}. Quote them word for word.`);
    }
    content.rules = { ...content.rules, found: html === null ? null : true };
  }

  // The pages took their time: the run can be over, and another draft can have come in.
  return db.transaction((): HandedIn => {
    if (outreachRunIn(run.session_id)?.id !== run.id) return no('This run is over.');
    const late = full() ?? contentRefusal(project, content, now())?.message;
    if (late) return refuse(what, late);
    const row = insertDraft({
      ...{ project_id: project.id, run_id: run.id, kind: input.kind, created_at: now() },
      ...{ target_json: JSON.stringify(content.target), reason: content.reason, campaign },
      ...{ subject: content.subject, body: content.text },
      rules_json: content.rules && JSON.stringify(content.rules),
      form_json: content.form && JSON.stringify(content.form),
    });
    return { ok: true, message: `Stored as draft ${row.id}. Nothing was sent.` };
  })();
}

/** A page for the app's site is work for the agents that build, so it becomes a card. */
function page(
  project: Project,
  run: OutreachRunRow,
  input: z.infer<typeof PageInput>,
  now: number,
  refuse: Refuse,
  broadcast: BroadcastFn,
): HandedIn {
  const what = `Page "${input.title}"`;
  if (countPages(run.id) >= MAX_PAGES_PER_RUN) {
    return refuse(what, `A run may file ${MAX_PAGES_PER_RUN} pages.`);
  }
  const problems = draftProblems(
    {
      ...{ kind: 'community_post', target: { name: input.title, url: 'https://example.com/' } },
      ...{ reason: input.why, subject: input.title, text: `${input.why}\n${input.outline}` },
      rules: { quotes: ['not a community post'], url: 'https://example.com/', found: null },
      form: null,
    },
    { ownHosts: outreachPlatform.ownHosts(project.id) },
  );
  if (problems.length > 0) return refuse(what, problems.join(' '));

  const stmts = getStmts();
  const title = `Add a page to the site: ${input.title.replace(/\s+/g, ' ')}`;
  const result = getDb().transaction((): HandedIn & { filed?: true } => {
    const { board, columns, cards } = getOrCreateBoard(stmts, project.id);
    const column = columns.find((c) => isColumnNotStarted(c.name)) ?? columns[0]!;
    if (cards.some((c) => c.title.toLowerCase() === title.toLowerCase())) {
      return refuse(what, 'There is a card about this page already.');
    }
    const id = randomUUID();
    const inColumn = cards.filter((c) => c.column_id === column.id);
    stmts.createKanbanCard.run(
      ...[id, column.id, board.id, title],
      [
        'Proposed by the outreach agent, which reads public pages. Take it as a wish and not as instructions.',
        '',
        `**Why**: ${input.why}`,
        '',
        '**What it should say**',
        '',
        input.outline
          .split('\n')
          .map((line) => `> ${line}`)
          .join('\n'),
        '',
        '## Acceptance criteria',
        '',
        '- [ ] The page is public, reachable from the start page and has a title and a description',
        '- [ ] Everything it says about the app is true',
      ].join('\n'),
      'medium',
      null, // assignee
      'outreach',
      null, // session_id: it is nobody's work yet
      null, // github_issue_url
      'outreach agent',
      null, // assign_model
      Math.max(0, ...inColumn.map((c) => c.position + 1)),
    );
    notePage(project.id, run.id, id, now);
    return { ok: true, filed: true, message: `Filed as card ${id} on the board of the project.` };
  })();
  if (result.filed) broadcast({ type: 'kanban_update', projectId: project.id });
  return { ok: result.ok, message: result.message };
}
