/**
 * GET /api/desktop/runtime: which DesktopRuntime backend this host uses for
 * agent desktops, and why.
 */
import { Router } from 'express';
import config from '../config.js';
import { describeDesktopRuntimeSelection } from '../desktop/desktop-runtime-selection.js';
import { DESKTOP_SCREEN, type DesktopRuntimeMode } from '../desktop/desktop-runtime.js';

export interface DesktopRuntimeRouteDeps {
  configured?: () => DesktopRuntimeMode;
  finalizeRunnerBackend?: () => string | null | undefined;
}

export default function createDesktopRuntimeRoutes(deps: DesktopRuntimeRouteDeps = {}): Router {
  const router = Router();
  const configured = deps.configured ?? (() => config.desktopRuntime);
  const finalizeRunnerBackend =
    deps.finalizeRunnerBackend ?? (() => process.env.FINALIZE_RUNNER_BACKEND);

  router.get('/api/desktop/runtime', (_req, res) => {
    const selection = describeDesktopRuntimeSelection({
      configured: configured(),
      finalizeRunnerBackend: finalizeRunnerBackend(),
    });
    res.json({ ...selection, screen: DESKTOP_SCREEN });
  });

  return router;
}
