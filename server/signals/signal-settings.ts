/** Changes to the project setting `signals`, through the project PATCH. */
import type { Request } from 'express';
import type { AuthenticatedRequest } from '../auth.js';
import { handleBroadcastForNotifications } from '../notification-fanout.js';
import { z } from '../openapi/registry.js';
import { GATEWAY_CALLER_HEADER, isAgentCaller } from '../person-caller.js';
import { hasAtLeastRole } from '../roles.js';
import type { BroadcastFn, KanbanBoardRow, KanbanEpicRow, Project, Stmts } from '../types.js';
import { FINALIZE_AUTOMATION_LEVELS } from '../../shared/utils/sessionLabels.js';
import {
  SIGNAL_LIMITS,
  SIGNAL_SETTING_KEYS,
  signalSettings,
  type SignalSettings,
} from '../../shared/utils/signals.js';
import { canOwnSignalSessions } from './signal-owner.js';
import { SIGNAL_OWNER_SET_EVENT } from './signal-owner-event.js';

const SETTING_KEYS = Object.values(SIGNAL_SETTING_KEYS);

const SourcePatchSchema = z
  .object({
    fileCards: z.boolean().optional().openapi({
      description:
        'File a card for each new problem of this source. Default false. Turning it off turns `autoCreateSessions` off too.',
    }),
    autoCreateSessions: z.boolean().optional().openapi({
      description:
        'Filing a card also starts a session on it. Default false. Needs `fileCards` and a `sessionOwnerUserId`.',
    }),
    buildLevel: z.enum(FINALIZE_AUTOMATION_LEVELS).optional().openapi({
      description:
        'Finalize automation level of those sessions: `manual` (Build, the default), `review`, `push` or `merge` (Auto Merge).',
    }),
  })
  .strict();

const limitSchema = (key: keyof typeof SIGNAL_LIMITS, description: string) => {
  const limit = SIGNAL_LIMITS[key];
  return z
    .number()
    .int()
    .min(limit.min)
    .max(limit.max)
    .optional()
    .openapi({ description: `${description} Default ${limit.default}.` });
};

export const SignalsPatchSchema = z
  .object({
    sources: z
      .object({
        logIssues: SourcePatchSchema.optional(),
        bugReports: SourcePatchSchema.optional(),
        infraAlerts: SourcePatchSchema.optional(),
      })
      .strict()
      .optional(),
    sessionOwnerUserId: z.string().min(1).nullable().optional().openapi({
      description:
        'The user who owns the sessions the Hub starts from signals. They must be able to open the project. Only an Admin or Owner may change it. `GET /api/projects/{projectId}/signals/owners` lists the choices.',
    }),
    cardsPerDay: limitSchema('cardsPerDay', 'Most cards filed per UTC day, all sources together.'),
    maxSessions: limitSchema(
      'maxSessions',
      'Most sessions started from signals that work at once, all sources together.',
    ),
    epicId: z.string().min(1).nullable().optional().openapi({
      description:
        'Epic on the board of this project that filed cards are grouped in. While the epic is running, cards are filed without it.',
    }),
  })
  .strict();

type SignalsPatch = z.infer<typeof SignalsPatchSchema>;

export type SignalsPatchResult =
  | { ok: true; value: SignalSettings | null; newOwnerUserId: string | null }
  | { ok: false; status: 400 | 403; body: { error: string; code: string } };

const refused = (status: 400 | 403, code: string, error: string): SignalsPatchResult => ({
  ok: false,
  status,
  body: { error, code },
});

export function mayChooseSignalOwner(req: Request): boolean {
  const caller = req as AuthenticatedRequest;
  if (isAgentRequest(req)) return false;
  return (
    caller.authLocalOrgBypass === true ||
    caller.authOpenAccess === true ||
    hasAtLeastRole(caller.authRole, 'Admin')
  );
}

/** A desktop app's agents reach the Hub with the person's own key; its gateway says who asked. */
const isAgentRequest = (req: Request): boolean =>
  isAgentCaller(req) || req.get(GATEWAY_CALLER_HEADER) === 'agent';

function merged(current: SignalSettings, patch: SignalsPatch): SignalSettings {
  const next: SignalSettings = {
    ...current,
    sources: { ...current.sources },
    sessionOwnerUserId:
      patch.sessionOwnerUserId === undefined
        ? current.sessionOwnerUserId
        : patch.sessionOwnerUserId,
    cardsPerDay: patch.cardsPerDay ?? current.cardsPerDay,
    maxSessions: patch.maxSessions ?? current.maxSessions,
    epicId: patch.epicId === undefined ? current.epicId : patch.epicId,
  };
  for (const key of SETTING_KEYS) {
    const change = patch.sources?.[key];
    const source = current.sources[key];
    next.sources[key] = {
      fileCards: change?.fileCards ?? source.fileCards,
      autoCreateSessions:
        change?.autoCreateSessions ??
        (change?.fileCards === false ? false : source.autoCreateSessions),
      buildLevel: change?.buildLevel ?? source.buildLevel,
    };
  }
  return next;
}

/** What to store for a request that names `signals`. Changes nothing itself. */
export function resolveSignalsPatch(
  req: Request,
  stmts: Stmts,
  project: Project,
  raw: unknown,
): SignalsPatchResult {
  if (isAgentRequest(req)) {
    return refused(
      403,
      'person_only',
      'Only a person can change what the Hub does with production signals.',
    );
  }
  const parsed = SignalsPatchSchema.nullable().safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const at = ['signals', ...(issue?.path ?? [])].join('.');
    return refused(400, 'signals_invalid', `${at}: ${issue?.message ?? 'invalid value'}`);
  }
  const current = signalSettings(project);
  const next = parsed.data ? merged(current, parsed.data) : signalSettings(null);
  const ownerChanged = next.sessionOwnerUserId !== current.sessionOwnerUserId;
  if (ownerChanged && !mayChooseSignalOwner(req)) {
    return refused(
      403,
      'signals_owner_requires_admin',
      'Only an Admin or Owner can choose who owns sessions started from signals.',
    );
  }
  for (const key of SETTING_KEYS) {
    const source = next.sources[key];
    if (!source.autoCreateSessions) continue;
    if (!source.fileCards) {
      return refused(
        400,
        'signals_sessions_need_cards',
        `signals.sources.${key}.autoCreateSessions needs fileCards.`,
      );
    }
    if (!next.sessionOwnerUserId) {
      return refused(
        400,
        'signals_owner_required',
        `signals.sources.${key}.autoCreateSessions needs a session owner. Set signals.sessionOwnerUserId first.`,
      );
    }
  }
  const turnsSessionsOn = SETTING_KEYS.some(
    (key) => next.sources[key].autoCreateSessions && !current.sources[key].autoCreateSessions,
  );
  if (
    next.sessionOwnerUserId &&
    (ownerChanged || turnsSessionsOn) &&
    !canOwnSignalSessions(project, next.sessionOwnerUserId)
  ) {
    return refused(
      400,
      'signals_owner_not_member',
      'The session owner must be a current member who can open this project.',
    );
  }
  if (next.epicId && next.epicId !== current.epicId) {
    const epic = stmts.getKanbanEpic.get(next.epicId) as KanbanEpicRow | undefined;
    const board = stmts.getKanbanBoard.get(project.id) as KanbanBoardRow | undefined;
    if (!epic || epic.board_id !== board?.id) {
      return refused(
        400,
        'signals_epic_unknown',
        'signals.epicId must be an epic on the board of this project, or null.',
      );
    }
  }
  return {
    ok: true,
    value: parsed.data ? next : null,
    newOwnerUserId: ownerChanged ? next.sessionOwnerUserId : null,
  };
}

/** Tells the person who now owns the sessions the Hub starts from signals. */
export function notifySignalOwner(project: Project, userId: string, broadcast: BroadcastFn): void {
  void handleBroadcastForNotifications(
    {
      type: SIGNAL_OWNER_SET_EVENT,
      projectId: project.id,
      title: `You own the signal sessions of ${project.name}`,
      message:
        'Sessions the Hub starts from production signals in this project run as you. Their questions, acceptance case approvals and notifications go to you.',
      sourceKey: `${SIGNAL_OWNER_SET_EVENT}:${project.id}:${userId}:${Date.now()}`,
      notifyUserIds: [userId],
    },
    { broadcast },
  ).catch((err: unknown) => {
    console.error(`[signals] ${project.id}: telling the session owner failed:`, err);
  });
}
