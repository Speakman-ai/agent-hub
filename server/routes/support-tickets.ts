import { v4 as uuidv4 } from 'uuid';
import express, { Router, Request, Response } from 'express';
import rateLimit, { type RateLimitInfo } from 'express-rate-limit';
import type { RouteDeps, KanbanCardRow, KanbanColumnRow, SessionRow } from '../types.js';
import {
  getSupportTicket,
  listSupportTickets,
  updateSupportTicketStatus,
  updateSupportTicketType,
  updateSupportTicketSeverity,
  setSupportTicketWontDoReason,
  recordSupportTicketInvestigation,
  cardsEverLinkedToTicket,
  deleteSupportTicket,
  unlinkSupportTicketFromCard,
  unlinkSupportTicketFromDeletedCards,
  markSupportTicketRead,
  markSupportTicketUnread,
  markAllSupportTicketsRead,
  countUnreadSupportTickets,
  setSupportTicketApproval,
  setSupportTicketVotingPaused,
  SUPPORT_TICKET_STATUSES,
  SUPPORT_TICKET_OPEN_STATUSES,
  SUPPORT_TICKET_TYPES,
  SUPPORT_TICKET_SEVERITIES,
  SUPPORT_TICKET_APPROVAL_STATUSES,
} from '../support-tickets-store.js';
import { isColumnDone } from '../kanban-blockers.js';
import { requireRole } from '../roles.js';
import type {
  SupportTicketStatus,
  SupportTicketType,
  SupportTicketSeverity,
  SupportTicketApprovalStatus,
  SupportTicketRow,
} from '../types.js';
import { intakeSupportTicket, setGuardedReplayRef } from '../support-ticket-intake.js';
import { setSupportTicketScreenshotRef } from '../support-tickets-store.js';
import {
  persistSupportTicketScreenshot,
  deleteSupportTicketScreenshot,
} from '../support-ticket-screenshot.js';
import {
  buildCardFieldsFromTicket,
  convertedAgainComment,
  linkTicketReplayToCard,
  linkTicketToCard,
  markTicketConverted,
  ticketMovedComment,
} from '../support-ticket-convert.js';
import { cardOfTicket, earlierCardOfTicket, reportTicketClosed } from '../support-ticket-signal.js';
import {
  AttachmentValidationError,
  MAX_ATTACHMENT_BYTES,
  addSupportTicketAttachment,
  attachmentMarkdownLines,
  deleteSupportTicketAttachmentFiles,
  getSupportTicketAttachment,
  listSupportTicketAttachments,
  removeSupportTicketAttachment,
} from '../support-ticket-attachments.js';
import { moveTicketReplayToCard } from '../replays/replay-list-store.js';
import { getOrCreateBoard, serializeCardForRequest } from './board.js';
import {
  broadcastSessionAcceptanceCases,
  cardAcceptanceCaseState,
} from '../card-acceptance-cases.js';
import { getDb } from '../db.js';
import {
  AddSupportTicketCommentRequestSchema,
  CastVoteRequestSchema,
  ConvertSupportTicketRequestSchema,
  LinkSupportTicketToCardRequestSchema,
  SupportTicketAttachmentHeadersSchema,
  SupportTicketLinkTargetsQuerySchema,
  VotingListQuerySchema,
} from './support-tickets.openapi.js';
import { NoEnginesAvailableError } from '../engine-resolver.js';
import type { AuthenticatedRequest } from '../auth.js';
import { resolveOwnerUserId, userCanReadSession } from '../session-ownership.js';
import { searchSupportTicketLinkTargets } from '../support-ticket-link-targets.js';
import {
  resolveInvestigationEngine,
  triggerSupportTicketInvestigation,
} from '../support-ticket-investigation.js';
import { pickMainDevAgent } from '../routing.js';
import { resolveUploadsDir } from '../uploads-dir.js';
import { createUploadStore } from '../upload-store.js';

import {
  commentSourceForRequest,
  defaultReporterEmail,
  isExternalSupportCaller,
  serializeSupportTicket,
  serializeSupportTicketComment,
  serializeSupportTicketForBroadcast,
  serializeSupportTicketForRequest,
  serializeSupportTicketsForRequest,
  serializeVotingListForRequest,
  type SupportTicketResponse,
} from '../support-ticket-serialization.js';
import {
  addSupportTicketComment,
  getSupportTicketComment,
  hideSupportTicketComment,
  listSupportTicketComments,
  listSupportTicketsForVoting,
  applySupportTicketVote,
} from '../support-ticket-voting-store.js';

export { serializeSupportTicket };

function serializeForRequest(
  req: Request,
  ticket: SupportTicketRow,
  opts: { includeReleaseNotifications?: boolean } = {},
): SupportTicketResponse {
  return serializeSupportTicketForRequest(req, ticket, opts);
}

function serializeForBroadcast(ticket: SupportTicketRow): SupportTicketResponse {
  return serializeSupportTicketForBroadcast(ticket);
}

/**
 * Whether an uploaded file ref (the reporter screenshot or an attachment) is
 * still embedded in a card this ticket was converted or linked to. Convert
 * bakes the refs into the card description and link-card into a card comment,
 * so a file referenced there must NOT be deleted when the ticket's own copy is
 * replaced, removed, or the ticket deleted. Every file has a unique uuid name and
 * is only ever referenced by its own ticket + its cards: the current one and
 * every earlier one. Read those before deleting the ticket.
 */
function uploadReferencedByTicketCards(
  stmts: RouteDeps['stmts'],
  cards: KanbanCardRow[],
  ref: string,
): boolean {
  return cards.some((card) => {
    if (typeof card.description === 'string' && card.description.includes(ref)) return true;
    const comments = stmts.getKanbanCardComments.all(card.id) as Array<{ content?: unknown }>;
    return comments.some((c) => typeof c.content === 'string' && c.content.includes(ref));
  });
}

/**
 * Per-ticket mutex so write + aggregate + broadcast cannot interleave.
 * Without this, request A can snapshot an older aggregate, request B can
 * write and emit a newer one, then A can emit the stale snapshot and Hub /
 * external clients regress.
 *
 * A rejecting task does not poison the chain. Different tickets still run
 * concurrently. Test hooks let a regression test park one request after the
 * snapshot and prove a second overlapping vote waits.
 */
const voteTails = new Map<string, Promise<unknown>>();
const voteWaiters = new Map<string, number>();
let voteAfterApply: ((ticketId: string) => Promise<void>) | null = null;

export function _setVoteAfterApply(fn: ((ticketId: string) => Promise<void>) | null): void {
  voteAfterApply = fn;
}

export function _voteLockWaiterCount(ticketId: string): number {
  return voteWaiters.get(ticketId) ?? 0;
}

async function withTicketVoteLock<T>(ticketId: string, task: () => Promise<T>): Promise<T> {
  voteWaiters.set(ticketId, (voteWaiters.get(ticketId) ?? 0) + 1);
  const prev = voteTails.get(ticketId) ?? Promise.resolve();
  const run = prev.then(task, task);
  const tail = run.then(
    () => {},
    () => {},
  );
  voteTails.set(ticketId, tail);
  try {
    return await run;
  } finally {
    const left = (voteWaiters.get(ticketId) ?? 1) - 1;
    if (left <= 0) voteWaiters.delete(ticketId);
    else voteWaiters.set(ticketId, left);
    if (voteTails.get(ticketId) === tail) voteTails.delete(ticketId);
  }
}

/**
 * Per-IP rate limits for the public vote / comment write endpoints. External
 * clients (and any future keyless surface) can drive these with an API key, so
 * they need a per-IP flood guard.
 *
 * This uses `express-rate-limit` (as the auth routes do) rather than a
 * hand-rolled `Map` bucket, on purpose. A hand-rolled map has two defects that
 * bit the earlier iterations of this code: (1) it never evicts stale entries,
 * so every previously-unseen public IP leaks a permanent entry — unbounded
 * growth over the process lifetime; and (2) it invites re-implementing client
 * IP resolution, which is easy to get wrong (trusting `X-Forwarded-For`
 * unconditionally lets a client rotate the header to mint a fresh bucket every
 * request). The library solves both at the root: its `MemoryStore` expires
 * entries every `windowMs` (bounded memory), and the default key generator uses
 * `req.ip`, which Express resolves only within the app's configured
 * `trust proxy` boundary (`server/index.ts`). No sibling call site in this file
 * should hand-roll a limiter.
 */
function rateLimitMax(envKey: string, fallback: number): number {
  const raw = process.env[envKey];
  if (raw === undefined) return fallback;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

const RATE_WINDOW_MS = 60 * 1000;
// Read per request so an env override (and tests) take effect without a restart.
const voteRateMax = (): number => rateLimitMax('AGENT_HUB_VOTE_RATE_MAX', 60);
const commentRateMax = (): number => rateLimitMax('AGENT_HUB_COMMENT_RATE_MAX', 10);

/**
 * Build a per-IP write limiter. `resource` shapes the structured 429 body;
 * `limit` is resolved per request so env overrides apply live. Each call gets
 * its own `MemoryStore`, so route instances (and per-test apps) stay isolated.
 */
function buildWriteRateLimiter(resource: string, limit: () => number) {
  return rateLimit({
    windowMs: RATE_WINDOW_MS,
    limit,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    // Default keyGenerator omitted on purpose — it uses ipKeyGenerator(req.ip),
    // which honors `trust proxy` and applies IPv6 subnet masking (see auth.ts).
    handler: (req, res) => {
      const info = (req as Request & { rateLimit?: RateLimitInfo }).rateLimit;
      const resetMs = info?.resetTime?.getTime() ?? Date.now() + RATE_WINDOW_MS;
      const retryAfterSeconds = Math.max(1, Math.ceil((resetMs - Date.now()) / 1000));
      res.setHeader('Retry-After', String(retryAfterSeconds));
      res.status(429).json({
        error: `Too many ${resource} requests from this IP. Retry in ${retryAfterSeconds}s.`,
        retryAfterSeconds,
      });
    },
  });
}

/**
 * Support ticket queue routes. Tickets are persisted in their own
 * project-scoped queue (see `support_tickets`), separate from the kanban
 * board. The list endpoint returns rows ordered by severity (most severe
 * first) so the most urgent requests sit at the top.
 */
export default function createSupportTicketRoutes(deps: RouteDeps): Router {
  const { broadcast, findProject, stmts } = deps;
  const uploadsDir = resolveUploadsDir(deps.config, deps.serverDir);
  const uploadStore = createUploadStore(deps.config, uploadsDir);
  const router = Router();

  // Per-IP flood guards for the public write endpoints (mounted as route
  // middleware below). One store each, created with the router.
  const voteRateLimiter = buildWriteRateLimiter('vote', voteRateMax);
  const commentRateLimiter = buildWriteRateLimiter('comment', commentRateMax);

  /**
   * Broadcast a support-ticket mutation, always stamping the project's current
   * unread count so subscribers (Support sidebar badge) stay accurate without a
   * refetch. `extra` carries the event-specific payload (`ticket` for
   * create/update, `ticketId` for delete).
   */
  const broadcastTicket = (
    type: string,
    projectId: string,
    extra: Record<string, unknown>,
  ): void => {
    const safeExtra = { ...extra };
    if (safeExtra.ticket) {
      safeExtra.ticket = serializeForBroadcast(safeExtra.ticket as SupportTicketRow);
    }
    broadcast({ type, projectId, unreadCount: countUnreadSupportTickets(projectId), ...safeExtra });
  };

  router.get('/api/projects/:projectId/support-tickets', (req: Request, res: Response) => {
    const project = findProject(req.params.projectId as string);
    if (!project) return res.status(404).json({ error: 'Project not found' });

    // `status` accepts a comma-separated list (e.g. `converted,closed`) so a UI
    // filter group can map to several lifecycle states in one request. When the
    // param is absent we default to the OPEN states only — terminal tickets
    // (converted / closed / duplicate / wont_do) are hidden until explicitly
    // requested, so resolved work doesn't clutter the live queue.
    //
    // A repeated query key (`?status=new&status=closed`) makes Express parse the
    // value as an array; only a single string is valid here, so reject any other
    // shape with the same 400 rather than letting `.split` throw a 500.
    const rawStatus = req.query.status;
    let statuses: SupportTicketStatus[];
    if (rawStatus === undefined) {
      statuses = [...SUPPORT_TICKET_OPEN_STATUSES];
    } else if (typeof rawStatus !== 'string') {
      return res
        .status(400)
        .json({ error: `status must be one of: ${SUPPORT_TICKET_STATUSES.join(', ')}` });
    } else {
      const tokens = rawStatus
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      const bad = tokens.filter((s) => !(SUPPORT_TICKET_STATUSES as readonly string[]).includes(s));
      if (bad.length) {
        return res
          .status(400)
          .json({ error: `status must be one of: ${SUPPORT_TICKET_STATUSES.join(', ')}` });
      }
      statuses = tokens.length
        ? (tokens as SupportTicketStatus[])
        : [...SUPPORT_TICKET_OPEN_STATUSES];
    }

    // `type` is likewise single-valued — an array (repeated key) or other
    // non-string shape is a 400, not a silent miss.
    const rawType = req.query.type;
    let type: SupportTicketType | undefined;
    if (rawType !== undefined) {
      if (
        typeof rawType !== 'string' ||
        !(SUPPORT_TICKET_TYPES as readonly string[]).includes(rawType)
      ) {
        return res
          .status(400)
          .json({ error: `type must be one of: ${SUPPORT_TICKET_TYPES.join(', ')}` });
      }
      type = rawType as SupportTicketType;
    }

    // `approval` selects which approval bucket of feature requests to show when
    // the voting/approval system is on. Single-valued; defaults to `approved`
    // (the classic gated view). Only meaningful when voting is enabled — it is
    // ignored otherwise. An array (repeated key) or unknown value is a 400.
    const rawApproval = req.query.approval;
    let approval: SupportTicketApprovalStatus | undefined;
    if (rawApproval !== undefined) {
      if (
        typeof rawApproval !== 'string' ||
        !(SUPPORT_TICKET_APPROVAL_STATUSES as readonly string[]).includes(rawApproval)
      ) {
        return res.status(400).json({
          error: `approval must be one of: ${SUPPORT_TICKET_APPROVAL_STATUSES.join(', ')}`,
        });
      }
      approval = rawApproval as SupportTicketApprovalStatus;
    }

    const tickets = listSupportTickets(project.id, { statuses, type });
    // Approval gate: when the project has the voting/approval system enabled,
    // feature requests are filtered to the requested approval bucket (default
    // `approved`, so the queue's classic view is unchanged). Non-feature tickets
    // are never gated. A legacy feature request with a NULL approval_status is
    // treated as `pending` (matching the serializer's normalization). When the
    // system is off (default), feature requests behave classically and appear
    // immediately regardless of any approval param.
    const approvalFilter: SupportTicketApprovalStatus = approval ?? 'approved';
    const gated = project.voting?.enabled
      ? tickets.filter(
          (t) =>
            t.type !== 'feature_request' || (t.approval_status ?? 'pending') === approvalFilter,
        )
      : tickets;
    // Batched on purpose: a per-ticket serialize would re-query the converted
    // card (and re-resolve the caller's email visibility) once per row.
    res.json(serializeSupportTicketsForRequest(req, gated));
  });

  // Registered before the `/:id` route so the literal path wins the match.
  router.get(
    '/api/projects/:projectId/support-tickets/unread-count',
    (req: Request, res: Response) => {
      const project = findProject(req.params.projectId as string);
      if (!project) return res.status(404).json({ error: 'Project not found' });
      res.json({ count: countUnreadSupportTickets(project.id) });
    },
  );

  // Autocomplete source for the Link-to-card control. Registered before the
  // `/:id` route so the literal path wins the match.
  router.get(
    '/api/projects/:projectId/support-tickets/link-targets',
    (req: Request, res: Response) => {
      const project = findProject(req.params.projectId as string);
      if (!project) return res.status(404).json({ error: 'Project not found' });
      const parsed = SupportTicketLinkTargetsQuerySchema.safeParse(req.query);
      if (!parsed.success) return res.status(400).json({ error: 'Invalid query' });
      res.json(
        searchSupportTicketLinkTargets(stmts, project, {
          query: parsed.data.q,
          limit: parsed.data.limit,
          canReadSession: (sessionId) => userCanReadSession(req as AuthenticatedRequest, sessionId),
        }),
      );
    },
  );

  /**
   * Score-ranked voting feed. Only `type=feature_request` tickets that have
   * not been converted to a card (status !== 'converted'), joined with vote
   * tallies and non-hidden comment counts. Optional `voterKey` fills
   * `voting.myVote` for that identity; omitted/blank leaves it null.
   */
  router.get('/api/projects/:projectId/support-tickets/voting', (req: Request, res: Response) => {
    const project = findProject(req.params.projectId as string);
    if (!project) return res.status(404).json({ error: 'Project not found' });

    const parsed = VotingListQuerySchema.safeParse({ voterKey: req.query.voterKey });
    if (!parsed.success) {
      return res.status(400).json({
        error: 'voterKey must be a string of at most 256 characters',
      });
    }

    const listed = listSupportTicketsForVoting(project.id, parsed.data.voterKey);
    res.json(serializeVotingListForRequest(req, listed));
  });

  router.get('/api/projects/:projectId/support-tickets/:id', (req: Request, res: Response) => {
    const project = findProject(req.params.projectId as string);
    if (!project) return res.status(404).json({ error: 'Project not found' });

    const ticket = getSupportTicket(req.params.id as string);
    if (!ticket || ticket.project_id !== project.id) {
      return res.status(404).json({ error: 'Support ticket not found' });
    }
    res.json(serializeForRequest(req, ticket, { includeReleaseNotifications: true }));
  });

  router.post(
    '/api/projects/:projectId/support-tickets/:id/investigate',
    async (req: Request, res: Response) => {
      const project = findProject(req.params.projectId as string);
      if (!project) return res.status(404).json({ error: 'Project not found' });

      const ticket = getSupportTicket(req.params.id as string);
      if (!ticket || ticket.project_id !== project.id) {
        return res.status(404).json({ error: 'Support ticket not found' });
      }

      const userId = resolveOwnerUserId(req as AuthenticatedRequest);
      const mainDevAgent = pickMainDevAgent(project);
      if (!mainDevAgent) {
        return res.status(400).json({ error: 'Project has no main dev agent' });
      }
      // Always resolve before queueing. Agent engines require an acting user,
      // and the runner uses this same owner context for credentials. The ticket
      // text is untrusted, so only an engine that can run with no tools is
      // accepted; the same resolver runs again inside the investigation.
      let resolved: Awaited<ReturnType<typeof resolveInvestigationEngine>>;
      try {
        resolved = await resolveInvestigationEngine(deps.config, {
          agentId: mainDevAgent.id,
          agentEngine: mainDevAgent.engine,
          agentModel: mainDevAgent.model,
          userId,
        });
      } catch (err) {
        if (err instanceof NoEnginesAvailableError) {
          return res.status(400).json({ code: err.code, error: err.message });
        }
        return res.status(400).json({ error: (err as Error).message });
      }

      triggerSupportTicketInvestigation(ticket.id, {
        config: deps.config,
        broadcast: deps.broadcast,
        uploadsDir,
        cwd: project.cwd,
        signals: deps,
        agentId: mainDevAgent.id,
        agentEngine: mainDevAgent.engine,
        agentModel: mainDevAgent.model,
        userId,
      });

      res.status(202).json({
        queued: true,
        engine: resolved.engine,
        model: resolved.model,
        ticket: serializeForRequest(req, ticket),
      });
    },
  );

  router.post('/api/projects/:projectId/support-tickets', async (req: Request, res: Response) => {
    const project = findProject(req.params.projectId as string);
    if (!project) return res.status(404).json({ error: 'Project not found' });

    const {
      type,
      severity,
      subject,
      body,
      reporter,
      reporter_email,
      reporterEmail,
      replayRef,
      screenshot,
    } = req.body as {
      type?: string;
      severity?: string;
      subject?: string;
      body?: string;
      reporter?: string;
      reporter_email?: string | null;
      reporterEmail?: string | null;
      replayRef?: string;
      screenshot?: string;
    };

    // Persist the optional screenshot (a base64 data URL) before landing the
    // ticket. The file is written first because the ref must be stored with the
    // row; if the ticket then fails to land we roll the file back below so a
    // rejected request never leaves an orphan in the configured upload store.
    let screenshotRef: string | null = null;
    if (screenshot) {
      try {
        screenshotRef = await persistSupportTicketScreenshot(uploadStore, screenshot);
      } catch (err) {
        return res.status(400).json({ error: (err as Error).message });
      }
    }

    try {
      const ticket = await intakeSupportTicket(
        {
          projectId: project.id,
          type: type as never,
          severity: severity as never,
          subject,
          body: body ?? '',
          reporter: reporter ?? null,
          reporterEmail: reporter_email ?? reporterEmail ?? defaultReporterEmail(req),
          replayRef: replayRef ?? null,
          screenshotRef,
        },
        {
          stmts,
          broadcast,
          config: deps.config,
          uploadsDir,
          cwd: project.cwd,
          signals: deps,
          agent: pickMainDevAgent(project),
          userId: resolveOwnerUserId(req as AuthenticatedRequest),
        },
      );
      res.status(201).json(serializeForRequest(req, ticket));
    } catch (err) {
      // The ticket didn't land — remove the screenshot we just wrote so it
      // isn't orphaned (intake validates body/type/severity and can throw).
      await deleteSupportTicketScreenshot(uploadStore, screenshotRef);
      res.status(400).json({ error: (err as Error).message });
    }
  });

  router.patch(
    '/api/projects/:projectId/support-tickets/:id',
    async (req: Request, res: Response) => {
      const project = findProject(req.params.projectId as string);
      if (!project) return res.status(404).json({ error: 'Project not found' });

      const existing = getSupportTicket(req.params.id as string);
      if (!existing || existing.project_id !== project.id) {
        return res.status(404).json({ error: 'Support ticket not found' });
      }

      const {
        status,
        type,
        severity,
        wontDoReason,
        aiSummary,
        aiInvestigation,
        replayRef,
        screenshot,
      } = req.body as {
        status?: string;
        type?: string;
        severity?: string;
        wontDoReason?: string | null;
        aiSummary?: string | null;
        aiInvestigation?: string | null;
        replayRef?: string | null;
        screenshot?: string | null;
      };

      // A "won't do" ticket must always carry a non-empty reason. Fail fast
      // before any field is written (clear 400 for the UI) when either:
      //   - moving a ticket TO 'wont_do' without a reason, or
      //   - a reason-only edit on an already-'wont_do' ticket that would blank
      //     it — clearing the reason while the status stays 'wont_do' would
      //     break the invariant, so require a status transition to clear it.
      const trimmedReason = typeof wontDoReason === 'string' ? wontDoReason.trim() : '';
      const reasonOnlyEditOnWontDo =
        status === undefined && existing.status === 'wont_do' && wontDoReason !== undefined;
      if ((status === 'wont_do' || reasonOnlyEditOnWontDo) && !trimmedReason) {
        return res.status(400).json({
          error:
            "wontDoReason is required for a 'wont_do' ticket; transition the status to clear it",
        });
      }

      // Validate every enum field BEFORE the first write. The mutations below
      // run in sequence against the store, so a late rejection (e.g. a bad
      // `severity` in `{ type: 'bug', severity: 'urgent' }`) would 400 with the
      // earlier fields already persisted — a partial write the caller can't see.
      const enumChecks: Array<[string | undefined, readonly string[], string]> = [
        [status, SUPPORT_TICKET_STATUSES, 'status'],
        [type, SUPPORT_TICKET_TYPES, 'type'],
        [severity, SUPPORT_TICKET_SEVERITIES, 'severity'],
      ];
      for (const [value, allowed, field] of enumChecks) {
        if (value !== undefined && !allowed.includes(value)) {
          return res.status(400).json({ error: `${field} must be one of: ${allowed.join(', ')}` });
        }
      }

      // Resolve the screenshot mutation up-front so a bad data URL fails the
      // whole PATCH with a 400 before any field is written. `null` clears the
      // existing attachment; a string is persisted and its ref stored.
      let screenshotRef: string | null | undefined;
      if (screenshot !== undefined) {
        if (screenshot === null || screenshot === '') {
          screenshotRef = null;
        } else {
          try {
            screenshotRef = await persistSupportTicketScreenshot(uploadStore, screenshot);
          } catch (err) {
            return res.status(400).json({ error: (err as Error).message });
          }
        }
      }

      try {
        let ticket = existing;
        if (status !== undefined) {
          ticket = updateSupportTicketStatus(ticket.id, status as SupportTicketStatus)!;
          // Keep wont_do_reason in lock-step with the status: store it when
          // moving to 'wont_do', clear it on any other transition so a stale
          // reason never lingers on a re-opened ticket.
          ticket =
            status === 'wont_do'
              ? setSupportTicketWontDoReason(ticket.id, trimmedReason)!
              : setSupportTicketWontDoReason(ticket.id, null)!;
        } else if (wontDoReason !== undefined && existing.status === 'wont_do') {
          // Reason-only edit on an already-"won't do" ticket. A blank reason was
          // already rejected above, so this only ever stores a non-empty reason.
          ticket = setSupportTicketWontDoReason(ticket.id, trimmedReason)!;
        }
        if (type !== undefined) {
          ticket = updateSupportTicketType(ticket.id, type as SupportTicketType)!;
        }
        if (severity !== undefined) {
          ticket = updateSupportTicketSeverity(ticket.id, severity as SupportTicketSeverity)!;
        }
        if (aiSummary !== undefined || aiInvestigation !== undefined) {
          // Pass the raw values through: the store preserves fields left
          // `undefined` and treats an explicit `null` as a clear, so sending
          // only one field never wipes the other.
          ticket = recordSupportTicketInvestigation(ticket.id, {
            summary: aiSummary,
            details: aiInvestigation,
          })!;
        }
        if (replayRef !== undefined) {
          // Set + attribution-guard in one step: a ref that doesn't attribute
          // to THIS project is cleared so the legacy investigation path can't
          // resolve a foreign capture.
          ticket = (await setGuardedReplayRef(stmts, ticket.id, project.id, replayRef))!;
        }
        if (screenshotRef !== undefined) {
          const previousRef = existing.screenshot_ref;
          ticket = setSupportTicketScreenshotRef(ticket.id, screenshotRef)!;
          // A replaced/cleared screenshot leaves the prior file orphaned and
          // still publicly fetchable under /uploads. Delete it — unless this
          // ticket's converted card still embeds that ref in its markdown (the
          // historical attachment the card needs).
          if (
            previousRef &&
            previousRef !== screenshotRef &&
            !uploadReferencedByTicketCards(stmts, cardsEverLinkedToTicket(ticket.id), previousRef)
          ) {
            await deleteSupportTicketScreenshot(uploadStore, previousRef);
          }
        }
        if (status !== existing.status && (status === 'closed' || status === 'wont_do')) {
          reportTicketClosed(deps, ticket);
        }
        broadcastTicket('support_ticket_updated', ticket.project_id, { ticket });
        res.json(serializeForRequest(req, ticket));
      } catch (err) {
        // A later mutation rejected (e.g. invalid status). If we wrote a new
        // screenshot file up-front, roll it back so the rejected PATCH leaves no
        // orphan. `screenshotRef` is a string only when a new file was written
        // (null = clear, undefined = untouched), so this never deletes the
        // ticket's existing attachment.
        if (typeof screenshotRef === 'string') {
          await deleteSupportTicketScreenshot(uploadStore, screenshotRef);
        }
        res.status(400).json({ error: (err as Error).message });
      }
    },
  );

  // Admin approve/deny a feature request. Gated to Admin+ (requireRole reads
  // req.authRole; the break-glass owner API key from a consuming app counts as
  // Owner, so approval also works "via API"). Only feature_request tickets
  // participate — any other type is a 400. Approval never kicks off any work;
  // it only flips visibility on the main support queue / voting feed.
  router.post(
    '/api/projects/:projectId/support-tickets/:id/approval',
    requireRole('Admin'),
    (req: Request, res: Response) => {
      const project = findProject(req.params.projectId as string);
      if (!project) return res.status(404).json({ error: 'Project not found' });

      const existing = getSupportTicket(req.params.id as string);
      if (!existing || existing.project_id !== project.id) {
        return res.status(404).json({ error: 'Support ticket not found' });
      }
      if (existing.type !== 'feature_request') {
        return res
          .status(400)
          .json({ error: 'Only feature_request tickets can be approved or denied' });
      }

      const { status } = req.body as { status?: string };
      if (
        typeof status !== 'string' ||
        !(SUPPORT_TICKET_APPROVAL_STATUSES as readonly string[]).includes(status)
      ) {
        return res.status(400).json({
          error: `status must be one of: ${SUPPORT_TICKET_APPROVAL_STATUSES.join(', ')}`,
        });
      }

      const authed = req as AuthenticatedRequest;
      const actorId = authed.authUserId ?? (authed.authViaApiKey ? 'api-key' : null);
      let ticket = setSupportTicketApproval(
        existing.id,
        status as (typeof SUPPORT_TICKET_APPROVAL_STATUSES)[number],
        actorId,
      );
      if (!ticket) return res.status(404).json({ error: 'Support ticket not found' });

      // Rejected feature requests land in the "Won't Do" pile so they're
      // preserved and findable rather than silently dropping off every surface.
      // Only move an OPEN request (new/investigating) — never clobber a ticket
      // that's already converted/closed/duplicate. Reversing the decision
      // (approve/pending) pulls it back to the open queue, clearing the reason
      // to keep the wont_do_reason invariant (non-null only while wont_do).
      if (status === 'denied' && (ticket.status === 'new' || ticket.status === 'investigating')) {
        ticket = updateSupportTicketStatus(ticket.id, 'wont_do')!;
        ticket = setSupportTicketWontDoReason(ticket.id, 'Feature request denied')!;
      } else if (
        (status === 'approved' || status === 'pending') &&
        ticket.status === 'wont_do' &&
        ticket.wont_do_reason === 'Feature request denied'
      ) {
        ticket = updateSupportTicketStatus(ticket.id, 'new')!;
        ticket = setSupportTicketWontDoReason(ticket.id, null)!;
      }

      broadcastTicket('support_ticket_updated', ticket.project_id, { ticket });
      res.json(serializeForRequest(req, ticket));
    },
  );

  // Admin pause / resume voting on a feature request. Gated to Admin+ (the
  // break-glass owner API key counts as Owner, so a consuming app can toggle it
  // "via API"). Only feature_request tickets participate. A paused item stays on
  // the voting feed (so it's not lost) but is not votable — the vote endpoint
  // 409s and the API response carries voting_paused:true so consuming apps can
  // disable their controls.
  router.post(
    '/api/projects/:projectId/support-tickets/:id/voting-pause',
    requireRole('Admin'),
    (req: Request, res: Response) => {
      const project = findProject(req.params.projectId as string);
      if (!project) return res.status(404).json({ error: 'Project not found' });

      const existing = getSupportTicket(req.params.id as string);
      if (!existing || existing.project_id !== project.id) {
        return res.status(404).json({ error: 'Support ticket not found' });
      }
      if (existing.type !== 'feature_request') {
        return res.status(400).json({ error: 'Only feature_request tickets support voting pause' });
      }

      const { paused } = req.body as { paused?: unknown };
      if (typeof paused !== 'boolean') {
        return res.status(400).json({ error: 'paused must be a boolean' });
      }

      const ticket = setSupportTicketVotingPaused(existing.id, paused);
      if (!ticket) return res.status(404).json({ error: 'Support ticket not found' });
      broadcastTicket('support_ticket_updated', ticket.project_id, { ticket });
      res.json(serializeForRequest(req, ticket));
    },
  );

  // Mark every unread ticket in the project read (clears the sidebar badge).
  // Registered before the `/:id/...` routes so the literal path wins the match.
  router.post(
    '/api/projects/:projectId/support-tickets/read-all',
    (req: Request, res: Response) => {
      const project = findProject(req.params.projectId as string);
      if (!project) return res.status(404).json({ error: 'Project not found' });

      const marked = markAllSupportTicketsRead(project.id);
      const unreadCount = countUnreadSupportTickets(project.id);
      // A single light event rather than one per ticket: subscribers reset the
      // project's badge to 0 and locally flag their loaded rows read.
      broadcast({ type: 'support_tickets_read_all', projectId: project.id, unreadCount });
      res.json({ marked, unreadCount });
    },
  );

  router.post(
    '/api/projects/:projectId/support-tickets/:id/read',
    (req: Request, res: Response) => {
      const project = findProject(req.params.projectId as string);
      if (!project) return res.status(404).json({ error: 'Project not found' });

      const existing = getSupportTicket(req.params.id as string);
      if (!existing || existing.project_id !== project.id) {
        return res.status(404).json({ error: 'Support ticket not found' });
      }

      const ticket = markSupportTicketRead(existing.id)!;
      broadcastTicket('support_ticket_updated', ticket.project_id, { ticket });
      res.json(serializeForRequest(req, ticket));
    },
  );

  router.post(
    '/api/projects/:projectId/support-tickets/:id/unread',
    (req: Request, res: Response) => {
      const project = findProject(req.params.projectId as string);
      if (!project) return res.status(404).json({ error: 'Project not found' });

      const existing = getSupportTicket(req.params.id as string);
      if (!existing || existing.project_id !== project.id) {
        return res.status(404).json({ error: 'Support ticket not found' });
      }

      const ticket = markSupportTicketUnread(existing.id)!;
      broadcastTicket('support_ticket_updated', ticket.project_id, { ticket });
      res.json(serializeForRequest(req, ticket));
    },
  );

  /**
   * Promote a support ticket to a kanban card.
   *
   * Creates a To Do card carrying over the ticket's title/description, a
   * severity→priority mapping, and `support,<type>` labels, with a footer in
   * the description linking back to the source ticket. The ticket itself is
   * **retained** and flagged `converted` (recording `converted_card_id`) — it
   * drops out of the default "open" queue but is never destroyed, so the
   * support history stays intact and auditable. Converting also marks the
   * ticket read so it no longer pings the unread badge.
   *
   * Returns `{ card, ticket, ticketId, converted: true }`. A ticket that already
   * has an open card, from a person or filed by the Hub, answers 200 with that card
   * and `existing: true` whatever the ticket's status, and creates nothing. So does a
   * `converted` ticket whose card is done or cancelled. Once such a ticket was
   * reopened or closed, converting it asks for new work: a new card that names the
   * earlier one, a comment on the earlier one, and the ticket points at the new card.
   * The earlier card stays linked to the ticket, so its release still reaches the
   * reporter. It is a 409 when the ticket is `converted` and its card was deleted.
   *
   * Card-creation + status flip run in a single synchronous SQLite transaction
   * that re-reads the ticket inside the transaction and bails if it has already
   * been converted by a concurrent/retried request, so at most one card is ever
   * created for a given ticket.
   */
  router.post(
    '/api/projects/:projectId/support-tickets/:id/convert',
    async (req: Request, res: Response) => {
      const project = findProject(req.params.projectId as string);
      if (!project) return res.status(404).json({ error: 'Project not found' });

      const ticket = getSupportTicket(req.params.id as string);
      if (!ticket || ticket.project_id !== project.id) {
        return res.status(404).json({ error: 'Support ticket not found' });
      }
      const replyWithExistingCard = (existing: KanbanCardRow) => {
        if (ticket.status !== 'converted') {
          linkTicketToCard(stmts, ticket, existing);
          broadcastTicket('support_ticket_updated', project.id, {
            ticket: getSupportTicket(ticket.id)!,
          });
        }
        return res.status(200).json({
          card: serializeCardForRequest(
            req,
            stmts,
            existing.board_id,
            stmts.getKanbanCard.get(existing.id) as KanbanCardRow,
          ),
          ticket: serializeForRequest(req, getSupportTicket(ticket.id)!),
          ticketId: ticket.id,
          converted: true,
          existing: true,
        });
      };
      const existing = cardOfTicket(stmts, ticket);
      if (existing) return replyWithExistingCard(existing);
      if (ticket.status === 'converted') {
        return res
          .status(409)
          .json({ error: 'Support ticket already converted, and its card was deleted' });
      }

      // Optional body: per-card auto-merge preference + a note. Tolerate a
      // missing/empty body (the common case) but reject a malformed one.
      const parsedConvert = ConvertSupportTicketRequestSchema.safeParse(req.body ?? {});
      if (!parsedConvert.success) {
        return res.status(400).json({ error: 'Invalid request body' });
      }
      const autoMergePref =
        typeof parsedConvert.data.autoMerge === 'boolean'
          ? parsedConvert.data.autoMerge
          : undefined;
      const convertNote =
        typeof parsedConvert.data.comment === 'string' ? parsedConvert.data.comment.trim() : '';

      const { board, columns } = getOrCreateBoard(stmts, project.id);
      // Prefer the canonical "To Do" column; fall back to the left-most column
      // so a board with renamed columns still gets a sensible landing spot.
      const todo =
        columns.find((c) => c.name.trim().toLowerCase() === 'to do') ??
        [...columns].sort((a, b) => a.position - b.position)[0];
      if (!todo) {
        return res.status(500).json({ error: 'Board has no columns to place the card in' });
      }

      const earlierRow = earlierCardOfTicket(stmts, ticket);
      const earlier = earlierRow && { ...earlierRow, shortId: earlierRow.short_id };
      const fields = buildCardFieldsFromTicket(
        ticket,
        listSupportTicketAttachments(ticket.id),
        earlier,
      );
      const existingCards = stmts.getKanbanCardsByColumn.all(todo.id) as KanbanCardRow[];
      const maxPos =
        existingCards.length > 0 ? Math.max(...existingCards.map((c) => c.position)) + 1 : 0;
      const cardId = uuidv4();

      // Atomic create-card + flip-status-to-converted. The transaction re-reads
      // the ticket and bails if it's gone ('gone') or already converted
      // ('already') by a concurrent or retried request — so at most one card is
      // ever created for a given ticket. better-sqlite3 transactions run
      // synchronously and nothing between the top-of-handler read and this block
      // awaits, so no second request can slip in mid-claim.
      const convert = getDb().transaction(
        (): { kind: 'ok'; card: KanbanCardRow } | { kind: 'gone' } | { kind: 'already' } => {
          const fresh = getSupportTicket(ticket.id);
          if (!fresh) return { kind: 'gone' };
          if (fresh.status === 'converted') return { kind: 'already' };
          stmts.createKanbanCard.run(
            cardId,
            todo.id,
            board.id,
            fields.title,
            fields.description,
            fields.priority,
            null, // assignee
            fields.labels,
            null, // session_id
            null, // github_issue_url
            'support-ticket', // created_by
            null, // assign_model
            maxPos,
          );
          const created = stmts.getKanbanCard.get(cardId) as KanbanCardRow;
          linkTicketToCard(stmts, fresh, created);
          if (earlier) {
            stmts.createKanbanCardComment.run(
              uuidv4(),
              earlier.id,
              'support-ticket',
              convertedAgainComment(ticket.id, { ...created, shortId: created.short_id }),
            );
            moveTicketReplayToCard(ticket.id, earlier.id, cardId);
          }
          // Stamp the auto-merge preference (if the operator set one) so it
          // carries over to the board's assign UI and the eventual session's
          // finalize automation level.
          if (autoMergePref !== undefined) {
            stmts.setKanbanCardAutoMerge.run(autoMergePref ? 1 : 0, cardId);
          }
          // Attach the optional assignment note as a card comment.
          if (convertNote) {
            stmts.createKanbanCardComment.run(uuidv4(), cardId, 'support-ticket', convertNote);
          }
          return { kind: 'ok', card: stmts.getKanbanCard.get(cardId) as KanbanCardRow };
        },
      );

      const result = convert();
      if (result.kind === 'gone') {
        return res.status(404).json({ error: 'Support ticket not found' });
      }
      if (result.kind === 'already') {
        const winner = cardOfTicket(stmts, getSupportTicket(ticket.id) ?? ticket);
        if (winner) return replyWithExistingCard(winner);
        return res.status(409).json({ error: 'Support ticket already converted' });
      }
      const { card } = result;

      // Carry the replay attribution onto the new card. The ticket is retained,
      // so attribute to the project, card, AND the (still-present) ticket.
      await linkTicketReplayToCard(stmts, ticket, cardId);

      const converted = getSupportTicket(ticket.id)!;
      broadcast({ type: 'kanban_update', projectId: project.id });
      // The ticket is retained (now `converted`); broadcast the updated row so
      // open clients move it out of the default queue rather than dropping it.
      broadcastTicket('support_ticket_updated', project.id, { ticket: converted });

      res.status(201).json({
        card: serializeCardForRequest(req, stmts, board.id, card),
        ticket: serializeForRequest(req, converted),
        ticketId: ticket.id,
        converted: true,
      });
    },
  );

  /**
   * Link a support ticket to an **existing** kanban card.
   *
   * The sibling of `/convert`: instead of creating a fresh card, this ties the
   * ticket to a card that already exists (e.g. the card whose fix already
   * addressed the reported bug). It stamps `support_ticket_id` /
   * `customer_report_id` on the target card, records a comment on that card
   * preserving the ticket's back-link + screenshot, then flags the source
   * ticket `converted` (recording `converted_card_id`) and marks it read — the
   * same terminal state as convert, so the ticket drops out of the open queue
   * but is retained.
   *
   * Returns `{ card, ticket, ticketId, linked: true }`. Idempotent-safe: a
   * concurrent/retried request that already converted the ticket 409s. The
   * target card must live on this project's board (404 otherwise) and must not
   * already be linked to a *different* ticket (409) so an existing card's
   * provenance is never silently clobbered.
   *
   * A reopened ticket that was linked to other cards leaves those that are not
   * done, each with a comment naming the new card. A done one keeps it.
   */
  router.post(
    '/api/projects/:projectId/support-tickets/:id/link-card',
    async (req: Request, res: Response) => {
      const project = findProject(req.params.projectId as string);
      if (!project) return res.status(404).json({ error: 'Project not found' });

      const ticket = getSupportTicket(req.params.id as string);
      if (!ticket || ticket.project_id !== project.id) {
        return res.status(404).json({ error: 'Support ticket not found' });
      }
      if (ticket.status === 'converted') {
        return res.status(409).json({ error: 'Support ticket already converted' });
      }

      const parsed = LinkSupportTicketToCardRequestSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        return res.status(400).json({ error: 'Invalid request body' });
      }
      const note = typeof parsed.data.comment === 'string' ? parsed.data.comment.trim() : '';
      const sessionId = parsed.data.sessionId?.trim() || null;

      const { board, columns } = getOrCreateBoard(stmts, project.id);

      // Linking through a session resolves to the session's card. A session
      // with no card gets one created from the ticket inside the transaction.
      let cardId = parsed.data.cardId?.trim() || '';
      if (sessionId) {
        const session = stmts.getSession.get(sessionId) as SessionRow | undefined;
        const inProject =
          !!session &&
          !session.deleted_at &&
          project.agents.some((a) => a.id === session.agent_id) &&
          userCanReadSession(req as AuthenticatedRequest, sessionId);
        if (!inProject) {
          return res.status(404).json({ error: 'Target session not found in this project' });
        }
        const sessionCard = stmts.getKanbanCardBySession.get(sessionId) as
          | KanbanCardRow
          | undefined;
        if (sessionCard && sessionCard.board_id === board.id) cardId = sessionCard.id;
      }
      const createForSession = !!sessionId && !cardId;
      let cardCreated = false;

      let target: KanbanCardRow | undefined;
      if (!createForSession) {
        target = stmts.getKanbanCard.get(cardId) as KanbanCardRow | undefined;
        if (!target || target.board_id !== board.id) {
          return res.status(404).json({ error: 'Target card not found on this board' });
        }
      }
      // Never clobber the back-link of a card already tied to another ticket.
      if (target?.support_ticket_id && target.support_ticket_id !== ticket.id) {
        return res.status(409).json({ error: 'Card is already linked to another support ticket' });
      }

      // Preserve the ticket context on the existing card as a comment: an
      // optional operator note, plus a footer linking back to the source ticket
      // and (if present) the reporter screenshot as a markdown image. The ref is
      // stored server-relative (/uploads/…) so the card renderer resolves it the
      // same way the convert path's baked-in screenshot is resolved.
      const footer = `Linked from support ticket \`${ticket.id}\` (${ticket.type}, ${ticket.severity}).`;
      const screenshotLine = ticket.screenshot_ref
        ? `\n\n**Screenshot:** ![screenshot](${ticket.screenshot_ref})`
        : '';
      const linkComment = note
        ? `${note}\n\n---\n${footer}${screenshotLine}`
        : `${footer}${screenshotLine}`;
      const ticketAttachments = listSupportTicketAttachments(ticket.id);

      // Atomic stamp-card + flip-ticket-to-converted. The ticket re-read bails if
      // it was converted by a concurrent/retried request (linked once only). The
      // card back-link is claimed with a CONDITIONAL (compare-and-swap) UPDATE
      // that only matches while the card is still on this board AND unclaimed (or
      // already ours) — guarding the WRITE itself, not a preceding read, so the
      // claim is race-safe across processes: concurrent linkers serialize on the
      // SQLite write lock and the loser's UPDATE matches 0 rows (checked via
      // `changes`) rather than clobbering the winner's provenance or surfacing a
      // busy/snapshot 500. A 0-row claim is disambiguated into card-gone (404)
      // vs card-taken (409) by a follow-up read.
      // Lands in In Progress (the session is already working on it), falling
      // back to To Do / the left-most column on boards with renamed columns.
      const createCardForSession = (source: SupportTicketRow, sid: string): string => {
        const byName = (n: string) => columns.find((c) => c.name.trim().toLowerCase() === n);
        const column =
          byName('in progress') ??
          byName('to do') ??
          [...columns].sort((a, b) => a.position - b.position)[0];
        if (!column) throw new Error('Board has no columns to place the card in');
        const fields = buildCardFieldsFromTicket(source, listSupportTicketAttachments(source.id));
        const existing = stmts.getKanbanCardsByColumn.all(column.id) as KanbanCardRow[];
        const maxPos = existing.length ? Math.max(...existing.map((c) => c.position)) + 1 : 0;
        const newId = uuidv4();
        stmts.createKanbanCard.run(
          newId,
          column.id,
          board.id,
          fields.title,
          fields.description,
          fields.priority,
          null, // assignee
          fields.labels,
          sid,
          null, // github_issue_url
          'support-ticket', // created_by
          null, // assign_model
          maxPos,
        );
        return newId;
      };

      // The person says the ticket belongs to this card. A done card keeps the
      // ticket: its change merged, and its release is news for the reporter.
      const moveTicketOffUnfinishedCards = (ticketId: string, to: KanbanCardRow): void => {
        unlinkSupportTicketFromDeletedCards(ticketId);
        for (const earlier of cardsEverLinkedToTicket(ticketId)) {
          if (earlier.id === to.id) continue;
          const column = stmts.getKanbanColumn.get(earlier.column_id) as
            | KanbanColumnRow
            | undefined;
          if (isColumnDone(column?.name)) continue;
          if (!unlinkSupportTicketFromCard(ticketId, earlier.id)) continue;
          moveTicketReplayToCard(ticketId, earlier.id, to.id);
          stmts.createKanbanCardComment.run(
            uuidv4(),
            earlier.id,
            'support-ticket',
            ticketMovedComment(ticketId, { ...to, shortId: to.short_id }),
          );
        }
      };

      const link = getDb().transaction(
        ():
          | { kind: 'ok'; card: KanbanCardRow }
          | { kind: 'gone' }
          | { kind: 'already' }
          | { kind: 'card-taken' }
          | { kind: 'card-gone' } => {
          const fresh = getSupportTicket(ticket.id);
          if (!fresh) return { kind: 'gone' };
          if (fresh.status === 'converted') return { kind: 'already' };
          if (createForSession) {
            // Re-check inside the transaction: a concurrent link may have
            // created the session's card since the read above.
            const raced = stmts.getKanbanCardBySession.get(sessionId) as KanbanCardRow | undefined;
            if (raced) {
              if (raced.board_id !== board.id) return { kind: 'card-gone' };
              cardId = raced.id;
            } else {
              cardId = createCardForSession(fresh, sessionId!);
              cardCreated = true;
            }
          }
          const claim = stmts.claimKanbanCardForSupportTicket.run(
            ticket.id,
            ticket.id,
            cardId,
            board.id,
            ticket.id,
          );
          if (claim.changes === 0) {
            // The CAS matched nothing: either the card vanished / left the board
            // (404) or another ticket won the claim (409). Read to disambiguate.
            const freshCard = stmts.getKanbanCard.get(cardId) as KanbanCardRow | undefined;
            if (!freshCard || freshCard.board_id !== board.id) return { kind: 'card-gone' };
            return { kind: 'card-taken' };
          }
          stmts.createKanbanCardComment.run(uuidv4(), cardId, 'support-ticket', linkComment);
          // Carry the attachments into the existing card's description (a card
          // created above already has them), keeping what's there and skipping
          // any file it already links.
          if (!cardCreated) {
            const target = stmts.getKanbanCard.get(cardId) as KanbanCardRow;
            const current = typeof target.description === 'string' ? target.description : '';
            const missing = ticketAttachments.filter((a) => !current.includes(a.ref));
            const lines = attachmentMarkdownLines(missing);
            if (lines) {
              const description = current.trim()
                ? `${current.trimEnd()}${lines}`
                : lines.trimStart();
              getDb()
                .prepare(
                  "UPDATE kanban_cards SET description = ?, updated_at = datetime('now') WHERE id = ?",
                )
                .run(description, cardId);
            }
          }
          markTicketConverted(fresh, cardId);
          const card = stmts.getKanbanCard.get(cardId) as KanbanCardRow;
          moveTicketOffUnfinishedCards(fresh.id, card);
          return { kind: 'ok', card };
        },
      );

      const result = link();
      if (result.kind === 'gone') {
        return res.status(404).json({ error: 'Support ticket not found' });
      }
      if (result.kind === 'card-gone') {
        return res.status(404).json({ error: 'Target card not found on this board' });
      }
      if (result.kind === 'already') {
        return res.status(409).json({ error: 'Support ticket already converted' });
      }
      if (result.kind === 'card-taken') {
        return res.status(409).json({ error: 'Card is already linked to another support ticket' });
      }
      const { card } = result;

      // Carry the replay attribution onto the linked card (best-effort).
      await linkTicketReplayToCard(stmts, ticket, cardId);

      const linked = getSupportTicket(ticket.id)!;
      broadcast({ type: 'kanban_update', projectId: project.id });
      // The attachments changed the description, which outdates approved cases.
      if (cardAcceptanceCaseState(cardId) === 'stale') {
        broadcastSessionAcceptanceCases(broadcast, [card.session_id]);
      }
      broadcastTicket('support_ticket_updated', project.id, { ticket: linked });

      res.status(200).json({
        card: serializeCardForRequest(req, stmts, board.id, card),
        ticket: serializeForRequest(req, linked),
        ticketId: ticket.id,
        sessionId,
        cardCreated,
        linked: true,
      });
    },
  );

  /**
   * Cast, change, or retract a vote on a feature-request ticket.
   * Body `{ voterKey, value }` where value is 1, -1, or null (retract).
   * UNIQUE(ticket, voter_key) makes the upsert/delete race-safe. Write,
   * aggregate, and broadcast share a per-ticket lock so overlapping votes
   * cannot emit a stale total after a newer one.
   */
  router.put(
    '/api/projects/:projectId/support-tickets/:id/vote',
    voteRateLimiter,
    async (req: Request, res: Response) => {
      const project = findProject(req.params.projectId as string);
      if (!project) return res.status(404).json({ error: 'Project not found' });

      const ticket = getSupportTicket(req.params.id as string);
      if (!ticket || ticket.project_id !== project.id) {
        return res.status(404).json({ error: 'Support ticket not found' });
      }
      if (ticket.type !== 'feature_request') {
        return res.status(400).json({
          error: 'Voting is only available on feature_request tickets',
        });
      }
      if (ticket.voting_paused) {
        return res.status(409).json({ error: 'Voting is paused for this feature request' });
      }

      const parsed = CastVoteRequestSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        return res.status(400).json({ error: 'Invalid request body' });
      }
      const { voterKey, value } = parsed.data;

      try {
        const aggregate = await withTicketVoteLock(ticket.id, async () => {
          const next = applySupportTicketVote(ticket.id, voterKey, value);
          if (voteAfterApply) await voteAfterApply(ticket.id);
          broadcast({
            type: 'support_ticket_vote_updated',
            ticketId: ticket.id,
            projectId: project.id,
            score: next.score,
            upvotes: next.upvotes,
            downvotes: next.downvotes,
          });
          return next;
        });
        res.json(aggregate);
      } catch (err) {
        if (!res.headersSent) {
          res.status(400).json({ error: (err as Error).message });
        }
      }
    },
  );

  /**
   * Anonymous comment thread. List is non-hidden, oldest-first. Hub-auth
   * responses include `source` and `hidden_at`; the external projection
   * drops `hidden_at`. Hidden rows never appear in either list.
   */
  router.get(
    '/api/projects/:projectId/support-tickets/:id/comments',
    (req: Request, res: Response) => {
      const project = findProject(req.params.projectId as string);
      if (!project) return res.status(404).json({ error: 'Project not found' });

      const ticket = getSupportTicket(req.params.id as string);
      if (!ticket || ticket.project_id !== project.id) {
        return res.status(404).json({ error: 'Support ticket not found' });
      }

      const comments = listSupportTicketComments(ticket.id).map((row) =>
        serializeSupportTicketComment(req, row),
      );
      res.json(comments);
    },
  );

  /**
   * Append an anonymous comment. `source` is derived from the caller
   * (Hub UI / local → hub; API-key-only → external), not the body.
   */
  router.post(
    '/api/projects/:projectId/support-tickets/:id/comments',
    commentRateLimiter,
    (req: Request, res: Response) => {
      const project = findProject(req.params.projectId as string);
      if (!project) return res.status(404).json({ error: 'Project not found' });

      const ticket = getSupportTicket(req.params.id as string);
      if (!ticket || ticket.project_id !== project.id) {
        return res.status(404).json({ error: 'Support ticket not found' });
      }

      const parsed = AddSupportTicketCommentRequestSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        return res.status(400).json({ error: 'Invalid request body' });
      }

      try {
        const comment = addSupportTicketComment({
          supportTicketId: ticket.id,
          body: parsed.data.body,
          displayName: parsed.data.displayName,
          source: commentSourceForRequest(req),
        });
        const payload = serializeSupportTicketComment(req, comment);
        broadcast({
          type: 'support_ticket_comment_created',
          ticketId: ticket.id,
          projectId: project.id,
          comment: payload,
        });
        res.status(201).json(payload);
      } catch (err) {
        if (!res.headersSent) {
          res.status(400).json({ error: (err as Error).message });
        }
      }
    },
  );

  /**
   * Operator soft-delete. Hub-auth only; API-key-only (external) callers
   * get 403. Sets `hidden_at` so subsequent lists skip the row.
   */
  router.delete(
    '/api/projects/:projectId/support-tickets/:id/comments/:commentId',
    (req: Request, res: Response) => {
      const project = findProject(req.params.projectId as string);
      if (!project) return res.status(404).json({ error: 'Project not found' });

      if (isExternalSupportCaller(req)) {
        return res.status(403).json({ error: 'Comment moderation requires Hub authentication' });
      }

      const ticket = getSupportTicket(req.params.id as string);
      if (!ticket || ticket.project_id !== project.id) {
        return res.status(404).json({ error: 'Support ticket not found' });
      }

      const commentId = req.params.commentId as string;
      const existing = getSupportTicketComment(commentId);
      if (!existing || existing.support_ticket_id !== ticket.id) {
        return res.status(404).json({ error: 'Comment not found' });
      }

      const hidden = hideSupportTicketComment(commentId);
      if (!hidden) {
        return res.status(404).json({ error: 'Comment not found' });
      }

      broadcast({
        type: 'support_ticket_comment_deleted',
        ticketId: ticket.id,
        projectId: project.id,
        commentId,
      });
      res.json({ ok: true });
    },
  );

  // Add one file to a ticket. The body is the raw file bytes; send it as
  // application/octet-stream so the global JSON/urlencoded parsers leave it
  // alone. The original filename travels URI-encoded in `X-Filename`. Clients
  // upload several files as several requests.
  router.post(
    '/api/projects/:projectId/support-tickets/:id/attachments',
    express.raw({ type: () => true, limit: MAX_ATTACHMENT_BYTES + 1 }),
    async (req: Request, res: Response) => {
      const project = findProject(req.params.projectId as string);
      if (!project) return res.status(404).json({ error: 'Project not found' });

      const ticket = getSupportTicket(req.params.id as string);
      if (!ticket || ticket.project_id !== project.id) {
        return res.status(404).json({ error: 'Support ticket not found' });
      }
      if (!Buffer.isBuffer(req.body)) {
        return res
          .status(400)
          .json({ error: 'Send the file bytes as the request body (application/octet-stream)' });
      }
      const parsedHeaders = SupportTicketAttachmentHeadersSchema.safeParse(req.headers);
      if (!parsedHeaders.success) {
        return res.status(400).json({ error: 'X-Filename header is required' });
      }
      let filename = parsedHeaders.data['x-filename'];
      try {
        filename = decodeURIComponent(filename);
      } catch {
        // Not URI-encoded; use it verbatim.
      }

      try {
        const attachment = await addSupportTicketAttachment(uploadStore, {
          ticketId: ticket.id,
          buffer: req.body,
          filename,
          createdBy: resolveOwnerUserId(req as AuthenticatedRequest) ?? null,
        });
        const fresh = getSupportTicket(ticket.id) ?? ticket;
        broadcastTicket('support_ticket_updated', project.id, { ticket: fresh });
        res.status(201).json({ attachment, ticket: serializeForRequest(req, fresh) });
      } catch (err) {
        if (err instanceof AttachmentValidationError) {
          return res.status(err.status).json({ error: err.message });
        }
        console.error('[SupportTickets] attachment upload failed:', (err as Error).message);
        res.status(500).json({ error: 'Upload failed' });
      }
    },
  );

  router.delete(
    '/api/projects/:projectId/support-tickets/:id/attachments/:attachmentId',
    async (req: Request, res: Response) => {
      const project = findProject(req.params.projectId as string);
      if (!project) return res.status(404).json({ error: 'Project not found' });

      const ticket = getSupportTicket(req.params.id as string);
      if (!ticket || ticket.project_id !== project.id) {
        return res.status(404).json({ error: 'Support ticket not found' });
      }
      const attachment = getSupportTicketAttachment(req.params.attachmentId as string);
      if (!attachment || attachment.support_ticket_id !== ticket.id) {
        return res.status(404).json({ error: 'Attachment not found' });
      }

      // A converted card's description may link the file; keep the bytes then.
      await removeSupportTicketAttachment(uploadStore, attachment, {
        keepBytes: uploadReferencedByTicketCards(
          stmts,
          cardsEverLinkedToTicket(ticket.id),
          attachment.ref,
        ),
      });
      const fresh = getSupportTicket(ticket.id) ?? ticket;
      broadcastTicket('support_ticket_updated', project.id, { ticket: fresh });
      res.json({ ok: true, ticket: serializeForRequest(req, fresh) });
    },
  );

  router.delete(
    '/api/projects/:projectId/support-tickets/:id',
    async (req: Request, res: Response) => {
      const project = findProject(req.params.projectId as string);
      if (!project) return res.status(404).json({ error: 'Project not found' });

      const ticket = getSupportTicket(req.params.id as string);
      if (!ticket || ticket.project_id !== project.id) {
        return res.status(404).json({ error: 'Support ticket not found' });
      }

      // Read before the delete: the attachment and card link rows cascade with the ticket.
      const cards = cardsEverLinkedToTicket(ticket.id);
      const attachments = listSupportTicketAttachments(ticket.id);
      deleteSupportTicket(ticket.id);
      await deleteSupportTicketAttachmentFiles(uploadStore, attachments, (ref) =>
        uploadReferencedByTicketCards(stmts, cards, ref),
      );
      // The row is gone — its screenshot file would otherwise stay orphaned and
      // publicly fetchable. Delete it unless a converted card still embeds it.
      if (
        ticket.screenshot_ref &&
        !uploadReferencedByTicketCards(stmts, cards, ticket.screenshot_ref)
      ) {
        await deleteSupportTicketScreenshot(uploadStore, ticket.screenshot_ref);
      }
      broadcastTicket('support_ticket_deleted', project.id, { ticketId: ticket.id });
      res.json({ ok: true });
    },
  );

  return router;
}
