/**
 * Script browser: the Chromium the agent's own Playwright scripts connect to
 * so the human can watch them in the Agent browser pane (see
 * `script-browser.ts`). The bundled `script-browser.sh` wrapper calls this
 * and prints the DevTools address.
 *
 * Owner-only like the other session routes (the agent's `x-api-key` counts
 * as owner). Refused when the agent's browser tools are off, so turning them
 * off keeps the Hub from starting Chromium for that agent.
 */
import { Router, type Request, type Response } from 'express';
import type { AuthenticatedRequest } from '../auth.js';
import { effectiveBrowserToolsEnabled } from '../browser-agent-settings.js';
import { userOwnsSession } from '../session-ownership.js';
import { ensureScriptBrowser, type ScriptBrowserDeps } from '../script-browser.js';
import type { RouteDeps, SessionRow } from '../types.js';

export interface ScriptBrowserRouteDeps extends Pick<
  RouteDeps,
  'stmts' | 'broadcast' | 'findAgent'
> {
  scriptBrowserDeps?: ScriptBrowserDeps;
}

export default function createScriptBrowserRoutes(deps: ScriptBrowserRouteDeps): Router {
  const router = Router();

  router.post('/api/sessions/:sessionId/script-browser', async (req: Request, res: Response) => {
    const sessionId = req.params.sessionId as string;
    const session = userOwnsSession(req as AuthenticatedRequest, sessionId)
      ? (deps.stmts.getSession.get(sessionId) as SessionRow | undefined)
      : undefined;
    if (!session || session.deleted_at) {
      res.status(404).json({ error: 'Session not found' });
      return;
    }
    const lookup = deps.findAgent(session.agent_id);
    if (lookup && !effectiveBrowserToolsEnabled(lookup.agent, lookup.project)) {
      res.status(403).json({ error: 'Browser tools are off for this agent' });
      return;
    }
    try {
      const handle = await ensureScriptBrowser(session.id, deps.scriptBrowserDeps);
      if (handle.started) {
        deps.broadcast({ type: 'script_browser_started', sessionId: session.id });
      }
      res.json(handle);
    } catch (err) {
      res.status(503).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  return router;
}
