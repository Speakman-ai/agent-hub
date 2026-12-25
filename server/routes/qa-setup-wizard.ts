/**
 * The guided "Set up QA" session (`/api/projects/:projectId/qa-setup`).
 *
 *   GET    /           What is recorded: QA does not apply, or a turn-on to come.
 *   DELETE /           Forget that. Undoes "does not apply", cancels a turn-on.
 *   GET    /offer      Whether to offer setup, for a newly added project.
 *   DELETE /offer      Do not offer it again.
 *   GET    /link       Whether to offer this session where a run skipped QA.
 *   PUT    /link       Hide or show that offer for the whole project.
 *   GET    /draft      What the session would start from. Writes nothing.
 *   POST   /wizard     Start the session.
 *   POST   /accounts   Save test accounts. Passwords are generated here, or come
 *                      from the secure card, so the agent never handles one.
 *   POST   /complete   End the session: proven at its commit, or QA does not
 *                      apply. 409 while neither holds.
 *
 * The environment itself is saved with `dev-server/setup-apply`, which the
 * agent of a session a person started here may use like that of the dev server
 * wizard. Roles are the dev server wizard's too: Admin for everything but the
 * reads of what is recorded and of the link. Others get no offer.
 */
import { randomBytes } from 'crypto';
import { Router, type Request } from 'express';
import { v4 as uuidv4 } from 'uuid';
import { isPersonRequest, type AuthenticatedRequest } from '../auth.js';
import { currentDbHandle, withDbHandle, type DbHandle } from '../db.js';
import { isDevServerConfigured } from '../dev-server-config.js';
import {
  devServerCommandWriteRefusal,
  executionWriteRefusal,
  wizardSessionMayApply,
} from '../dev-server-command-policy.js';
import { resolveAgentSpawnEngineAndModel } from '../effective-model.js';
import {
  defaultBranchCommit,
  readFinalizeQaSetup,
  type QaSetupCommit,
} from '../finalize/qa-setup.js';
import { buildPrEnvPatchFromWizardApply } from '../preview-setup-apply.js';
import {
  listRawPreviewSecretRows,
  loadProjectEnvForSpawn,
  replacePreviewSecretsMixed,
} from '../preview/preview-secrets-store.js';
import { QA_ENV_LIMITS, QaEnvironmentError, upsertFinalizeQaAccounts } from '../qa-environments.js';
import { isOnBranch, loadQaReadiness } from '../qa-readiness.js';
import { collectQaSetupDraft, qaSetupIsDone, type QaSetupDraft } from '../qa-setup-draft.js';
import { loadQaSetupOffer } from '../qa-setup-offer.js';
import { endQaSetupOffer } from '../qa-setup-offer-store.js';
import {
  clearQaSetup,
  qaSetupState,
  recordQaNotApplicable,
  requestQaTurnOn,
  settleQaTurnOn,
  type QaTurnOnDeps,
} from '../qa-setup-turn-on.js';
import { hasAtLeastRole, requireRole } from '../roles.js';
import { pickMainDevAgent } from '../routing.js';
import { consumeSessionCredentialRequest } from '../session-credential-requests.js';
import { resolveOwnerUserId, setSessionOwner } from '../session-ownership.js';
import type { Project, RouteDeps, SessionRow } from '../types.js';
import { finalizeQaMode } from '../../shared/utils/finalizeQa.js';
import { isQaTestable, qaReadinessGap } from '../../shared/utils/qaReadiness.js';
import {
  QA_NOT_APPLICABLE_CODE,
  QA_SETUP_EVENT_ACTION,
  qaTurnOnLine,
  type QaSetupLink,
} from '../../shared/utils/qaSetup.js';
import {
  Refusal,
  callingSessionId,
  loadProjectSession,
  projectHandler,
  sessionCommit,
} from './qa-route-helpers.js';
import {
  CompleteQaSetupRequestSchema,
  SaveQaSetupAccountsRequestSchema,
  SetQaSetupLinkRequestSchema,
} from './qa-setup-wizard.openapi.js';

const BASE = '/api/projects/:projectId/qa-setup';

/** The first message of the session. The walkthrough itself is the `qa-setup` skill. */
export function buildQaSetupKickoffPrompt(
  project: Pick<Project, 'id' | 'name'>,
  draft: QaSetupDraft,
): string {
  // Naming a skill loads it into this turn. An explicit skill block would only
  // be read from the agent's own messages.
  const devServerSkill = draft.devServerScan
    ? [
        '',
        'There is nothing to boot yet, so the `dev-server-setup` skill is loaded as well. Step 2 of the walkthrough says which parts of it to follow.',
      ]
    : [];
  const done = qaSetupIsDone(draft)
    ? [
        '',
        '**This project already passes the readiness check.** Say so, and go straight to step 7 of the walkthrough.',
      ]
    : [];
  return [
    `Set up QA for ${project.name || project.id}`,
    '',
    `Get project \`${project.id}\` ready for Finalize QA: before a change is pushed, Agent Hub starts the app at that commit and a QA agent tests the change in a browser. Follow the \`qa-setup\` skill, which has the whole walkthrough. If you do not see its text, load it first.`,
    ...devServerSkill,
    ...done,
    '',
    'This session has its own worktree and branch, and the repository changes you commit here ship as one change. Do not create a branch or a kanban card.',
    '',
    '## What Agent Hub found',
    '',
    'A scan of the repository and the saved settings. Commands and engines are hints with the file they come from; read that file before you rely on one.',
    '',
    '```json',
    JSON.stringify(draft, null, 2),
    '```',
  ].join('\n');
}

/** Upper and lower case, a digit and a symbol, for apps with password rules. */
const generatedPassword = () => `Qa1-${randomBytes(18).toString('base64url')}`;

type Accounts = ReturnType<typeof SaveQaSetupAccountsRequestSchema.parse>['accounts'];

/** Each account's password: from the card, as given, already stored, or a new one. */
function resolvePasswords(
  accounts: Accounts,
  stored: Record<string, string>,
  sessionId: string | null,
): Array<Accounts[number] & { password: string }> {
  const secrets = { ...stored };
  return accounts.map((account) => {
    const { passwordSecret: name, passwordFrom } = account;
    let { password } = account;
    if (passwordFrom) {
      const request = sessionId
        ? consumeSessionCredentialRequest(sessionId, passwordFrom.requestId)
        : null;
      password = request?.values[passwordFrom.field];
      if (!password) {
        throw new Refusal(
          409,
          'no_credential',
          `No submitted value "${passwordFrom.field}" in credential request "${passwordFrom.requestId}". It may have expired; ask for it again.`,
        );
      }
    }
    password ??= name ? (secrets[name] ?? generatedPassword()) : '';
    if (name) secrets[name] = password;
    return { ...account, password };
  });
}

export default function createQaSetupWizardRoutes(deps: RouteDeps & QaTurnOnDeps): Router {
  const { stmts, broadcast, saveProjects } = deps;
  const router = Router();
  const handle = projectHandler(deps, 'qa-setup');
  const admin = requireRole('Admin');

  const mayChangeCommands = (req: Request, project: Project) =>
    wizardSessionMayApply(
      req,
      project.id,
      (id) => stmts.getSession.get(id) as SessionRow | undefined,
    ) || executionWriteRefusal(req) === null;

  const requireRepo = (project: Project) => {
    if (!project.cwd) throw new Refusal(400, 'no_repo', 'Project has no cwd configured');
  };

  router.get(
    BASE,
    handle(async (_req, res, project) => res.json(qaSetupState(project.id))),
  );

  router.delete(
    BASE,
    admin,
    handle(async (_req, res, project) => {
      clearQaSetup(deps, project.id);
      return res.json(qaSetupState(project.id));
    }),
  );

  async function linkFor(req: Request, project: Project): Promise<QaSetupLink> {
    const mayStart = hasAtLeastRole((req as AuthenticatedRequest).authRole, 'Admin');
    const hidden = project.qaSetupLinkHidden === true;
    const wanted =
      mayStart &&
      !hidden &&
      finalizeQaMode(project.finalizeQa) !== 'off' &&
      !qaSetupState(project.id).notApplicable;
    if (!wanted) return { mayStart, hidden, offered: false };
    const commit = await defaultBranchCommit(project);
    const { setup } = await readFinalizeQaSetup(project, commit, currentDbHandle());
    return { mayStart, hidden, offered: setup.gaps.length > 0 };
  }

  router.get(
    `${BASE}/link`,
    handle(async (req, res, project) => res.json(await linkFor(req, project))),
  );

  router.put(
    `${BASE}/link`,
    admin,
    handle(async (req, res, project) => {
      const body = SetQaSetupLinkRequestSchema.safeParse(req.body ?? {});
      if (!body.success) throw new Refusal(400, 'invalid_body', 'hidden must be true or false');
      if (body.data.hidden) project.qaSetupLinkHidden = true;
      else delete project.qaSetupLinkHidden;
      saveProjects();
      broadcast({ type: 'qa_update', projectId: project.id, action: QA_SETUP_EVENT_ACTION });
      return res.json(await linkFor(req, project));
    }),
  );

  router.get(
    `${BASE}/offer`,
    handle(async (req, res, project) => {
      const mayStart = hasAtLeastRole((req as AuthenticatedRequest).authRole, 'Admin');
      return res.json({ offer: mayStart ? await loadQaSetupOffer(deps, project) : null });
    }),
  );

  router.delete(
    `${BASE}/offer`,
    admin,
    handle(async (_req, res, project) => {
      endQaSetupOffer(deps, project.id);
      return res.json({ offer: null });
    }),
  );

  router.get(
    `${BASE}/draft`,
    admin,
    handle(async (_req, res, project) => {
      requireRepo(project);
      res.json({ draft: await collectQaSetupDraft(currentDbHandle(), project) });
    }),
  );

  router.post(
    `${BASE}/wizard`,
    admin,
    handle(async (req, res, project) => {
      requireRepo(project);
      const { notApplicable } = qaSetupState(project.id);
      if (notApplicable) {
        throw new Refusal(
          409,
          QA_NOT_APPLICABLE_CODE,
          `QA does not apply to this project. ${notApplicable.reason}`.trim(),
        );
      }
      const agent = pickMainDevAgent(project);
      const found = agent && deps.findAgent(agent.id);
      if (!found) {
        throw new Refusal(
          400,
          'no_agent',
          'The project needs an agent that can change its code first.',
        );
      }
      const draft = await collectQaSetupDraft(currentDbHandle(), project);
      const agentId = agent.id;
      const ownerUid = resolveOwnerUserId(req as AuthenticatedRequest);
      const { engine, model } = resolveAgentSpawnEngineAndModel(deps.config, found.agent, ownerUid);
      const sessionId = uuidv4();
      const name = `[QA Setup] ${project.name || project.id}`;
      stmts.createSession.run(sessionId, agentId, name, engine, model, 1, 0, 1);
      setSessionOwner(sessionId, ownerUid);
      // Only a session a person started lets its agent set dev server commands.
      if (isPersonRequest(req)) {
        stmts.setSessionDevServerWizardProject?.run(project.id, sessionId);
      }
      void deps
        .handleChat(null, {
          type: 'chat',
          agentId,
          sessionId,
          content: buildQaSetupKickoffPrompt(project, draft),
        })
        .catch((err: unknown) => {
          console.warn(`[qa-setup] starting session ${sessionId} failed:`, (err as Error).message);
        });
      endQaSetupOffer(deps, project.id);
      return res
        .status(201)
        .json({ sessionId, agentId, draft, session: stmts.getSession.get(sessionId) });
    }),
  );

  router.post(
    `${BASE}/accounts`,
    admin,
    handle(async (req, res, project) => {
      const body = SaveQaSetupAccountsRequestSchema.safeParse(req.body ?? {});
      if (!body.success) {
        const issue = body.error.issues[0]!;
        throw new Refusal(400, 'invalid_body', `${issue.path.join('.')}: ${issue.message}`);
      }
      const sessionId = callingSessionId(req);
      if (sessionId) loadProjectSession(req, project, sessionId);
      const names = [...new Set(body.data.accounts.flatMap((a) => a.passwordSecret ?? []))];
      const devServer = project.prEnv?.devServer;
      const listed = (devServer?.secretKeys ?? []) as string[];
      const missing = isDevServerConfigured(devServer)
        ? names.filter((name) => !listed.includes(name))
        : [];
      if (missing.length > 0 && !mayChangeCommands(req, project)) {
        const refusal = devServerCommandWriteRefusal(req)!;
        throw new Refusal(refusal.status, refusal.code, refusal.error);
      }

      const stored = names.length > 0 ? loadProjectEnvForSpawn(project.id) : {};
      const accounts = resolvePasswords(body.data.accounts, stored, sessionId);
      const tooLong = accounts.find((a) => a.password.length > QA_ENV_LIMITS.password);
      if (tooLong) throw new Refusal(400, 'invalid_body', `The password is too long.`);
      let environment;
      try {
        environment = upsertFinalizeQaAccounts(project.id, accounts);
      } catch (err) {
        if (err instanceof QaEnvironmentError) {
          throw new Refusal(err.status, 'invalid_account', err.message);
        }
        throw err;
      }
      const secrets = new Map(accounts.map((a) => [a.passwordSecret, a.password]));
      const changed = names.filter((name) => secrets.get(name) !== stored[name]);
      if (changed.length > 0) {
        replacePreviewSecretsMixed(
          project.id,
          changed.map((key) => ({ key, value: secrets.get(key)!, kind: 'secret' as const })),
          listRawPreviewSecretRows(project.id),
          resolveOwnerUserId(req as AuthenticatedRequest),
        );
      }
      if (missing.length > 0) {
        const next = buildPrEnvPatchFromWizardApply(project, {
          devServer: { ...devServer, secretKeys: [...listed, ...missing] },
        });
        if (!next.ok) throw new Refusal(409, 'invalid_dev_server', next.error);
        (project as Record<string, unknown>).prEnv = next.prEnv;
        saveProjects();
      }
      broadcast({
        type: 'qa_update',
        projectId: project.id,
        action: 'environments_updated',
        environmentId: environment.id,
      });
      return res.json({
        accounts: environment.accounts.map(({ id, label, username, hasPassword }) => ({
          id,
          label,
          username,
          hasPassword,
        })),
        secretNames: names,
        devServerSecretKeys: (project.prEnv?.devServer?.secretKeys ?? []) as string[],
      });
    }),
  );

  /** When and at which commit setup was shown to work, or a refusal saying what is missing. */
  async function provenAt(
    org: DbHandle,
    project: Project,
    session: SessionRow,
  ): Promise<{ commit: QaSetupCommit; at: number }> {
    const commit = await sessionCommit(session);
    const state = await loadQaReadiness(org, project, { id: session.id, commit });
    const { result } = state;
    if (result && isQaTestable(result.level)) {
      if (result.headSha === commit.headSha && !state.outOfDate) {
        return { commit, at: result.finishedAt! };
      }
    }
    // Nothing was changed here and the project passes already.
    const own = await loadQaReadiness(org, project);
    const tip = await defaultBranchCommit(project);
    if (own.canTurnOn && !own.outOfDate && tip && (await isOnBranch(tip, commit.headSha))) {
      return { commit, at: own.result!.finishedAt! };
    }
    const gap = qaReadinessGap(result);
    throw new Refusal(
      409,
      'qa_not_ready',
      gap
        ? `${gap.message} Next step: ${gap.nextStep}`
        : 'The last check passed, but the commit or the settings changed since. Commit everything, then run the readiness check again.',
      { gap },
    );
  }

  router.post(
    `${BASE}/complete`,
    admin,
    handle(async (req, res, project) => {
      const body = CompleteQaSetupRequestSchema.safeParse(req.body ?? {});
      if (!body.success) {
        throw new Refusal(400, 'invalid_body', body.error.issues[0]?.message ?? 'Invalid body');
      }
      // The active org can change while this waits. The answer stays in this one.
      const org = currentDbHandle();
      const sessionId = body.data.sessionId ?? callingSessionId(req);
      if (!sessionId) throw new Refusal(400, 'invalid_body', 'sessionId is required');
      const session = loadProjectSession(req, project, sessionId);
      const userId = resolveOwnerUserId(req as AuthenticatedRequest) ?? session.owner_user_id;

      let outcome: string;
      let message: string;
      if ('notApplicable' in body.data) {
        recordQaNotApplicable(deps, {
          projectId: project.id,
          reason: body.data.notApplicable,
          sessionId,
          userId: userId ?? null,
        });
        outcome = 'not_applicable';
        message =
          'Recorded. QA setup is not offered for this project again. A person can undo this under "QA before push" on the Finalize CI page.';
      } else {
        const { commit, at } = await provenAt(org, project, session);
        if (body.data.turnOn && finalizeQaMode(project.finalizeQa) === 'off') {
          withDbHandle(org, () =>
            requestQaTurnOn(deps, {
              projectId: project.id,
              session,
              commit,
              provenAt: at,
              userId: userId ?? null,
            }),
          );
          await settleQaTurnOn(deps, project.id, {}, org);
        }
        const { turnOn } = withDbHandle(org, () => qaSetupState(project.id));
        if (finalizeQaMode(project.finalizeQa) !== 'off') {
          outcome = 'on';
          message = 'QA is on for this project.';
        } else if (body.data.turnOn && turnOn) {
          outcome = turnOn.status;
          message = `${qaTurnOnLine(turnOn)} Agent Hub notifies the person when it is on, or why it is not.`;
        } else {
          withDbHandle(org, () => clearQaSetup(deps, project.id));
          outcome = 'off';
          message =
            'QA stays off. A person can turn it on under "QA before push" on the Finalize CI page once these changes are merged.';
        }
      }
      if (session.dev_server_wizard_project_id) {
        org.stmts.setSessionDevServerWizardProject?.run(null, sessionId);
      }
      return res.json({ outcome, message });
    }),
  );

  return router;
}
