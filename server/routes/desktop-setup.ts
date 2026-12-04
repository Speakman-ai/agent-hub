/**
 * /api/desktop-setup: what first-run setup in the desktop app shows about the
 * agent CLIs on this computer. The checks are the engine start check local
 * reviews use; nothing is sent anywhere except the test request a person
 * presses Test for.
 */
import { Router, type Request, type Response } from 'express';
import { isLocalBundledServer } from '../local-mode.js';
import { isAgentCaller } from './approvals.js';
import type { EnginePreflight, EnginePreflightResult } from '../desktop-runner/engine-preflight.js';
import { SETUP_ENGINES, type SetupEngineCheck } from '../../shared/utils/desktopSetup.js';
import { sanitizeFailureText } from '../../shared/utils/engineStartFailure.js';
import { EngineParam } from './desktop-setup.openapi.js';

export interface DesktopSetupDeps {
  preflight: EnginePreflight;
  /** Send one minimal prompt through the engine; resolves to its error text on failure. */
  testEngine(engine: string): Promise<{ ok: true } | { ok: false; error: string }>;
  platform?: string;
  isLocal?: () => boolean;
}

export function toSetupCheck(engine: string, r: EnginePreflightResult): SetupEngineCheck {
  return r.ok ? { engine, status: 'ready', auth: r.auth ?? 'unknown' } : { engine, status: r.kind };
}

export default function createDesktopSetupRoutes(deps: DesktopSetupDeps): Router {
  const router = Router();
  const isLocal = deps.isLocal ?? isLocalBundledServer;

  function guard(res: Response): boolean {
    if (isLocal()) return true;
    res.status(400).json({
      error: 'First-run setup is only available in the desktop app.',
      code: 'requires_local_mode',
    });
    return false;
  }

  router.get('/api/desktop-setup/engines', async (req: Request, res: Response) => {
    if (!guard(res)) return;
    const recheck = req.query.recheck === '1';
    const engines = await Promise.all(
      SETUP_ENGINES.map(async (engine) => {
        if (recheck) deps.preflight.invalidate(engine);
        const r = await deps.preflight.check(engine).catch(
          (err: unknown): EnginePreflightResult => ({
            ok: false,
            kind: 'failed_to_start',
            detail: String((err as Error)?.message ?? err),
          }),
        );
        return toSetupCheck(engine, r);
      }),
    );
    res.json({ platform: deps.platform ?? process.platform, engines });
  });

  router.post('/api/desktop-setup/engines/:engine/test', async (req: Request, res: Response) => {
    if (!guard(res)) return;
    if (isAgentCaller(req)) {
      res.status(403).json({
        error: 'Only a person can send a test request from setup.',
        code: 'agent_caller',
      });
      return;
    }
    const parsed = EngineParam.safeParse(req.params);
    if (!parsed.success) {
      res.status(400).json({ error: 'Unknown engine', code: 'unknown_engine' });
      return;
    }
    const engine = parsed.data.engine;
    let result: { ok: true } | { ok: false; error: string };
    try {
      result = await deps.testEngine(engine);
    } catch (err) {
      result = { ok: false, error: String((err as Error)?.message ?? err) };
    }
    if (result.ok) {
      res.json({ result: 'passed', message: null });
      return;
    }
    res.json({ result: 'failed', message: sanitizeFailureText(result.error) || null });
  });

  return router;
}
