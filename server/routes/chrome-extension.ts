/**
 * REST view of the caller's Chrome browsers connected through the Agent Hub
 * extension. The extension's socket is `/api/chrome-extension/ws`
 * (chrome-extension/websocket.ts).
 */
import { Router, type Request, type Response } from 'express';
import type { AuthenticatedRequest } from '../auth.js';
import {
  chromeExtensionRegistry,
  type ChromeExtensionRegistry,
} from '../chrome-extension/registry.js';
import {
  getPendingChromeConnect,
  settleChromeConnect,
  wireRequest,
} from '../chrome-extension/chrome-connect-handoff.js';
import type { ChromeConnectStateWire } from '../../shared/utils/chromeConnect.js';

export default function createChromeExtensionRoutes(
  deps: {
    registry?: ChromeExtensionRegistry;
    /** Owner of a session; only the owner sees or cancels its Connect your Chrome card. */
    ownerOf?: (sessionId: string) => string | null;
    hubUrl?: () => string | null;
  } = {},
): Router {
  const registry = deps.registry ?? chromeExtensionRegistry;
  const router = Router();

  /** The caller, when they own the session; otherwise the response is sent. */
  const ownerCaller = (req: Request, res: Response): string | null => {
    const userId = (req as AuthenticatedRequest).authUserId;
    if (!userId) {
      res.status(401).json({ error: 'A signed-in user is required to connect a Chrome.' });
      return null;
    }
    const sessionId = String(req.params.sessionId ?? '');
    if (!deps.ownerOf || deps.ownerOf(sessionId) !== userId) {
      res.status(404).json({ error: 'Session not found.' });
      return null;
    }
    return userId;
  };

  router.get('/api/sessions/:sessionId/chrome-connect', (req: Request, res: Response) => {
    const userId = ownerCaller(req, res);
    if (!userId) return;
    const pending = getPendingChromeConnect(String(req.params.sessionId));
    const body: ChromeConnectStateWire = {
      request: pending && pending.ownerUserId === userId ? wireRequest(pending) : null,
      connected: registry.isConnected(userId),
      hubUrl: deps.hubUrl?.()?.trim() || null,
    };
    res.json(body);
  });

  router.post('/api/sessions/:sessionId/chrome-connect/cancel', (req: Request, res: Response) => {
    const userId = ownerCaller(req, res);
    if (!userId) return;
    const sessionId = String(req.params.sessionId);
    const requestId = typeof req.body?.requestId === 'string' ? req.body.requestId : '';
    if (!requestId) {
      res.status(400).json({ error: 'requestId is required.' });
      return;
    }
    const pending = getPendingChromeConnect(sessionId);
    const ok =
      !!pending &&
      pending.ownerUserId === userId &&
      settleChromeConnect(sessionId, { outcome: 'cancelled' }, requestId);
    if (!ok) {
      res.status(409).json({ error: 'Nothing is waiting for your Chrome in this session.' });
      return;
    }
    res.json({ ok: true });
  });

  router.get('/api/chrome-extension/status', (req: Request, res: Response) => {
    const userId = (req as AuthenticatedRequest).authUserId;
    if (!userId) {
      res.status(401).json({ error: 'A signed-in user is required to see connected browsers.' });
      return;
    }
    const browsers = registry
      .browsersOf(userId)
      .map(({ browserName, extensionVersion, connectedAt }) => ({
        browserName,
        extensionVersion,
        connectedAt: new Date(connectedAt).toISOString(),
      }));
    res.json({ connected: browsers.length > 0, browsers });
  });

  return router;
}
