/**
 * AI-assisted Dev Server setup wizard routes.
 *
 *   GET /api/projects/:projectId/dev-server/setup-draft
 *     Admin+. Read-only repo scan (start-command candidates, package
 *     manager, monorepo layout, framework/port guesses, existing config).
 *     Returns `{ projectId, draft }` — no session spawn, no writes.
 *
 *   POST /api/projects/:projectId/dev-server/setup-wizard
 *     Admin+. Spawns a worktree-backed `[Dev Server Setup]` chat session
 *     loaded with the `dev-server-setup` skill, the draft embedded in the
 *     kickoff prompt. Returns `{ sessionId, agentId, draft, session }`.
 *
 *   POST /api/projects/:projectId/dev-server/setup-apply
 *     Admin+. Persists the authored `prEnv.devServer` config (+ optional
 *     secret values) to the project record. Unlike preview/rum setup this
 *     touches no repo file — dev-server config lives in `projects.json` — so
 *     there is no git commit step. Returns `{ ok, secretsImported }`.
 *
 *   POST /api/projects/:projectId/dev-server/wizard-complete
 *     User+. Broadcasts `dev_server_wizard_complete` for the Settings panel.
 *     When called for a `[Dev Server Setup]` session (body `sessionId` or the
 *     `X-Agent-Hub-Session-Id` header), returns 409 `preview_not_ready` unless
 *     that session's preview is `ready`.
 */
import { Router, Request, Response } from 'express';
import { v4 as uuidv4 } from 'uuid';
import { requireRole } from '../roles.js';
import { resolveAgentSpawnEngineAndModel } from '../effective-model.js';
import { resolveOwnerUserId, setSessionOwner } from '../session-ownership.js';
import { collectDevServerSetupDraft, type DevServerSetupDraft } from '../dev-server-setup-draft.js';
import { buildPrEnvPatchFromWizardApply } from '../preview-setup-apply.js';
import { applyWizardSecrets, validateWizardSecrets } from '../wizard-secrets-apply.js';
import type { PreviewSetupApplySecrets } from '../preview-setup-apply.js';
import { isPersonRequest, type AuthenticatedRequest } from '../auth.js';
import {
  devServerExecutionChanges,
  devServerCommandWriteRefusal,
  executionWriteRefusal,
  wizardSessionMayApply,
} from '../dev-server-command-policy.js';
import type { RouteDeps, Project, SessionRow } from '../types.js';
import type { PreviewRuntimeActiveLookup } from '../preview/preview-runtime-lookup.js';
import { readSessionIdHeader } from '../kanban-caller-session.js';

interface DevServerApplyBody {
  /** The authored `prEnv.devServer` block (validated by parseDevServerConfig). */
  devServer?: Record<string, unknown>;
  /** Optional dotenv payload of freshly-typed secret values to store. */
  secrets?: PreviewSetupApplySecrets;
}

function pickWizardAgent(project: Project): string | null {
  if (!project.agents || !Array.isArray(project.agents) || project.agents.length === 0) {
    return null;
  }
  return project.agents[0].id;
}

export function isDevServerSetupWizardSession(session: { name?: string | null }): boolean {
  return typeof session.name === 'string' && session.name.startsWith('[Dev Server Setup]');
}

export type WizardPreviewGate = { ok: true } | { ok: false; status: string; message: string };

/**
 * The wizard may only finish once the session's preview actually booted and
 * passed its health probe. Anything short of `ready` (never started, still
 * starting, failed, runtime not wired) keeps the wizard open so the agent
 * goes back to fixing the config or the repo.
 */
export function checkWizardPreviewReady(
  runtime: PreviewRuntimeActiveLookup | null | undefined,
  sessionId: string,
): WizardPreviewGate {
  if (!runtime) {
    return {
      ok: false,
      status: 'unavailable',
      message:
        'The preview runtime is not available on this server, so the dev server cannot be verified.',
    };
  }
  const row = runtime.getActiveBySessionId(sessionId);
  if (!row) {
    return {
      ok: false,
      status: 'not_started',
      message:
        'No preview is running for this session. Boot it with {"tool":"preview","op":"start"} and wait for status ready.',
    };
  }
  if (row.status === 'ready') return { ok: true };
  if (row.status === 'starting') {
    return {
      ok: false,
      status: 'starting',
      message:
        'The preview is still starting. Poll {"tool":"preview","op":"state"} until it is ready, then call wizard-complete again.',
    };
  }
  return {
    ok: false,
    status: row.status,
    message: `The preview is ${row.status}. Read {"tool":"preview","op":"logs"}, fix the cause, restart it with {"tool":"preview","op":"start"}, and retry once it is ready.`,
  };
}

export function buildDevServerKickoffPrompt(
  projectId: string,
  projectCwd: string,
  draft: DevServerSetupDraft,
  sessionId: string,
): string {
  const draftJson = JSON.stringify(draft, null, 2);
  const recommended =
    draft.startCommandCandidates.find((c) => c.recommended)?.command ?? 'npm run dev';
  const mono = draft.isMonorepo ? 'yes' : 'no';
  const primaryPort = draft.portGuesses[0]?.internalPort;
  return [
    '# Dev Server Setup — guided walkthrough (required)',
    '',
    'You configure how Agent Hub boots this project as a **managed long-lived',
    'process** for session previews. The config you author lands in',
    '`prEnv.devServer` (optional build command, start command, port map, env,',
    'secret references, health path, monorepo cwd). This is a **worktree-backed**',
    'session on a fresh',
    '`agent-hub/…` branch — do not create another branch.',
    '',
    'Repo scan says **monorepo: ' +
      mono +
      '**, recommended start command **`' +
      recommended +
      '`**' +
      (primaryPort ? ', likely primary port **' + String(primaryPort) + '**' : '') +
      '.',
    '',
    '## Bound values',
    '',
    `- **PROJECT_ID**: \`${projectId}\``,
    `- **PROJECT_CWD**: \`${projectCwd}\``,
    `- **YOUR SESSION_ID**: \`${sessionId}\``,
    '- **`$AGENT_HUB_URL`**, **`$AGENT_HUB_API_KEY`**: use these for every wizard API call. Send `-H "X-API-Key: $AGENT_HUB_API_KEY"` on `setup-apply` and `wizard-complete`. On HTTP 401/403 halt and report the auth failure — never ask the operator to paste a token into chat.',
    '',
    '## Server-provided draft (repo scan — do not re-run scanners)',
    '',
    '```json',
    draftJson,
    '```',
    '',
    'Key fields: `startCommandCandidates[]` (each with `command`/`script`/`raw`), `packageManager`, `isMonorepo`, `monorepoDirs[]`, `frameworks[]`, `portGuesses[]`, `healthPathGuess`, `existing` (current config — EDIT it, do not clobber), `readme`.',
    '',
    '## Required walkthrough order',
    '',
    '1. **Read README** — `Read` `<PROJECT_CWD>/' +
      (draft.readme.path ?? 'README.md') +
      '` and summarize how the team runs the app locally. Quote `draft.readme.excerpt` if useful.',
    '2. **Start command** — Confirm the `startCommand` with a fenced `agenthub:ask` (offer `startCommandCandidates[].command` as options, recommended first). For a monorepo, decide whether the command runs from the repo root or a subdir in `monorepoDirs` — set `cwd` accordingly (worktree-relative, no leading `/` or `..`).',
    '2b. **Build command (optional)** — Ask whether the app needs a one-time build before the server starts (e.g. `npm run build`, `docker compose build`, a bundler/compile pass) that is expensive and only changes when code changes. If so, set `buildCommand`; it runs to completion before `startCommand` (after any apt packages) and a non-zero exit fails the start. Leave it unset when `startCommand` already builds on the fly (e.g. `npm run dev`). Setting it enables the toolbar’s **Rebuild App** vs **Restart Server** split — Restart Server reuses the last build.',
    '2c. **Seed command (optional)** — If the app has a database, ask whether the repo has a command that fills an empty one with test data (e.g. `npm run db:seed`, `python manage.py loaddata`). If so, set `seedCommand`. It runs only when Finalize tests a change in its own QA environment, after `buildCommand` and before `startCommand`, on a fresh checkout, so it must start the database it needs (`docker compose up -d --wait db && npm run db:seed`). Session previews never run it.',
    '3. **Ports** — Ask for each internal port the app listens on and a short label (e.g. `web`, `api`). Use `portGuesses` as defaults. Mark exactly one **primary** (keeps the `/preview/proxy/` mount; extras get `/preview/proxy/p/<port>/`).',
    '4. **Health path** — Ask for the readiness path on the primary port (default `' +
      draft.healthPathGuess +
      '`). Optional; must start with `/`.',
    '5. **Environment** — Scan for `process.env` / `import.meta.env` usage as needed. For each variable, ask in **plain prose** whether it is non-secret (`env`) or a secret (`secretKeys`). Never echo secret values back. Reserved keys (`PORT`, `AGENT_HUB_*`, `NODE_*`, `PATH`, `HOME`) are injected by the server — do not add them.',
    '6. **Reachability from a remote browser** — the preview browser is not on the machine running the app; it arrives through the Hub proxy. Check four things against the repo and fix what fails (these are code edits — commit them on this branch). (a) The server binds `0.0.0.0`, not `127.0.0.1`, or the health probe never succeeds. If the server is a `docker compose` stack that **publishes** a host port (`ports: "4100:…"`), do NOT hardcode the host side — bind `${AGENT_HUB_HOST_PORT}:<containerPort>` instead. The Hub injects `AGENT_HUB_HOST_PORT` as the per-session, host-unique primary port, so two sessions on one host never collide with `Bind for 0.0.0.0:<port> failed: port is already allocated`. (b) The proxied Host header is allowed — Vite `server.allowedHosts`, webpack `allowedHosts`, Django `ALLOWED_HOSTS`, Rails `config.hosts` — since the proxy sends a container address you cannot know up front. (c) The client does **not** hardcode a loopback API URL; that one loads the page and then fails every request, so derive the API root from `document.baseURI` (primary port is under `/api/sessions/<id>/preview/proxy/`, extra ports at `/p/<port>/` on the same origin) and fall back to the loopback default so local dev is unchanged. (d) POSTs need the preview origin trusted (Django `CSRF_TRUSTED_ORIGINS`, or the framework equivalent) or every form 403s. Read hosts and origins from env vars named in `devServer.env` — never bake a deployment hostname into the repo. The `dev-server-setup` skill has the full checklist.',
    '7. **Persist** — `POST $AGENT_HUB_URL/api/projects/' +
      projectId +
      '/dev-server/setup-apply` with `{ "devServer": { … }, "secrets": { "env": "<dotenv lines for secret values>" } }`. `devServer.env` holds non-secret values; `devServer.secretKeys` lists secret NAMES only; the plaintext secret values go in `secrets.env` as `KEY=value` dotenv lines (stored encrypted, never in the config). On HTTP 400 fix the reported `prEnv.devServer.<path>` error and retry.',
    '8. **Verify (required — do not skip)** — The wizard is not done until the preview actually comes up. Boot it yourself with a naked `<agenthub:react>{"actions":[{"tool":"preview","op":"start"}]}</agenthub:react>` block (first boot can take minutes), then poll `{"tool":"preview","op":"state"}` / `{"tool":"preview","op":"logs"}` until the status is **ready** or **failed**. When ready, take `{"tool":"preview","op":"screenshot"}` and confirm the app actually rendered (not a blank page, error overlay, 400/403 host rejection, or a page whose API calls all fail). If it failed or rendered broken: read the logs, find the cause, fix it (re-POST `setup-apply` for config fixes, edit + commit the repo for code fixes such as bind address, allowed hosts, or loopback API URLs), and start it again. `op:"start"` re-boots a failed preview; if a ready preview needs a restart to pick up a config change, ask the human to press **Restart**. Repeat until it is ready and renders. Preview is gated **solely** by a configured `devServer.startCommand`. The legacy `prEnv.enabled` flag is a **no-op** left over from the removed PR-environments subsystem; it does not gate the dev-server preview, there is no toggle to flip, and `enabled: false` in the project config is **not** a blocker — never report it as one. Only stop and hand back to the user when a fix needs something you cannot supply (a secret value, a paid service, a host-level change); say exactly what is missing and do not call wizard-complete.',
    '9. **Complete** — `POST $AGENT_HUB_URL/api/projects/' +
      projectId +
      '/dev-server/wizard-complete` with body `{"sessionId":"' +
      sessionId +
      '"}`. The server returns **409 `preview_not_ready`** unless this session\'s preview is ready; if you get it, go back to step 8. Only after a 200, end with `<agenthub:close-card>`.',
    '',
    '**Ask JSON must use `question` + `header` + `options[].label` + `options[].description`** — not `prompt`, `id`, or `type` (those render as raw code).',
    '',
    '<agenthub:skill>',
    JSON.stringify({
      name: 'dev-server-setup',
      reason: 'guided prEnv.devServer walkthrough — draft embedded above',
    }),
    '</agenthub:skill>',
  ].join('\n');
}

export default function createDevServerWizardRoutes(deps: RouteDeps): Router {
  const { findProject, findAgent, stmts, handleChat, broadcast, config, saveProjects } = deps;
  const router = Router();

  router.get(
    '/api/projects/:projectId/dev-server/setup-draft',
    requireRole('Admin'),
    (req: Request, res: Response) => {
      const project = findProject(req.params.projectId as string);
      if (!project) {
        res.status(404).json({ error: 'Project not found' });
        return;
      }
      const cwd = project.cwd;
      if (!cwd || typeof cwd !== 'string') {
        res.status(400).json({ error: 'Project has no cwd configured' });
        return;
      }
      const draft = collectDevServerSetupDraft(cwd, {
        existing: project.prEnv?.devServer ?? null,
      });
      res.json({ projectId: project.id, draft });
    },
  );

  router.post(
    '/api/projects/:projectId/dev-server/setup-wizard',
    requireRole('Admin'),
    (req: Request, res: Response) => {
      const project = findProject(req.params.projectId as string);
      if (!project) {
        res.status(404).json({ error: 'Project not found' });
        return;
      }
      const cwd = project.cwd;
      if (!cwd || typeof cwd !== 'string') {
        res.status(400).json({ error: 'Project has no cwd configured' });
        return;
      }
      const agentId = pickWizardAgent(project);
      if (!agentId) {
        res.status(400).json({ error: 'Project has no agents to host the wizard session' });
        return;
      }
      const agentLookup = findAgent(agentId);
      if (!agentLookup) {
        res.status(500).json({ error: 'Wizard agent could not be resolved' });
        return;
      }

      const draft = collectDevServerSetupDraft(cwd, {
        existing: project.prEnv?.devServer ?? null,
      });
      const ownerUid = resolveOwnerUserId(req as AuthenticatedRequest);
      const sessionId = uuidv4();
      const { engine, model } = resolveAgentSpawnEngineAndModel(
        config,
        agentLookup.agent,
        ownerUid,
      );
      const sessionName = `[Dev Server Setup] ${project.name || project.id}`;
      // use_worktree=1: consistent with the sibling setup wizards, and it lets
      // the user click Start preview on this session to boot the dev server and
      // verify the config live. The apply itself writes projects.json, not the
      // repo, so there is no commit to Finalize.
      const useWorktree = 1;
      const askMode = 0;
      stmts.createSession.run(
        sessionId,
        agentId,
        sessionName,
        engine,
        model,
        useWorktree,
        askMode,
        1,
      );
      setSessionOwner(sessionId, ownerUid);
      // Only a wizard a person started lets its agent set dev server commands.
      if (isPersonRequest(req)) {
        stmts.setSessionDevServerWizardProject?.run(project.id, sessionId);
      }

      const prompt = buildDevServerKickoffPrompt(project.id, cwd, draft, sessionId);
      void handleChat(null, {
        type: 'chat',
        agentId,
        sessionId,
        content: prompt,
      }).catch((err: unknown) => {
        const message = err instanceof Error ? err.message : String(err);
        console.warn(`[dev-server-wizard] handleChat failed for session ${sessionId}: ${message}`);
      });

      const session = stmts.getSession.get(sessionId) as SessionRow;
      broadcast({
        type: 'dev_server_wizard_started',
        projectId: project.id,
        sessionId,
        agentId,
      });
      res.status(201).json({ sessionId, agentId, draft, session });
    },
  );

  router.post(
    '/api/projects/:projectId/dev-server/setup-apply',
    requireRole('Admin'),
    (req: Request, res: Response) => {
      const project = findProject(req.params.projectId as string);
      if (!project) {
        res.status(404).json({ error: 'Project not found' });
        return;
      }
      const body = (req.body ?? {}) as DevServerApplyBody;
      if (!body.devServer || typeof body.devServer !== 'object' || Array.isArray(body.devServer)) {
        res.status(400).json({ error: 'devServer must be an object' });
        return;
      }

      const prEnvResult = buildPrEnvPatchFromWizardApply(project, {
        devServer: body.devServer,
      });
      if (!prEnvResult.ok) {
        res.status(400).json({ error: prEnvResult.error });
        return;
      }

      // The same gate as the project PATCH, except for the wizard's own agent
      // in a wizard a person started.
      const executionAllowed =
        wizardSessionMayApply(
          req,
          project.id,
          (id) => stmts.getSession.get(id) as SessionRow | undefined,
        ) || executionWriteRefusal(req) === null;
      if (
        !executionAllowed &&
        devServerExecutionChanges(project.prEnv?.devServer, prEnvResult.prEnv.devServer)
      ) {
        const refusal = devServerCommandWriteRefusal(req)!;
        res.status(refusal.status).json({ error: refusal.error, code: refusal.code });
        return;
      }

      const secretsValidation = validateWizardSecrets(body.secrets);
      if (!secretsValidation.ok) {
        res.status(secretsValidation.statusCode).json({ error: secretsValidation.error });
        return;
      }

      // Store secret values first so the config never references a secret the
      // store lacks (mirrors the manual DevServerSection save ordering).
      const secretsResult = applyWizardSecrets(
        project.id,
        body.secrets,
        (req as AuthenticatedRequest).authUserId ?? null,
        executionAllowed,
      );
      if (!secretsResult.ok) {
        res.status(secretsResult.statusCode).json({
          error: secretsResult.error,
          ...(secretsResult.code ? { code: secretsResult.code } : {}),
        });
        return;
      }

      (project as Record<string, unknown>).prEnv = prEnvResult.prEnv;
      saveProjects();

      res.json({ ok: true, secretsImported: secretsResult.secretsImported });
    },
  );

  router.post(
    '/api/projects/:projectId/dev-server/wizard-complete',
    requireRole('User'),
    (req: Request, res: Response) => {
      const project = findProject(req.params.projectId as string);
      const body = (req.body ?? {}) as { sessionId?: unknown };
      const headerSession = readSessionIdHeader(req);
      const sessionId =
        typeof body.sessionId === 'string' && body.sessionId
          ? body.sessionId
          : headerSession || null;
      if (sessionId) {
        const session = stmts.getSession.get(sessionId) as SessionRow | undefined;
        if (session && isDevServerSetupWizardSession(session)) {
          const runtime = deps.getDevServerRuntime?.() as
            | PreviewRuntimeActiveLookup
            | null
            | undefined;
          const gate = checkWizardPreviewReady(runtime, sessionId);
          if (!gate.ok) {
            res.status(409).json({
              error: 'preview_not_ready',
              previewStatus: gate.status,
              message: gate.message,
            });
            return;
          }
        }
        if (session?.dev_server_wizard_project_id) {
          // Completing the wizard ends its agent's leave to set commands.
          stmts.setSessionDevServerWizardProject?.run(null, sessionId);
        }
      }
      if (project) {
        broadcast({
          type: 'dev_server_wizard_complete',
          projectId: project.id,
        });
      }
      res.json({ ok: true });
    },
  );

  return router;
}
