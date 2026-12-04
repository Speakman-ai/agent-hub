/**
 * GET /api/local/running-turns: agent turns running in the desktop app's
 * bundled server. Electron main asks before it restarts to install an update.
 */
import { Router } from 'express';
import { isLocalBundledServer } from '../local-mode.js';
import type { LocalRunningTurnsSchema } from './local-running-turns.openapi.js';
import type { z } from '../openapi/registry.js';

export interface LocalRunningTurnsDeps {
  runningSessionIds(): Iterable<string>;
  sessionName(sessionId: string): string | null;
  isLocal?: () => boolean;
}

export default function createLocalRunningTurnsRoutes(deps: LocalRunningTurnsDeps): Router {
  const router = Router();
  const isLocal = deps.isLocal ?? isLocalBundledServer;

  router.get('/api/local/running-turns', (_req, res) => {
    if (!isLocal()) {
      res.status(400).json({
        error: 'Running turns are only listed by the local desktop app.',
        code: 'requires_local_mode',
      });
      return;
    }
    const body: z.infer<typeof LocalRunningTurnsSchema> = {
      turns: [...deps.runningSessionIds()]
        .sort()
        .map((sessionId) => ({ sessionId, name: deps.sessionName(sessionId) })),
    };
    res.json(body);
  });

  return router;
}
