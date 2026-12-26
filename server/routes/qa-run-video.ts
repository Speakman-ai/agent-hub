/**
 * The video of a QA run (`/api/projects/:projectId/qa/runs/:runId/video`) and
 * its files. The project visibility gate is mounted in front of it.
 */
import { Router, type Request, type Response } from 'express';
import {
  ArtifactStoreUnavailableError,
  getArtifactStoreForLocation,
} from '../artifacts/artifact-store.js';
import { sendStoredObject } from '../artifacts/send-stored-object.js';
import type { AuthenticatedRequest } from '../auth.js';
import { getAuthRecord } from '../auth-store.js';
import { currentDbHandle, type DbHandle } from '../db.js';
import type { PairedRequest } from '../local-network.js';
import {
  mintPairedQaVideoTicket,
  mintQaVideoTicket,
  QA_VIDEO_TICKET_TTL_MS,
} from '../qa-run-video-ticket.js';
import { listVideoParts, readVideoRow, viewQaRunVideo } from '../qa-run-video-store.js';
import { userCanReadSession, userOwnsSession } from '../session-ownership.js';
import type { QaRunRow, RouteDeps } from '../types.js';
import { getUserById } from '../users-store.js';
import './qa-run-video.openapi.js';

const BASE = '/api/projects/:projectId/qa/runs/:runId/video';

/** The rule for the run's screenshots, over each of the routes that serve them. */
function mayRead(req: Request, org: DbHandle, run: QaRunRow, planKind: string): boolean {
  const caller = req as AuthenticatedRequest;
  if (planKind === 'readiness') return true;
  if (run.session_id && userOwnsSession(caller, run.session_id)) return true;
  if (!run.finalize_environment_id) return false;
  const tested = org.db
    .prepare(
      `SELECT f.session_id FROM finalize_qa_environments e JOIN finalize_runs f ON f.id = e.run_id
        WHERE e.id = ?`,
    )
    .get(run.finalize_environment_id) as { session_id: string | null } | undefined;
  return !!tested?.session_id && userCanReadSession(caller, tested.session_id);
}

export default function createQaRunVideoRoutes(
  deps: Pick<RouteDeps, 'findProject' | 'config'>,
): Router {
  const router = Router();

  const load = (req: Request, res: Response): { org: DbHandle; run: QaRunRow } | null => {
    const org = currentDbHandle();
    const { projectId, runId } = req.params as Record<string, string>;
    const run = org.stmts.getQaRun.get(runId);
    const plan = run && org.stmts.getQaPlan.get(run.plan_id);
    if (
      !run ||
      !deps.findProject(projectId) ||
      plan?.project_id !== projectId ||
      !mayRead(req, org, run, plan.kind)
    ) {
      res.status(404).json({ error: 'QA run not found' });
      return null;
    }
    return { org, run };
  };

  const ticketFor = (req: Request, runId: string): string | null => {
    const { authUserId: userId, authLocalOrgBypass } = req as AuthenticatedRequest;
    // A desktop app admits everyone to everything. A ticket would narrow that
    // to one user, who does not own sessions that have no owner. Only a paired
    // device needs one, to get past the pairing check.
    if (authLocalOrgBypass) {
      const { localPairingHash } = req as PairedRequest;
      return localPairingHash ? mintPairedQaVideoTicket(localPairingHash, runId) : null;
    }
    const secret = getAuthRecord()?.jwtSecret;
    const user = secret && userId ? getUserById(userId) : null;
    if (!secret || !user) return null;
    return mintQaVideoTicket(
      secret,
      { id: user.id, username: user.username, credentialVersion: user.credential_version ?? 0 },
      runId,
    );
  };

  router.get(BASE, (req, res) => {
    const found = load(req, res);
    if (!found) return;
    const { org, run } = found;
    const ticket = ticketFor(req, run.id);
    const query = ticket ? `?ticket=${encodeURIComponent(ticket)}` : '';
    const base = `/api/projects/${encodeURIComponent(req.params.projectId)}/qa/runs/${encodeURIComponent(run.id)}/video`;
    res.setHeader('Cache-Control', 'no-store');
    res.json(
      viewQaRunVideo(org, run, {
        retentionDays: deps.config.qaVideoRetentionDays,
        partUrl: (index) => `${base}/parts/${index}${query}`,
        urlsExpireAt: ticket ? Date.now() + QA_VIDEO_TICKET_TTL_MS : null,
      }),
    );
  });

  router.get(`${BASE}/parts/:index`, async (req, res) => {
    const found = load(req, res);
    if (!found) return;
    const { org, run } = found;
    if (readVideoRow(org, run.id)?.expired_at) {
      return void res.status(410).json({ error: 'The video has expired' });
    }
    const part = listVideoParts(org, run.id).find((p) => String(p.idx) === req.params.index);
    if (part?.status !== 'stored') return void res.status(404).json({ error: 'Video not found' });
    try {
      const store = getArtifactStoreForLocation(
        { ...part, storage_kind: part.storage_kind! },
        deps.config,
      );
      res.setHeader('Content-Type', 'video/webm');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      // The file never changes, but who may read it can.
      res.setHeader('Cache-Control', 'private, max-age=3600');
      await sendStoredObject(req, res, {
        store,
        key: part.storage_key!,
        size: part.size,
        etag: `${run.id}-${part.idx}`,
      });
    } catch (err) {
      if (res.headersSent) return void res.destroy();
      res.removeHeader('Cache-Control');
      res.removeHeader('Content-Type');
      if (err instanceof ArtifactStoreUnavailableError) {
        return void res.status(503).json({ error: err.message });
      }
      console.error(`[qa-video] reading ${run.id}/${part.idx} failed:`, err);
      res.status(500).json({ error: 'Failed to read the video' });
    }
  });

  return router;
}
