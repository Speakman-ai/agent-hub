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

export default function createChromeExtensionRoutes(
  deps: { registry?: ChromeExtensionRegistry } = {},
): Router {
  const registry = deps.registry ?? chromeExtensionRegistry;
  const router = Router();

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
