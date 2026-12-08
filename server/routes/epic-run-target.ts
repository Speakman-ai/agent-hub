/**
 * GET/PUT `/api/projects/:projectId/board/epics/:epicId/run-target`: where an
 * epic's workers run (the cloud, or the starter's own desktop machine). The
 * rules live in `desktop-runner/epic-run-target.ts`; dispatch reads the
 * stored target in `autonomous.ts`.
 */
import { Router, type Request, type Response } from 'express';
import type { AuthenticatedRequest } from '../auth.js';
import type { KanbanEpicRow, RouteDeps } from '../types.js';
import { getOrCreateBoard } from './board.js';
import { desktopRunnerRegistry, type DesktopRunnerRegistry } from '../desktop-runner/registry.js';
import { epicManagerActingFor } from '../desktop-runner/turn-policy.js';
import {
  epicRunTarget,
  listKnownDesktopMachines,
  validateEpicRunTargetChange,
  type KnownDesktopMachine,
} from '../desktop-runner/epic-run-target.js';
import { SetEpicRunTargetRequestSchema } from './epic-run-target.openapi.js';
import { isLocalOnlyProject } from '../project-mode.js';
import { OTHER_PERSONS_COMPUTER, scrubMachine } from '../desktop-runner/machine-privacy.js';

type Deps = Pick<RouteDeps, 'stmts' | 'findProject' | 'broadcast'> & {
  registry?: DesktopRunnerRegistry;
  /** Called after a change so waiting cards can start on the new target. */
  onTargetChanged?: (projectId: string) => void;
};

export default function createEpicRunTargetRoutes(deps: Deps): Router {
  const { stmts, findProject, broadcast } = deps;
  const registry = deps.registry ?? desktopRunnerRegistry;
  const router = Router();

  const load = (req: Request) => {
    const projectId = String(req.params.projectId);
    const project = findProject(projectId);
    if (!project) return null;
    const { board } = getOrCreateBoard(stmts, projectId);
    const epic = stmts.getKanbanEpic.get(String(req.params.epicId)) as KanbanEpicRow | undefined;
    if (!epic || epic.board_id !== board.id) return null;
    return { project, epic };
  };

  const callerMachines = (userId: string | null, projectId: string): KnownDesktopMachine[] => {
    if (!userId) return [];
    const project = findProject(projectId);
    return listKnownDesktopMachines({
      projectId,
      projectAgentIds: new Set((project?.agents ?? []).map((a) => a.id)),
      connected: registry.listRunners(userId),
      seen: stmts.listDesktopMachinesSeenByUser.all(userId) as Array<{
        machine_id: string;
        machine_name: string | null;
        agent_id: string;
      }>,
    });
  };

  const view = (epic: KanbanEpicRow, userId: string | null, projectId: string) => {
    // A project with no Hub runs its workers on this computer; there is
    // nothing to pick and nothing to wait for.
    if (isLocalOnlyProject(findProject(projectId))) {
      return { target: { kind: 'local' as const }, wait: null, machines: [], canSetMachine: false };
    }
    const target = epicRunTarget(epic);
    const starter = epicManagerActingFor(stmts, epic.id);
    // Another person's machine is never named to the viewer.
    const theirs = !!target && target.userId !== userId;
    const wait = epic.run_target_wait ?? null;
    return {
      target: target
        ? theirs
          ? {
              kind: 'desktop' as const,
              machineId: null,
              machineName: OTHER_PERSONS_COMPUTER,
              userId: target.userId,
              otherPerson: true,
            }
          : {
              kind: 'desktop' as const,
              machineId: target.machineId,
              machineName: target.machineName,
              userId: target.userId,
            }
        : { kind: 'cloud' as const },
      wait: theirs && wait ? scrubMachine(wait, target.machineName, target.machineId) : wait,
      // Each carries its owner, so the per-viewer machine redaction keeps them.
      machines: callerMachines(userId, projectId).map((m) => ({ ...m, userId })),
      canSetMachine: !!userId && (!starter || starter === userId),
    };
  };

  router.get(
    '/api/projects/:projectId/board/epics/:epicId/run-target',
    (req: Request, res: Response) => {
      const found = load(req);
      if (!found) return res.status(404).json({ error: 'Epic not found' });
      const userId = (req as AuthenticatedRequest).authUserId ?? null;
      res.json(view(found.epic, userId, found.project.id));
    },
  );

  router.put(
    '/api/projects/:projectId/board/epics/:epicId/run-target',
    (req: Request, res: Response) => {
      const found = load(req);
      if (!found) return res.status(404).json({ error: 'Epic not found' });
      const parsed = SetEpicRunTargetRequestSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        return res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid body' });
      }
      const userId = (req as AuthenticatedRequest).authUserId ?? null;
      const projectId = found.project.id;
      if (isLocalOnlyProject(found.project)) {
        return res.status(409).json({
          error: "This project has no Hub, so its epic's workers always run on this computer.",
        });
      }
      const checked = validateEpicRunTargetChange({
        callerUserId: userId,
        starterUserId: epicManagerActingFor(stmts, found.epic.id),
        machineId: parsed.data.kind === 'desktop' ? parsed.data.machineId : null,
        callerMachines: callerMachines(userId, projectId),
      });
      if (!checked.ok) return res.status(checked.status).json({ error: checked.error });
      const t = checked.target;
      stmts.setEpicRunTarget.run(
        t?.machineId ?? null,
        t?.machineName ?? null,
        t?.userId ?? null,
        found.epic.id,
      );
      // Reasons were about the old target; the next tick writes new ones.
      stmts.clearKanbanCardMachineWaitsForEpic.run(found.epic.id);
      const updated = stmts.getKanbanEpic.get(found.epic.id) as KanbanEpicRow;
      broadcast({ type: 'kanban_update', projectId });
      deps.onTargetChanged?.(projectId);
      res.json(view(updated, userId, projectId));
    },
  );

  return router;
}
