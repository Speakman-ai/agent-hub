/**
 * Project transfer endpoints: stream a project's bundle out, and apply one to
 * an existing project. Owner/Admin only. Format and import rules live in
 * server/project-transfer.ts.
 */
import type { EventEmitter } from 'node:events';
import { Router, type Request, type Response } from 'express';
import type Database from 'better-sqlite3';
import { getDb } from '../db.js';
import { requireRole } from '../roles.js';
import { resolveActingUserId } from '../acting-user.js';
import { getUserById } from '../users-store.js';
import { getMembershipRole } from '../memberships-store.js';
import { getActiveOrgId } from '../orgs.js';
import {
  TRANSFER_CONTENT_TYPE,
  TransferError,
  errorSummary,
  exportProjectBundle,
  importProjectBundle,
  ndjsonLines,
} from '../project-transfer.js';
import { desktopRunnerRegistry } from '../desktop-runner/registry.js';
import {
  redactForeignMachines,
  sessionScope,
  type SessionScope,
} from '../desktop-runner/machine-privacy.js';
import { isLocalBundledServer, type AuthenticatedRequest } from '../auth.js';
import type { BroadcastFn, Project } from '../types.js';

/** Bundle lines that belong to the session line before them. */
const SESSION_LINE_TYPES: ReadonlySet<string> = new Set([
  'session',
  'session_agent',
  'message',
  'message_event',
]);

/** A single bundle line above this is refused rather than buffered. */
const MAX_LINE_BYTES = 64 * 1024 * 1024;

export interface ProjectTransferRouteDeps {
  findProject: (projectId: string) => Project | null;
  broadcast: BroadcastFn;
  /** Defaults to the active org's database, read once per request. */
  db?: () => Database.Database;
  /** Defaults to: the user exists and belongs to the active org. */
  userExists?: (userId: string) => boolean;
  /** Longest bundle line accepted, in UTF-8 bytes. */
  maxLineBytes?: number;
  /**
   * The user's desktop machine with this id, or null when it is not theirs.
   * Defaults to: connected to this Hub now, or the user ran sessions on it here.
   */
  findUserMachine?: (
    db: Database.Database,
    userId: string,
    machineId: string,
  ) => { machineId: string; machineName: string | null } | null;
}

const MACHINE_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;

export function defaultFindUserMachine(
  db: Database.Database,
  userId: string,
  machineId: string,
): { machineId: string; machineName: string | null } | null {
  const runner = desktopRunnerRegistry.getRunner(userId, machineId);
  if (runner) return { machineId: runner.machineId, machineName: runner.machineName };
  const seen = db
    .prepare(
      `SELECT MAX(runner_machine_name) AS name FROM sessions
        WHERE runner_kind = 'desktop' AND runner_machine_id = ? AND owner_user_id = ?
        HAVING COUNT(*) > 0`,
    )
    .get(machineId, userId) as { name: string | null } | undefined;
  return seen ? { machineId, machineName: seen.name } : null;
}

export function defaultUserExists(userId: string): boolean {
  try {
    if (!getUserById(userId)) return false;
    return getMembershipRole(userId, getActiveOrgId()) !== null;
  } catch {
    return false;
  }
}

/**
 * Resolves on the stream's next `drain` or `close`, removing both listeners
 * whichever fires, so repeated backpressure waits do not pile up listeners.
 */
export function waitForDrainOrClose(stream: EventEmitter): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      stream.off('drain', done);
      stream.off('close', done);
      resolve();
    };
    stream.on('drain', done);
    stream.on('close', done);
  });
}

export default function createProjectTransferRoutes(deps: ProjectTransferRouteDeps): Router {
  const router = Router();
  const dbFor = deps.db ?? getDb;
  const userExists = deps.userExists ?? defaultUserExists;

  router.get(
    '/api/projects/:projectId/transfer/export',
    requireRole('Admin'),
    async (req: Request, res: Response) => {
      const project = deps.findProject(req.params.projectId as string);
      if (!project) return res.status(404).json({ error: 'Project not found' });
      const rawBundleId = req.query.bundleId;
      if (
        rawBundleId !== undefined &&
        (typeof rawBundleId !== 'string' || !/^[A-Za-z0-9._:-]{1,200}$/.test(rawBundleId))
      ) {
        return res
          .status(400)
          .json({ error: 'bundleId must be 1-200 characters of [A-Za-z0-9._:-].' });
      }
      // Pin the org's handle: the active org may change while the stream drains.
      const db = dbFor();
      let closed = false;
      res.on('close', () => {
        closed = true;
      });
      const lines = exportProjectBundle({
        db,
        project,
        bundleId: typeof rawBundleId === 'string' ? rawBundleId : undefined,
      });
      res.status(200);
      res.setHeader('Content-Type', `${TRANSFER_CONTENT_TYPE}; charset=utf-8`);
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="${project.id.replace(/[^A-Za-z0-9._-]/g, '-')}-transfer.ndjson"`,
      );
      // The bundle goes to one person: another person's desktop machine is
      // withheld as in every other response (machine-privacy.ts). Sessions are
      // followed by their agents, messages and message events, which are
      // judged by that session.
      const viewer = (req as AuthenticatedRequest).authUserId ?? null;
      const redact = viewer && !isLocalBundledServer();
      let session: SessionScope | null = null;
      const forViewer = (line: { type: string; row?: Record<string, unknown> }) => {
        if (!redact) return line;
        if (line.type === 'session') session = sessionScope(String(line.row?.id ?? ''), db);
        const scoped = SESSION_LINE_TYPES.has(line.type);
        return redactForeignMachines(line, viewer, scoped ? { db, scope: session } : { db });
      };
      try {
        for (const line of lines) {
          if (closed) return;
          if (!res.write(`${JSON.stringify(forViewer(line))}\n`)) {
            await waitForDrainOrClose(res);
          }
        }
        res.end();
      } catch (err) {
        console.error(`[project-transfer] export of ${project.id} failed:`, err);
        // Headers are gone; no end line tells the importer the bundle is cut short.
        if (!res.headersSent) {
          res.status(500).json({ error: 'Export failed' });
        } else {
          res.write(`${JSON.stringify({ type: 'error', error: 'Export failed' })}\n`);
          res.end();
        }
      }
    },
  );

  router.post(
    '/api/projects/:projectId/transfer/import',
    requireRole('Admin'),
    async (req: Request, res: Response) => {
      const project = deps.findProject(req.params.projectId as string);
      if (!project) return res.status(404).json({ error: 'Project not found' });
      if (!req.is(TRANSFER_CONTENT_TYPE)) {
        return res.status(415).json({
          error: `Send the bundle as ${TRANSFER_CONTENT_TYPE}, one JSON object per line.`,
        });
      }
      const db = dbFor();
      const importingUserId = resolveActingUserId(req, null);
      // Sessions uploaded from a desktop app list under Local for the machine
      // they ran on, which must be one of the caller's own runners.
      let runnerMachine: { machineId: string; machineName: string } | null = null;
      const rawMachineId = req.query.runnerMachineId;
      if (rawMachineId !== undefined) {
        if (typeof rawMachineId !== 'string' || !MACHINE_ID_RE.test(rawMachineId)) {
          req.resume();
          return res
            .status(400)
            .json({ error: 'runnerMachineId must be 1-128 characters of [A-Za-z0-9._:-].' });
        }
        const machine = importingUserId
          ? (deps.findUserMachine ?? defaultFindUserMachine)(db, importingUserId, rawMachineId)
          : null;
        if (!machine) {
          req.resume();
          return res.status(409).json({
            error:
              'This Hub does not know that machine as one of your desktop machines. Allow local sessions from this Hub in the desktop app, then retry.',
          });
        }
        const sentName =
          typeof req.query.runnerMachineName === 'string' ? req.query.runnerMachineName : '';
        runnerMachine = {
          machineId: machine.machineId,
          machineName: (machine.machineName || sentName || machine.machineId).slice(0, 255),
        };
      }
      try {
        const result = await importProjectBundle(
          {
            db,
            project,
            importingUserId,
            userExists,
            runnerMachine,
          },
          ndjsonLines(req, deps.maxLineBytes ?? MAX_LINE_BYTES),
        );
        if (result.status !== 'already_imported') {
          try {
            deps.broadcast({ type: 'kanban_update', projectId: project.id });
            deps.broadcast({
              type: 'projects_updated',
              reason: 'project-transfer-import',
              projectId: project.id,
            });
          } catch {
            /* best-effort */
          }
        } else {
          req.resume();
        }
        res.status(result.status === 'in_progress' ? 202 : 200).json(result);
      } catch (err) {
        req.resume();
        if (err instanceof TransferError) {
          return res.status(err.status).json({
            error: err.message,
            ...(err.line ? { line: err.line } : {}),
            ...(err.position ? { position: err.position } : {}),
          });
        }
        console.error(`[project-transfer] import into ${project.id} failed:`, err);
        // The desktop app shows this in the project's transfer error, and only
        // the Hub's own log holds more: send the cause, minus server paths.
        const cause = errorSummary(err).replace(/(?:\/[\w.@~-]+){2,}/g, '<path>');
        res.status(500).json({ error: `Import failed: ${cause}`, code: 'import_failed' });
      }
    },
  );

  return router;
}
