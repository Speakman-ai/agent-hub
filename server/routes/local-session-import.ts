/**
 * The Hub end of Finalize on a desktop app's Local session in a linked
 * project: the session moves here and the Hub finalizes it.
 *
 * The desktop app sends one session (row, roster, transcript) as a transfer
 * bundle whose id is fixed per Local session, so a retry lands on the same
 * Hub session id instead of a copy. It is imported as a session that ran on
 * the caller's machine, then the desktop-run hand-off runs as for any such
 * session: the machine pushes the branch its worktree is on, the Hub checks
 * it out, flips the row to Hub-run and starts Finalize at the session's level.
 * The machine answers the push for the new id from the Local session's
 * worktree (`local-session-handoff.ts`).
 *
 * Any failure before the flip removes what the import wrote, so the session
 * stays only on the desktop and a retry starts clean. After the flip the cards
 * the session's agent created on this board are linked to it.
 *
 * Unlike the whole-project import this needs no Admin role: any project member
 * may move their own session, and it always belongs to the caller.
 */
import { Router, type Request, type Response } from 'express';
import type Database from 'better-sqlite3';
import { v4 as uuidv4 } from 'uuid';
import { getDb } from '../db.js';
import type { AuthenticatedRequest } from '../auth.js';
import {
  TRANSFER_CONTENT_TYPE,
  TransferError,
  forgetImportedSession,
  importProjectBundle,
  localSessionBundleId,
  movedLocalSessionId,
  ndjsonLines,
  transferImportStatus,
} from '../project-transfer.js';
import { startFinalizeRunBackground } from '../finalize/trigger-run.js';
import { defaultFindUserMachine, defaultUserExists } from './project-transfer.js';
import { ensureKanbanCardForSession } from '../finalize/ensure-kanban-card.js';
import {
  desktopHandoffPushTarget,
  runDesktopFinalizeHandoff,
  type DesktopHandoffOptions,
} from '../desktop-runner/finalize-handoff.js';
import { desktopRunnerRegistry, type DesktopRunnerRegistry } from '../desktop-runner/registry.js';
import {
  claimDesktopHandoff,
  desktopHandoffInFlight,
  desktopRunnerTarget,
  releaseDesktopHandoff,
} from '../desktop-runner/session-runner.js';
import type {
  FinalizeRunMode,
  KanbanBoardRow,
  KanbanCardRow,
  RouteDeps,
  SessionRow,
} from '../types.js';

const ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const MAX_CARD_IDS = 200;
const MAX_LINE_BYTES = 64 * 1024 * 1024;
/** Only a session and what belongs to it may ride in a moved-session bundle. */
const SESSION_KINDS: ReadonlySet<string> = new Set([
  'session',
  'session_agent',
  'message',
  'message_event',
]);
const MODES: ReadonlySet<string> = new Set(['full', 'checks', 'review']);

export interface LocalSessionImportOptions {
  db?: () => Database.Database;
  userExists?: (userId: string) => boolean;
  findUserMachine?: typeof defaultFindUserMachine;
  registry?: Pick<DesktopRunnerRegistry, 'getRunner' | 'supports'> &
    Partial<Pick<DesktopRunnerRegistry, 'requestPush' | 'on' | 'off'>>;
  handoff?: typeof runDesktopFinalizeHandoff;
  /** Passed to the hand-off (tests: a fake origin, Finalize and remover). */
  handoffOptions?: Pick<
    DesktopHandoffOptions,
    'originFor' | 'startFinalize' | 'removeWorktree' | 'pushTimeoutMs'
  >;
}

export interface CardRelinkFailure {
  cardId: string;
  reason: string;
}

/**
 * Refuse any line a single-session bundle may not carry, before it is staged:
 * a board, wiki or epic row, a second session, or a session other than the
 * one the request names.
 */
async function* onlyThisSession(
  lines: AsyncIterable<string>,
  bundleId: string,
  localSessionId: string,
): AsyncGenerator<string> {
  let lineNo = 0;
  let sessions = 0;
  for await (const raw of lines) {
    lineNo++;
    const text = raw.trim();
    if (!text) continue;
    let parsed: { type?: unknown; bundleId?: unknown; row?: { id?: unknown } } | null = null;
    try {
      parsed = JSON.parse(text);
    } catch {
      /* the importer reports it with its line number */
    }
    const type = parsed?.type;
    if (type === 'header' || type === 'end') {
      if (parsed?.bundleId !== bundleId) {
        throw new TransferError(`The bundle id must be ${bundleId}.`, 400, lineNo);
      }
    } else if (typeof type === 'string' && !SESSION_KINDS.has(type)) {
      throw new TransferError(`Line ${lineNo} is not part of a session.`, 400, lineNo);
    } else if (type === 'session') {
      sessions++;
      if (sessions > 1 || parsed?.row?.id !== localSessionId) {
        throw new TransferError('The bundle must carry exactly the one session.', 400, lineNo);
      }
    }
    yield raw;
  }
}

/**
 * Link the cards the session's agent created on this board to the moved
 * session. A card already linked elsewhere, someone else's card or one off
 * this board is left alone and reported.
 */
export function relinkCards(
  db: Database.Database,
  deps: Pick<RouteDeps, 'stmts'>,
  args: { projectId: string; sessionId: string; userId: string; cardIds: string[] },
): { relinked: string[]; failed: CardRelinkFailure[] } {
  const board = deps.stmts.getKanbanBoard.get(args.projectId) as KanbanBoardRow | undefined;
  const relinked: string[] = [];
  const failed: CardRelinkFailure[] = [];
  const link = db.prepare(
    "UPDATE kanban_cards SET session_id = ?, updated_at = datetime('now') WHERE id = ? AND (session_id IS NULL OR session_id = ?)",
  );
  for (const cardId of args.cardIds) {
    const card = deps.stmts.getKanbanCard.get(cardId) as KanbanCardRow | undefined;
    if (!card || !board || card.board_id !== board.id) {
      failed.push({ cardId, reason: 'not on this project board' });
      continue;
    }
    if (card.session_id && card.session_id !== args.sessionId) {
      failed.push({ cardId, reason: 'already linked to another session' });
      continue;
    }
    if (card.created_by && card.created_by !== args.userId) {
      failed.push({ cardId, reason: 'created by someone else' });
      continue;
    }
    try {
      const res = link.run(args.sessionId, cardId, args.sessionId);
      if (res.changes === 1) relinked.push(cardId);
      else failed.push({ cardId, reason: 'changed while it was being linked' });
    } catch (err) {
      failed.push({ cardId, reason: err instanceof Error ? err.message : String(err) });
    }
  }
  return { relinked, failed };
}

export function relinkFailureNote(failed: CardRelinkFailure[]): string {
  return [
    'Some cards this session created were not linked to it:',
    ...failed.map((f) => `- \`${f.cardId}\`: ${f.reason}`),
  ].join('\n');
}

/** The branch and commit a moved session's hand-off pushed, from its hand-off note. */
export function pushedOf(
  deps: Pick<RouteDeps, 'stmts'>,
  sessionId: string,
): { branch: string; headSha: string } | null {
  const rows = deps.stmts.getMessages.all(sessionId) as Array<{ metadata?: string | null }>;
  for (let i = rows.length - 1; i >= 0; i--) {
    const raw = rows[i]!.metadata;
    if (!raw || !raw.includes('desktopHandoff')) continue;
    try {
      const h = (JSON.parse(raw) as { desktopHandoff?: { branch?: unknown; headSha?: unknown } })
        .desktopHandoff;
      if (typeof h?.branch === 'string' && typeof h.headSha === 'string') {
        return { branch: h.branch, headSha: h.headSha };
      }
    } catch {
      /* not a hand-off note */
    }
  }
  return null;
}

function postNote(deps: Pick<RouteDeps, 'stmts' | 'broadcast'>, sessionId: string, body: string) {
  const id = uuidv4();
  deps.stmts.addMessage.run(
    id,
    sessionId,
    'system',
    body,
    null,
    null,
    null,
    null,
    null,
    null,
    null,
  );
  const row = deps.stmts.getMessageById.get(id);
  if (row) deps.broadcast({ type: 'message', sessionId, message: row as never });
}

export default function createLocalSessionImportRoutes(
  deps: RouteDeps,
  opts: LocalSessionImportOptions = {},
): Router {
  const router = Router();
  const dbFor = opts.db ?? getDb;
  const registry = opts.registry ?? desktopRunnerRegistry;
  const handoff = opts.handoff ?? runDesktopFinalizeHandoff;

  router.post(
    '/api/projects/:projectId/sessions/import-local',
    async (req: Request, res: Response) => {
      const refuse = (status: number, error: string, message: string) => {
        req.resume();
        return res.status(status).json({ error, message });
      };
      const project = deps.findProject(req.params.projectId as string);
      if (!project) return refuse(404, 'not_found', 'Project not found');
      const areq = req as AuthenticatedRequest;
      const userId = areq.authViaApiKey ? null : (areq.authUserId ?? null);
      if (!userId) {
        return refuse(
          401,
          'auth_required',
          'Sign in to this Hub as the person moving the session.',
        );
      }
      if (!req.is(TRANSFER_CONTENT_TYPE)) {
        return refuse(415, 'bad_content_type', `Send the bundle as ${TRANSFER_CONTENT_TYPE}.`);
      }
      const { localSessionId, runnerMachineId, runnerMachineName, cardIds, mode } = req.query;
      if (typeof localSessionId !== 'string' || !ID_RE.test(localSessionId)) {
        return refuse(
          400,
          'bad_session',
          'localSessionId must be 1-128 characters of [A-Za-z0-9._:-].',
        );
      }
      if (typeof runnerMachineId !== 'string' || !ID_RE.test(runnerMachineId)) {
        return refuse(
          400,
          'bad_machine',
          'runnerMachineId must be 1-128 characters of [A-Za-z0-9._:-].',
        );
      }
      const cards = typeof cardIds === 'string' && cardIds ? [...new Set(cardIds.split(','))] : [];
      if (cards.length > MAX_CARD_IDS || cards.some((id) => !ID_RE.test(id))) {
        return refuse(
          400,
          'bad_cards',
          `cardIds must be up to ${MAX_CARD_IDS} comma-separated ids.`,
        );
      }
      const runMode: FinalizeRunMode =
        typeof mode === 'string' && MODES.has(mode) ? (mode as FinalizeRunMode) : 'full';
      const db = dbFor();
      const bundleId = localSessionBundleId(localSessionId);
      const sessionId = movedLocalSessionId(project.id, localSessionId);
      // Claimed before anything reads or writes the import: a second request
      // for the same session (a retry, a double press) waits its turn and
      // never forgets or hands off a session another request is importing.
      if (!claimDesktopHandoff(sessionId)) {
        return refuse(
          409,
          'handoff_in_progress',
          'This session is already being moved to the Hub.',
        );
      }
      const moveClaimed = async () => {
        const existing = deps.stmts.getSession.get(sessionId) as SessionRow | undefined;
        if (existing && (existing.deleted_at || existing.owner_user_id !== userId)) {
          return refuse(
            409,
            'session_conflict',
            'This session was already moved to the Hub and is no longer yours to move.',
          );
        }

        const ensureFinalizeStarted = async (moved: SessionRow) => {
          if (deps.stmts.getLatestFinalizeRunForSession.get(sessionId)) return;
          const note = (why: string) =>
            postNote(
              deps,
              sessionId,
              `The session is on the Hub, but Finalize did not start: ${why}`,
            );
          try {
            const { card } = ensureKanbanCardForSession(
              { stmts: deps.stmts, broadcast: deps.broadcast, findAgent: deps.findAgent },
              { projectId: project.id, session: moved, createdBy: userId },
            );
            const started = await (
              opts.handoffOptions?.startFinalize ?? startFinalizeRunBackground
            )(deps, {
              project,
              card,
              session: moved,
              triggerSource: 'ui_button',
              triggeredByUserId: userId,
              allowPushedHead: true,
              mode: runMode,
            });
            if (!started.ok && !(started.error === 'ready_to_push' && started.runId)) {
              note(started.message ?? started.error);
            }
          } catch (err) {
            note(err instanceof Error ? err.message : String(err));
          }
        };

        const relinkAndAnswer = (
          alreadyMoved: boolean,
          pushed: { branch: string; headSha: string } | null,
        ) => {
          const { relinked, failed } = relinkCards(db, deps, {
            projectId: project.id,
            sessionId,
            userId,
            cardIds: cards,
          });
          if (relinked.length) deps.broadcast({ type: 'kanban_update', projectId: project.id });
          if (failed.length) postNote(deps, sessionId, relinkFailureNote(failed));
          return res.status(200).json({
            sessionId,
            agentId:
              (deps.stmts.getSession.get(sessionId) as SessionRow | undefined)?.agent_id ?? null,
            alreadyMoved,
            // What the Hub has: the desktop keeps its worktree when it differs.
            branch: pushed?.branch ?? null,
            headSha: pushed?.headSha ?? null,
            relinked,
            relinkFailed: failed,
          });
        };

        // A retry after the Hub already took the session over: answered before
        // the machine checks, which a finished move no longer needs. The flip is
        // committed before Finalize starts, so a Hub that stopped in between
        // left a moved session with no run: start it now (never a second one).
        if (existing && !desktopRunnerTarget(existing)) {
          req.resume();
          await ensureFinalizeStarted(existing);
          return relinkAndAnswer(true, pushedOf(deps, sessionId));
        }

        const machine = (opts.findUserMachine ?? defaultFindUserMachine)(
          db,
          userId,
          runnerMachineId,
        );
        if (!machine) {
          return refuse(
            409,
            'unknown_machine',
            'This Hub does not know that machine as one of your desktop machines. Allow local sessions from this Hub in the desktop app, then retry.',
          );
        }
        const machineName = (
          machine.machineName ||
          (typeof runnerMachineName === 'string' ? runnerMachineName : '') ||
          machine.machineId
        ).slice(0, 255);
        const pushTarget = desktopHandoffPushTarget(project);
        if (!pushTarget) {
          return refuse(
            400,
            'no_git_host',
            'The project is not hosted on this Hub and names no GitHub repo, so there is nowhere to push the branch.',
          );
        }
        if (!registry.getRunner(userId, runnerMachineId)) {
          return refuse(
            409,
            'desktop_runner_offline',
            `${machineName} is not connected to this Hub. Turn on local sessions from this Hub in the desktop app, then try again.`,
          );
        }
        if (!registry.supports(userId, runnerMachineId, 'session-handoff')) {
          return refuse(
            409,
            'desktop_runner_unsupported',
            `The desktop app on ${machineName} is too old to hand sessions off to the Hub. Update it and try again.`,
          );
        }

        // The import applies in chunks and records when it completes: a session
        // row alone does not mean its transcript arrived.
        const imported =
          !!existing && transferImportStatus(db, project.id, bundleId) === 'completed';
        if (imported) {
          // Left by a move that stopped before its hand-off settled: hand off again.
          req.resume();
        } else {
          // A partial import, or a record without its session, is left from a
          // move that stopped: start over from this request's bundle.
          forgetImportedSession(db, project.id, bundleId, sessionId);
          try {
            const result = await importProjectBundle(
              {
                db,
                project,
                importingUserId: userId,
                userExists: opts.userExists ?? defaultUserExists,
                runnerMachine: { machineId: runnerMachineId, machineName },
              },
              onlyThisSession(ndjsonLines(req, MAX_LINE_BYTES), bundleId, localSessionId),
            );
            if (result.status !== 'completed') {
              forgetImportedSession(db, project.id, bundleId, sessionId);
              return refuse(
                400,
                'incomplete_bundle',
                'The session bundle was cut short. Try again.',
              );
            }
          } catch (err) {
            forgetImportedSession(db, project.id, bundleId, sessionId);
            if (err instanceof TransferError) return refuse(err.status, 'bad_bundle', err.message);
            console.error(`[local-session-import] import into ${project.id} failed:`, err);
            return refuse(500, 'import_failed', 'The Hub could not import the session.');
          }
        }

        const session = deps.stmts.getSession.get(sessionId) as SessionRow | undefined;
        const target = desktopRunnerTarget(session);
        if (!session || !target || target.machineId !== runnerMachineId) {
          if (session) forgetImportedSession(db, project.id, bundleId, sessionId);
          return refuse(
            400,
            'not_movable',
            "The session's agent cannot run on a desktop machine on this Hub, so the session cannot move here.",
          );
        }
        let createdCardId: string | null = null;
        let pushed: { branch: string; headSha: string } | null = null;
        try {
          const { card, created } = ensureKanbanCardForSession(
            { stmts: deps.stmts, broadcast: deps.broadcast, findAgent: deps.findAgent },
            { projectId: project.id, session, createdBy: userId },
          );
          if (created) createdCardId = card.id;
          const outcome = await handoff(
            deps,
            { project, card, session, userId, target, pushTarget },
            {
              ...opts.handoffOptions,
              registry: registry as never,
              mode: runMode,
              triggerSource: 'ui_button',
              // The desktop removes the Local session's worktree once it hears back.
              queueCleanup: () => null,
            },
          );
          if (outcome.moved) pushed = { branch: outcome.branch, headSha: outcome.headSha };
          if (!outcome.moved) {
            if (createdCardId) deps.stmts.deleteKanbanCard.run(createdCardId);
            forgetImportedSession(db, project.id, bundleId, sessionId);
            deps.broadcast({ type: 'kanban_update', projectId: project.id });
            return res.status(409).json({ error: 'handoff_failed', message: outcome.message });
          }
        } catch (err) {
          if (createdCardId) deps.stmts.deleteKanbanCard.run(createdCardId);
          forgetImportedSession(db, project.id, bundleId, sessionId);
          const message = err instanceof Error ? err.message : String(err);
          return res.status(500).json({ error: 'handoff_failed', message });
        }
        deps.broadcast({
          type: 'projects_updated',
          reason: 'local-session-import',
          projectId: project.id,
        });
        return relinkAndAnswer(false, pushed);
      };
      try {
        return await moveClaimed();
      } finally {
        releaseDesktopHandoff(sessionId);
      }
    },
  );

  /**
   * Where a Local session's move stands on this Hub, read in one step from
   * the move's claim, the import record and the session row. The desktop
   * lets a session whose move it could not confirm take turns again only on
   * `none`: a missing row alone does not show a move was undone, since the
   * claim and the staged import come before the row.
   */
  router.get(
    '/api/projects/:projectId/sessions/import-local/:localSessionId',
    (req: Request, res: Response) => {
      const project = deps.findProject(req.params.projectId as string);
      if (!project)
        return res.status(404).json({ error: 'not_found', message: 'Project not found' });
      const areq = req as AuthenticatedRequest;
      if (areq.authViaApiKey || !areq.authUserId) {
        return res
          .status(401)
          .json({ error: 'auth_required', message: 'Sign in to this Hub as the session owner.' });
      }
      const localSessionId = req.params.localSessionId as string;
      if (!ID_RE.test(localSessionId)) {
        return res.status(400).json({ error: 'bad_session', message: 'Bad localSessionId.' });
      }
      return res.json(localMoveState(dbFor(), deps, project.id, localSessionId, areq.authUserId));
    },
  );

  return router;
}

export type LocalMoveState = 'none' | 'in_progress' | 'unsettled' | 'moved' | 'other_owner';

/** Where a Local session's move stands here; see the status route. */
export function localMoveState(
  db: Database.Database,
  deps: Pick<RouteDeps, 'stmts'>,
  projectId: string,
  localSessionId: string,
  userId: string,
): { sessionId: string; state: LocalMoveState } {
  const sessionId = movedLocalSessionId(projectId, localSessionId);
  const state = ((): LocalMoveState => {
    if (desktopHandoffInFlight(sessionId)) return 'in_progress';
    const row = deps.stmts.getSession.get(sessionId) as SessionRow | undefined;
    if (row && (row.deleted_at || row.owner_user_id !== userId)) return 'other_owner';
    if (row && !desktopRunnerTarget(row)) return 'moved';
    if (row || transferImportStatus(db, projectId, localSessionBundleId(localSessionId))) {
      return 'unsettled';
    }
    return 'none';
  })();
  return { sessionId, state };
}
