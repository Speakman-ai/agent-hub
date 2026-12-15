/**
 * /api/local/remote-hubs: the remote Hubs this desktop install can call as
 * the user. Local mode only; the keys live in Electron main (see
 * `server/remote-hubs.ts`) and no response ever carries one.
 */
import { Router, type Request, type Response } from 'express';
import { isLocalBundledServer } from '../local-mode.js';
import { isAgentCaller } from './approvals.js';
import {
  getRemoteHubBridge,
  remoteHubFetch,
  RemoteHubBridgeError,
  type RemoteHub,
  type RemoteRevokeOutcome,
  type ReuseCandidate,
} from '../remote-hubs.js';
import { AddRemoteHubBody, SetRemoteHubRunnerBody } from './local-remote-hubs.openapi.js';
import {
  dropHubProjects,
  syncHubProjects,
  type HubProjectSyncDeps,
  type HubProjectSyncResult,
} from '../hub-project-sync.js';
import { ProjectLinkError } from '../remote-project-link.js';

const STATUS_BY_CODE: Record<string, number> = {
  invalid_url: 400,
  invalid_request: 400,
  not_personal_key: 400,
  no_reusable_sign_in: 400,
  // Not 401: the web client treats a 401 from its own server as a dead session.
  signed_out: 422,
  unknown_hub: 404,
  // Another add, re-verify or remove on the same Hub is still running, or
  // its sign-in window is already open.
  busy: 409,
  // The person closed the sign-in window without signing in.
  cancelled: 400,
  unreachable: 502,
  mint_failed: 502,
  keystore_unavailable: 503,
  unavailable: 503,
  timeout: 504,
};

function sendBridgeError(res: Response, err: unknown) {
  if (err instanceof RemoteHubBridgeError) {
    res.status(STATUS_BY_CODE[err.code] ?? 500).json({ error: err.message, code: err.code });
    return;
  }
  res.status(500).json({ error: 'Remote Hub request failed', code: 'internal' });
}

export interface LocalRemoteHubsDeps {
  broadcast?: (data: Record<string, unknown>) => void;
  /** A Hub's key changed: let the gateway retry a signed-out Hub right away. */
  onKeyChanged?: () => void;
  /** Keeps the local project list in step with each signed-in Hub. */
  hubProjects?: HubProjectSyncDeps;
}

/** What main returns for an add: the stored Hub and the fate of a key it replaced. */
interface AddResult {
  hub: RemoteHub;
  replacedKeyRevoke: RemoteRevokeOutcome;
}

export default function createLocalRemoteHubsRoutes(deps: LocalRemoteHubsDeps = {}): Router {
  const router = Router();

  function guard(req: Request, res: Response): boolean {
    if (!isLocalBundledServer()) {
      res.status(400).json({
        error: 'Remote Hubs are only available on the local desktop app.',
        code: 'remote_hubs_require_local_mode',
      });
      return false;
    }
    if (isAgentCaller(req)) {
      res.status(403).json({
        error: 'Remote Hub sign-in is managed by a person, not an agent.',
        code: 'agent_caller',
      });
      return false;
    }
    return true;
  }

  function requireBridge(res: Response): boolean {
    if (getRemoteHubBridge().available()) return true;
    res.status(503).json({
      error: 'Remote Hubs need the Agent Hub desktop app.',
      code: 'unavailable',
    });
    return false;
  }

  const changed = () => deps.broadcast?.({ type: 'remote_hubs_updated' });

  /** Bring a Hub's projects in after a sign-in, without holding up the answer. */
  function syncInBackground(hubId: string) {
    if (!deps.hubProjects) return;
    syncHubProjects(deps.hubProjects, hubId).catch((err) => {
      console.warn(
        `[hub-project-sync] ${hubId}: ${err instanceof Error ? err.message : String(err)}`,
      );
    });
  }

  router.get('/api/local/remote-hubs', async (req: Request, res: Response) => {
    if (!guard(req, res)) return;
    const bridge = getRemoteHubBridge();
    if (!bridge.available()) {
      res.json({ available: false, hubs: [], reuseCandidates: [] });
      return;
    }
    try {
      const [hubs, reuseCandidates] = await Promise.all([
        bridge.request<RemoteHub[]>('list'),
        bridge.request<ReuseCandidate[]>('candidates'),
      ]);
      res.json({ available: true, hubs, reuseCandidates });
    } catch (err) {
      sendBridgeError(res, err);
    }
  });

  router.post('/api/local/remote-hubs', async (req: Request, res: Response) => {
    if (!guard(req, res) || !requireBridge(res)) return;
    const parsed = AddRemoteHubBody.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({
        error: parsed.error.issues[0]?.message ?? 'Invalid body',
        code: 'invalid_request',
      });
      return;
    }
    const body = parsed.data;
    try {
      const bridge = getRemoteHubBridge();
      const result =
        body.source === 'manual'
          ? await bridge.request<AddResult>('addManual', {
              url: body.url,
              apiKey: body.apiKey,
              label: body.label,
            })
          : await bridge.request<AddResult>(body.source === 'login' ? 'addLogin' : 'addReuse', {
              url: body.url,
              label: body.label,
            });
      changed();
      try {
        deps.onKeyChanged?.();
      } catch {}
      // Waited for, so the caller gets what the sign-in brought in. A failed
      // sync does not undo the sign-in; the caller can retry the sync.
      let sync: HubProjectSyncResult | null = null;
      if (deps.hubProjects && result.hub.status !== 'signed_out') {
        sync = await syncHubProjects(deps.hubProjects, result.hub.id).catch((err) => {
          console.warn(
            `[hub-project-sync] ${result.hub.id}: ${err instanceof Error ? err.message : String(err)}`,
          );
          return null;
        });
      }
      res.status(201).json({ hub: result.hub, replacedKeyRevoke: result.replacedKeyRevoke, sync });
    } catch (err) {
      sendBridgeError(res, err);
    }
  });

  router.post('/api/local/remote-hubs/:hubId/verify', async (req: Request, res: Response) => {
    if (!guard(req, res) || !requireBridge(res)) return;
    try {
      const hub = await getRemoteHubBridge().request<RemoteHub>('verify', {
        id: req.params.hubId,
      });
      changed();
      if (hub.status !== 'signed_out') syncInBackground(hub.id);
      res.json({ hub });
    } catch (err) {
      sendBridgeError(res, err);
    }
  });

  // Every project the person can see on the Hub becomes a project of this
  // app, with no folder until one is linked in project settings.
  router.post('/api/local/remote-hubs/:hubId/sync', async (req: Request, res: Response) => {
    if (!guard(req, res) || !requireBridge(res)) return;
    if (!deps.hubProjects) {
      res.status(503).json({ error: 'Hub project sync is not available.', code: 'unavailable' });
      return;
    }
    try {
      res.json(await syncHubProjects(deps.hubProjects, String(req.params.hubId)));
    } catch (err) {
      if (err instanceof ProjectLinkError) {
        res.status(err.status).json({ error: err.message, code: err.code });
        return;
      }
      sendBridgeError(res, err);
    }
  });

  // Projects the user can see on a remote Hub, read with the stored key. A
  // revoked key marks the Hub signed out here, on use.
  router.get('/api/local/remote-hubs/:hubId/projects', async (req: Request, res: Response) => {
    if (!guard(req, res) || !requireBridge(res)) return;
    try {
      const hubs = await getRemoteHubBridge().request<RemoteHub[]>('list');
      const hub = hubs.find((h) => h.id === req.params.hubId);
      if (!hub) {
        res.status(404).json({ error: 'No remote Hub with that id.', code: 'unknown_hub' });
        return;
      }
      const remote = await remoteHubFetch(hub.url, '/api/projects', {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(15_000),
      });
      if (remote.status === 401 || remote.status === 403) {
        res.status(422).json({
          error: `The Hub rejected the saved key (HTTP ${remote.status}).`,
          code: 'signed_out',
        });
        return;
      }
      if (!remote.ok) {
        res
          .status(502)
          .json({ error: `The Hub answered HTTP ${remote.status}.`, code: 'unreachable' });
        return;
      }
      const body = (await remote.json().catch(() => undefined)) as unknown;
      // A body that is not a project list (truncated, an HTML error page) is
      // not "no projects": callers must be able to tell the two apart.
      if (!Array.isArray(body)) {
        res
          .status(502)
          .json({ error: 'The Hub did not answer with a project list.', code: 'unreachable' });
        return;
      }
      const projects = body
        .filter(
          (p): p is { id: string; name?: unknown; agents?: unknown } =>
            !!p && typeof (p as { id?: unknown }).id === 'string',
        )
        .map((p) => ({
          id: p.id,
          name: typeof p.name === 'string' ? p.name : p.id,
          agentIds: (Array.isArray(p.agents) ? p.agents : [])
            .map((a) => (a as { id?: unknown } | null)?.id)
            .filter((id): id is string => typeof id === 'string'),
        }));
      res.json({ projects });
    } catch (err) {
      if (err instanceof RemoteHubBridgeError) {
        sendBridgeError(res, err);
        return;
      }
      res
        .status(502)
        .json({ error: (err as Error)?.message || 'network error', code: 'unreachable' });
    }
  });

  // Per-machine opt-in for running this Hub's desktop sessions here. Main
  // opens or closes the runner connection to the Hub when it changes.
  router.put('/api/local/remote-hubs/:hubId/runner', async (req: Request, res: Response) => {
    if (!guard(req, res) || !requireBridge(res)) return;
    const parsed = SetRemoteHubRunnerBody.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({
        error:
          'allowed or automatedTurns must be true or false, workerSessionCap a number or null, and reviewerEngine a review engine or null',
        code: 'invalid_request',
      });
      return;
    }
    try {
      const hub = await getRemoteHubBridge().request<RemoteHub>('setRunnerAllowed', {
        id: req.params.hubId,
        ...(parsed.data.allowed !== undefined ? { allowed: parsed.data.allowed } : {}),
        ...(parsed.data.automatedTurns !== undefined
          ? { automatedTurns: parsed.data.automatedTurns }
          : {}),
        ...(parsed.data.workerSessionCap !== undefined
          ? { workerSessionCap: parsed.data.workerSessionCap }
          : {}),
        ...(parsed.data.reviewerEngine !== undefined
          ? { reviewerEngine: parsed.data.reviewerEngine }
          : {}),
      });
      changed();
      res.json({ hub });
    } catch (err) {
      sendBridgeError(res, err);
    }
  });

  router.delete('/api/local/remote-hubs/:hubId', async (req: Request, res: Response) => {
    if (!guard(req, res) || !requireBridge(res)) return;
    try {
      const result = await getRemoteHubBridge().request<{
        hub: RemoteHub;
        remoteRevoke: RemoteRevokeOutcome;
      }>('remove', { id: req.params.hubId });
      changed();
      if (deps.hubProjects) {
        await dropHubProjects(deps.hubProjects, result.hub).catch((err) => {
          console.warn(
            `[hub-project-sync] drop ${result.hub.url}: ${err instanceof Error ? err.message : String(err)}`,
          );
        });
      }
      res.json({ ok: true, remoteRevoke: result.remoteRevoke });
    } catch (err) {
      sendBridgeError(res, err);
    }
  });

  return router;
}
