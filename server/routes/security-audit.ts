/**
 * REST surface for the Dependabot-style dependency
 * security audit of Hub-hosted repos.
 *
 *   GET  /api/projects/:id/security-audit/findings        dependency + scanner findings, counts
 *   POST /api/projects/:id/security-audit/scan            scan now: OSV (sync) or every category (202)
 *   GET  /api/projects/:id/security-audit/runs            latest run per scanner + engine availability
 *   POST /api/projects/:id/security-audit/findings/:fid/dismiss   dismiss either kind
 *
 * The advisory source, store, and scan orchestrator are injectable so the
 * route is testable without hitting OSV or a real git repo (see
 * security-audit.test.ts). Production defaults: OSV over the network and a
 * store bound to the shared sqlite handle.
 */

import { Router, type Request, type Response } from 'express';
import type { RouteDeps, Project, SessionRow } from '../types.js';
import type { AuthenticatedRequest } from '../auth.js';
import { requireRole } from '../roles.js';
import { getDb } from '../db.js';
import { runInOrg } from '../org-context.js';
import { currentOrg } from '../org-work.js';
import {
  createSecurityAuditStore,
  type SecurityAuditStore,
  type SecurityFindingRow,
} from '../security-audit/findings-store.js';
import {
  createScanFindingsStore,
  emptySeverityCounts,
  type CategorySeverityCounts,
  type ScanFinding,
  type ScanFindingsStore,
  type ScanRun,
} from '../security-audit/scan-findings-store.js';
import {
  beginSecurityScan,
  checkSecurityTools,
  runDependencyScanRecorded,
  securityCategoryEnabled,
  securityScanInProgress,
  tryWithSecurityScanLock,
  type RunAllDeps,
} from '../security-audit/run-all.js';
import {
  SCAN_CATEGORIES,
  securityCategoriesOf,
  type SecurityRunCategory,
} from '../security-audit/scan-types.js';
import { statusOfState } from '../security-finding-state.js';
import { findingWires, fixFindingForPerson } from '../security-fixes.js';
import { noteSecurityScan, syncSecurityFindings } from '../security-findings.js';
import { hasAutofixSettings, isHubManagedRule } from '../../shared/utils/securityScanner.js';
import { OsvAdvisorySource } from '../security-audit/osv.js';
import type { AdvisorySource, Severity } from '../security-audit/types.js';
import { runSecurityScan, SecurityScanError } from '../security-audit/run.js';
import {
  cloudFindingFixGuidance,
  dispatchScanFindingFixSession,
  dispatchSecurityFixSession,
  resolveSecurityFixAgentId,
  scanFindingFixProjectRefusal,
  selectFixableFindings,
} from '../security-audit/fix-session.js';
import { autofixScannerTabsAfterScan } from '../security-audit/category-autofix.js';
import {
  autofixScopeAfterScan,
  dispatchCategoryFixes,
  dispatchScanBatchFixSession,
  isFixableCategory,
  type FixableCategory,
} from '../security-audit/fix-batch.js';
import {
  maybeDispatchAutofixAfterScan,
  resolveSecurityFixAutomation,
  NO_FIX_AGENT_ERROR,
} from '../security-audit/autofix.js';
import {
  BatchFixRequestSchema,
  DismissRequestSchema,
  FindingsQuerySchema,
  ScanRequestSchema,
} from './security-audit.openapi.js';

/** Public finding shape: the persisted row minus internal-only columns. */
export type SecurityFindingDto = Omit<SecurityFindingRow, 'last_scan_id'> & {
  category: 'dependency';
};

/** Public scanner finding: the stored finding minus the sweep bookkeeping. */
export type ScanFindingDto = Omit<ScanFinding, 'last_scan_id' | 'scope'>;

export function toScanFindingDto(f: ScanFinding): ScanFindingDto {
  return {
    id: f.id,
    project_id: f.project_id,
    category: f.category,
    scanner: f.scanner,
    rule_id: f.rule_id,
    severity: f.severity,
    title: f.title,
    description: f.description,
    file_path: f.file_path,
    line: f.line,
    resource: f.resource,
    fingerprint: f.fingerprint,
    controls: f.controls,
    snippet: f.snippet,
    status: f.status,
    dismiss_reason: f.dismiss_reason,
    dismissed_by: f.dismissed_by,
    dismissed_at: f.dismissed_at,
    triage: f.triage,
    first_seen_at: f.first_seen_at,
    last_seen_at: f.last_seen_at,
  };
}

/** Public run shape: timing, counts, and the error split by status. */
export interface ScanRunDto {
  id: string;
  category: SecurityRunCategory;
  scanner: string;
  status: ScanRun['status'];
  ref: string | null;
  started_at: number;
  finished_at: number;
  duration_ms: number;
  finding_count: number;
  new_count: number;
  reopened_count: number;
  fixed_count: number;
  tool_version: string | null;
  error: string | null;
  unavailable_reason: string | null;
  not_evaluated: Array<{ ruleId: string; reason: string }>;
}

export function toScanRunDto(run: ScanRun): ScanRunDto {
  return {
    id: run.id,
    category: run.category,
    scanner: run.scanner,
    status: run.status,
    ref: run.ref,
    started_at: run.started_at,
    finished_at: run.finished_at,
    duration_ms: Math.max(0, run.finished_at - run.started_at),
    finding_count: run.finding_count,
    new_count: run.new_count,
    reopened_count: run.reopened_count,
    fixed_count: run.fixed_count,
    tool_version: run.tool_version,
    error: run.status === 'failed' ? run.error : null,
    unavailable_reason: run.status === 'unavailable' ? run.error : null,
    not_evaluated: run.not_evaluated ?? [],
  };
}

/**
 * Map a persisted finding row to its public DTO, stripping internal persistence
 * markers (`last_scan_id`) so an implementation detail never leaks into the API
 * contract.
 */
export function toFindingDto(row: SecurityFindingRow): SecurityFindingDto {
  // Explicit projection (not a `{ last_scan_id, ...rest }` omit) so an unused
  // binding never trips noUnusedLocals, and so adding a future internal column
  // doesn't silently leak through a spread.
  return {
    id: row.id,
    project_id: row.project_id,
    ecosystem: row.ecosystem,
    package_name: row.package_name,
    package_version: row.package_version,
    advisory_id: row.advisory_id,
    severity: row.severity,
    summary: row.summary,
    fixed_version: row.fixed_version,
    advisory_url: row.advisory_url,
    manifest_path: row.manifest_path,
    status: row.status,
    first_seen_at: row.first_seen_at,
    last_seen_at: row.last_seen_at,
    scan_ref: row.scan_ref,
    category: 'dependency',
  };
}

export interface SecurityAuditRouteOptions {
  /** Override the store (tests). Defaults to one bound to the shared db. */
  store?: SecurityAuditStore;
  /** Override the scanner findings store (tests). Defaults to the shared db. */
  scanStore?: ScanFindingsStore;
  /** Override the advisory source (tests). Defaults to OSV over the network. */
  advisorySource?: AdvisorySource;
  /** Override the scan orchestrator (tests). Defaults to {@link runSecurityScan}. */
  runScan?: typeof runSecurityScan;
  /** Override session dispatch (tests). Defaults to {@link dispatchSecurityFixSession}. */
  dispatchFixSession?: typeof dispatchSecurityFixSession;
  /** Override scanner-finding dispatch (tests). Defaults to {@link dispatchScanFindingFixSession}. */
  dispatchScanFixSession?: typeof dispatchScanFindingFixSession;
  /** Override the category batch dispatch (tests). Defaults to {@link dispatchScanBatchFixSession}. */
  dispatchScanBatchSession?: typeof dispatchScanBatchFixSession;
  /** Overrides for full scans (tests): scanners, export, card, clock. */
  runAllDeps?: Partial<RunAllDeps>;
  /** Engine availability override (tests). Defaults to {@link checkSecurityTools}. */
  checkTools?: typeof checkSecurityTools;
}

export default function createSecurityAuditRoutes(
  deps: RouteDeps,
  opts: SecurityAuditRouteOptions = {},
): Router {
  const router = Router();
  // Lazily bind the store so tests that never exercise these routes don't
  // force a db handle; in production getDb() is initialised before mount.
  let boundStore: SecurityAuditStore | null = opts.store ?? null;
  const store = (): SecurityAuditStore => {
    if (!boundStore) boundStore = createSecurityAuditStore(getDb());
    return boundStore;
  };
  let boundScanStore: ScanFindingsStore | null = opts.scanStore ?? null;
  const scanStore = (): ScanFindingsStore => {
    if (!boundScanStore) boundScanStore = createScanFindingsStore(getDb());
    return boundScanStore;
  };
  const advisorySource: AdvisorySource = opts.advisorySource ?? new OsvAdvisorySource();
  const runScan = opts.runScan ?? runSecurityScan;
  const dispatchFixSession = opts.dispatchFixSession ?? dispatchSecurityFixSession;
  const dispatchScanFixSession = opts.dispatchScanFixSession ?? dispatchScanFindingFixSession;
  const dispatchScanBatchSession = opts.dispatchScanBatchSession ?? dispatchScanBatchFixSession;
  const checkTools = opts.checkTools ?? checkSecurityTools;

  // Dispatch collaborators, shared by the per-finding Fix route, the batch
  // "fix all by severity" route, and the scan-path Autofix so all three
  // converge on the same behavior: hand the findings to an agent session (bump
  // + re-resolve lockfile + tests), which Finalize then turns into a PR — or
  // an auto-merged PR when the project opted into that.
  const dispatchDeps = () => ({
    stmts: deps.stmts,
    config: deps.config,
    findAgent: deps.findAgent,
    handleChat: deps.handleChat,
    broadcast: deps.broadcast,
  });

  const dispatchFix = (
    project: Project,
    findings: SecurityFindingRow[],
    ownerUserId: string | null,
  ) =>
    dispatchFixSession(dispatchDeps(), {
      project,
      findings,
      ownerUserId,
      // Same PR-vs-auto-merge choice the unattended scans honour, so a manual
      // Fix click behaves like the automatic one for the same project.
      automation: resolveSecurityFixAutomation(project),
    });

  const fixCategories = (
    project: Project,
    categories: FixableCategory[],
    ownerUserId: string | null,
    filter: { minSeverity?: Severity | null; confirmedByRuns?: ReadonlySet<string> } = {},
  ) =>
    dispatchCategoryFixes(dispatchDeps(), {
      project,
      categories,
      ...filter,
      ownerUserId,
      automation: resolveSecurityFixAutomation(project),
      store: store(),
      scanStore: scanStore(),
      dispatchDependency: dispatchFixSession,
      dispatchScanBatch: dispatchScanBatchSession,
    });

  // Project ACCESS (view) is enforced upstream by the project-visibility gate
  // mounted at `/api/projects/:projectId` (server/project-visibility-middleware.ts),
  // which 404-masks projects the caller can't view BEFORE this router runs — so a
  // caller cannot list/scan/dismiss findings for a project they can't see. The
  // mutating endpoints below additionally require the Admin role (see
  // requireRole), matching the git-host repo-mutation convention: a mere viewer
  // must not be able to trigger scans/cards or dismiss/suppress security findings.
  const findProjectOr404 = (req: Request, res: Response): Project | null => {
    const project = deps.findProject(req.params.projectId as string);
    if (!project) {
      res.status(404).json({ error: 'Project not found' });
      return null;
    }
    return project;
  };

  type FindingsFilter = { status?: ScanFinding['status']; category?: SecurityRunCategory };

  const scannedFindings = (projectId: string, { status, category }: FindingsFilter) => ({
    findings: [
      ...(!category || category === 'dependency'
        ? store()
            .listFindings(projectId, status ? { status } : undefined)
            .map(toFindingDto)
        : []),
      ...(category === 'dependency'
        ? []
        : scanStore().listFindings(projectId, { status, category }).map(toScanFindingDto)),
    ],
    openCounts: store().countOpenBySeverity(projectId),
    scanCounts: scanStore().countOpenByCategory(projectId),
  });

  const reconciledFindings = (
    projectId: string,
    wires: NonNullable<ReturnType<typeof findingWires>>,
    { status, category }: FindingsFilter,
  ) => {
    const all = scannedFindings(projectId, {}).findings.map((finding) => {
      const wire = wires.get(finding.id);
      return wire ? { ...finding, ...wire, status: statusOfState(wire.tracking.state) } : finding;
    });
    const openCounts = emptySeverityCounts();
    const scanCounts = Object.fromEntries(
      SCAN_CATEGORIES.map((c) => [c, emptySeverityCounts()]),
    ) as CategorySeverityCounts;
    for (const finding of all) {
      if (finding.status !== 'open') continue;
      const counts = finding.category === 'dependency' ? openCounts : scanCounts[finding.category];
      counts[finding.severity in counts ? finding.severity : 'unknown'] += 1;
    }
    const findings = all.filter(
      (f) => (!status || f.status === status) && (!category || f.category === category),
    );
    return { findings, openCounts, scanCounts };
  };

  router.get('/api/projects/:projectId/security-audit/findings', (req: Request, res: Response) => {
    const project = findProjectOr404(req, res);
    if (!project) return;
    // Validate the status filter against the enum rather than silently ignoring
    // a typo (?status=dismisssed) and returning ALL findings — which would
    // mislead the caller and diverge from the documented schema.
    const parsed = FindingsQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid query' });
    }
    const { status, category } = parsed.data;
    if (category && !securityCategoriesOf(project).includes(category)) {
      return res.status(400).json({ error: `${category} is not a category of this project` });
    }
    // Where fixes are tracked, the scans are only half of the answer: filter and count what
    // was made of both. Everywhere else the scanner tables decide, as they always did.
    const wires = findingWires(project);
    const { findings, openCounts, scanCounts } = wires
      ? reconciledFindings(project.id, wires, { status, category })
      : scannedFindings(project.id, { status, category });
    // Newest activity first across both tables; id breaks ties so the order is
    // stable between requests.
    findings.sort((a, b) => b.last_seen_at - a.last_seen_at || a.id.localeCompare(b.id));
    // openCounts keeps its dependency-only meaning for existing clients.
    const { live_site: liveSite, ...otherCounts } = scanCounts;
    const countsByCategory = {
      dependency: { ...emptySeverityCounts(), ...openCounts },
      ...otherCounts,
      ...(project.autonomy && { live_site: liveSite }),
    };
    res.json({ findings, openCounts, countsByCategory });
  });

  router.post(
    '/api/projects/:projectId/security-audit/scan',
    requireRole('Admin'),
    async (req: Request, res: Response) => {
      const project = findProjectOr404(req, res);
      if (!project) return;
      // Validate the body against the schema (mutating endpoint): a client typo
      // like { ref: 123 } or { generateCard: "false" } must 400, not silently
      // fall through to a different scan / card-generation behavior.
      const parsed = ScanRequestSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        return res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid body' });
      }
      const ref = parsed.data.ref;
      const generateCard = parsed.data.generateCard !== false;
      const createdBy = (req as AuthenticatedRequest).authUserId ?? null;
      // Autofix dispatches an agent session over the open findings AFTER the
      // scan persists them. The gating (hosted-only, explicit click vs. the
      // `securityAutoPr.enabled` opt-in, dry-run and fresh-findings rules) lives
      // in security-audit/autofix.ts so the scheduled and on-push scans behave
      // identically.
      const explicitAutofix = parsed.data.autoPr === true;
      const busy = () =>
        res.status(409).json({
          error: 'A security scan is already running for this project.',
          inProgress: securityScanInProgress(project.id) ?? undefined,
        });
      const autofixAfter = (result: {
        dryRun: boolean;
        summary: { newFindings: unknown[]; reopenedFindings: unknown[] };
      }) =>
        maybeDispatchAutofixAfterScan(
          { ...dispatchDeps(), store: store(), dispatch: dispatchFixSession },
          {
            project,
            scan: {
              dryRun: result.dryRun,
              newFindings: result.summary.newFindings.length,
              reopened: result.summary.reopenedFindings.length,
            },
            explicit: explicitAutofix,
            ownerUserId: createdBy,
          },
        );

      if (parsed.data.categories) {
        if (ref !== undefined) {
          return res.status(400).json({
            error: 'ref cannot be combined with categories; full scans read the default branch.',
          });
        }
        const categories = parsed.data.categories as SecurityRunCategory[];
        const unknown = categories.find((c) => !securityCategoriesOf(project).includes(c));
        if (unknown) {
          return res.status(400).json({ error: `${unknown} is not a category of this project` });
        }
        if (project.gitHost !== 'agenthub' && categories.some((c) => c !== 'cloud')) {
          return res.status(409).json({ error: 'Project is not Agent Hub-hosted.' });
        }
        const toFix = explicitAutofix ? categories.filter(isFixableCategory) : [];
        // The scan answers before it ends, so a fix that can never start has to
        // be refused here or the click would silently do nothing.
        if (toFix.length > 0 && !resolveSecurityFixAgentId(project)) {
          return res.status(409).json({ error: NO_FIX_AGENT_ERROR });
        }
        const started = beginSecurityScan(
          {
            stmts: deps.stmts,
            broadcast: deps.broadcast,
            advisorySource,
            store: store(),
            scanStore: scanStore(),
            runDependencyScan: runScan,
            ...opts.runAllDeps,
          },
          { project, categories, trigger: 'manual', generateCard, createdBy },
        );
        if (!started) return busy();
        void started.done
          .then((all) => {
            if (!explicitAutofix) {
              // `security-fixes.ts` starts its fixes, one session per finding.
              if (!hasAutofixSettings(project)) return;
              if (all.dependency) autofixAfter(all.dependency);
              autofixScannerTabsAfterScan(
                {
                  ...dispatchDeps(),
                  store: store(),
                  scanStore: scanStore(),
                  dispatch: dispatchFixSession,
                  dispatchScanBatch: dispatchScanBatchSession,
                },
                {
                  project,
                  scan: all,
                  ownerUserId: createdBy,
                  unattended: false,
                  log: (msg) => console.log(msg),
                  tag: 'security-audit',
                },
              );
              return;
            }
            const scope = autofixScopeAfterScan(toFix, all);
            const unconfirmed = toFix.filter((c) => !scope.categories.includes(c));
            if (unconfirmed.length > 0) {
              console.warn(
                `[security-audit] autofix in ${project.id} left out ${unconfirmed.join(', ')}: ` +
                  'the scan did not complete there',
              );
            }
            const { skipped } = fixCategories(project, scope.categories, createdBy, {
              confirmedByRuns: scope.confirmedByRuns,
            });
            for (const s of skipped) {
              console.error(
                `[security-audit] autofix of ${s.category} in ${project.id} skipped: ${s.error}`,
              );
            }
          })
          .catch((err: unknown) => {
            console.error(
              `[security-audit] scan of ${project.id} failed: ${err instanceof Error ? err.message : String(err)}`,
            );
          });
        return res.status(202).json({
          runGroupId: started.lock.runGroupId,
          startedAt: started.lock.startedAt,
          categories: started.lock.categories,
        });
      }

      // Dependency-only, synchronous: the contract the web and mobile Rescan /
      // Autofix buttons use. It holds the same per-project lock as full scans.
      const org = project.autonomy ? currentOrg() : null;
      const locked = tryWithSecurityScanLock(
        { projectId: project.id, trigger: 'manual' },
        ['dependency'],
        () =>
          runDependencyScanRecorded(
            {
              scanDeps: {
                stmts: deps.stmts,
                broadcast: deps.broadcast,
                advisorySource,
                store: store(),
              },
              scanStore: scanStore(),
              runScan,
            },
            {
              ...{ project, ref, createdBy },
              // A self-running project gets a card per finding instead.
              generateCard: generateCard && !project.autonomy?.enabled,
            },
          ),
      );
      if (!locked) return busy();
      try {
        const result = await locked.done.finally(() => {
          const { runGroupId: id, trigger, startedAt } = locked.lock;
          if (!org) return;
          runInOrg(org, () =>
            noteSecurityScan(
              project,
              { id, trigger, startedAt, categories: ['dependency'] },
              { broadcast: deps.broadcast },
            ),
          );
        });
        const autofix =
          explicitAutofix || hasAutofixSettings(project)
            ? autofixAfter(result)
            : { session: null, error: null };
        const fixSession = autofix.session;
        const fixSessionError = autofix.error;
        res.json({
          ref: result.ref,
          dryRun: result.dryRun,
          scannedManifests: result.scannedManifests,
          failedManifests: result.failedManifests,
          truncated: result.truncated,
          dependencyCount: result.dependencyCount,
          vulnerableFindings: result.vulnerableFindings,
          newFindings: result.summary.newFindings.length,
          reopened: result.summary.reopenedFindings.length,
          updated: result.summary.updated,
          fixed: result.summary.fixed,
          suppressed: result.summary.suppressed,
          cardId: result.cardId,
          fixSession,
          fixSessionError,
        });
      } catch (err: unknown) {
        if (err instanceof SecurityScanError) {
          // bad_ref is a client mistake (typo'd ref) → 400; not-hosted / empty
          // repo are state conflicts → 409.
          const status = err.code === 'bad_ref' ? 400 : 409;
          return res.status(status).json({ error: err.message });
        }
        const msg = err instanceof Error ? err.message : String(err);
        res.status(500).json({ error: `Scan failed: ${msg.split('\n')[0]}` });
      }
    },
  );

  router.get(
    '/api/projects/:projectId/security-audit/runs',
    async (req: Request, res: Response) => {
      const project = findProjectOr404(req, res);
      if (!project) return;
      try {
        const latest = scanStore().latestRuns(project.id).map(toScanRunDto);
        const categories = Object.fromEntries(
          securityCategoriesOf(project).map((c) => [
            c,
            {
              enabled: securityCategoryEnabled(project, c),
              latest: latest.filter((r) => r.category === c),
            },
          ]),
        );
        const tools = await checkTools(project);
        res.json({ inProgress: securityScanInProgress(project.id), categories, tools });
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        res.status(500).json({ error: `Could not read scan runs: ${msg.split('\n')[0]}` });
      }
    },
  );

  router.post(
    '/api/projects/:projectId/security-audit/findings/:id/fix',
    requireRole('Admin'),
    async (req: Request, res: Response) => {
      const project = findProjectOr404(req, res);
      if (!project) return;
      const id = req.params.id as string;
      const createdBy = (req as AuthenticatedRequest).authUserId ?? null;
      // On a self-running project the finding has a card, and its one session goes there.
      const own = await fixFindingForPerson(deps, project, id, createdBy);
      if (own) {
        if (!own.ok) return res.status(409).json({ error: own.error });
        const session = deps.stmts.getSession.get(own.sessionId) as SessionRow;
        return res.status(own.reused ? 200 : 201).json({
          ...{ sessionId: own.sessionId, agentId: session.agent_id, findingCount: 1 },
          ...{ reused: own.reused, session, cardId: own.cardId },
        });
      }
      // Ids are uuids from two tables, resolved the same way as dismiss. A
      // scanner finding gets a session of its own; a dependency finding keeps
      // the batch flow below.
      const finding = store().getFinding(project.id, id);
      const scanFinding = finding ? null : scanStore().getFinding(project.id, id);
      if (scanFinding) {
        if (scanFinding.status !== 'open') {
          return res.status(409).json({
            error: `Finding is ${scanFinding.status}; only open findings can be fixed.`,
          });
        }
        if (isHubManagedRule(scanFinding.rule_id)) {
          return res
            .status(409)
            .json({ error: 'Agent Hub manages this certificate, so no session can repair it.' });
        }
        if (scanFinding.category === 'cloud') {
          return res.status(409).json({
            error: 'Cloud findings are fixed in AWS, not by an agent session.',
            guidance: cloudFindingFixGuidance(scanFinding),
          });
        }
        if (project.gitHost !== 'agenthub') {
          return res.status(409).json({ error: 'Project is not Agent Hub-hosted.' });
        }
        const refusal = scanFindingFixProjectRefusal(project);
        if (refusal) return res.status(409).json({ error: refusal });
        const dispatched = dispatchScanFixSession(dispatchDeps(), {
          project,
          finding: scanFinding,
          ownerUserId: createdBy,
          automation: resolveSecurityFixAutomation(project),
        });
        if (!dispatched) return res.status(409).json({ error: NO_FIX_AGENT_ERROR });
        return res.status(dispatched.reused ? 200 : 201).json({
          sessionId: dispatched.sessionId,
          agentId: dispatched.agentId,
          findingCount: dispatched.findingCount,
          reused: dispatched.reused,
          session: dispatched.session,
          cardId: dispatched.cardId,
        });
      }
      // Findings only exist for Hub-hosted repos. A session resolves any
      // ecosystem (npm + pip), so the npm-only / native-PR gates the old bump-PR
      // path needed are gone — the session commits and Finalize opens the PR.
      if (project.gitHost !== 'agenthub') {
        return res.status(409).json({ error: 'Project is not Agent Hub-hosted.' });
      }
      if (!finding) return res.status(404).json({ error: 'Finding not found' });
      if (finding.status !== 'open') {
        return res
          .status(409)
          .json({ error: `Finding is ${finding.status}; only open findings can be fixed.` });
      }

      // Hand the agent EVERY open finding for the project (not just the clicked
      // row): the session resolves them in one branch → one PR, matching the
      // "all fixes together" model and avoiding a per-package session pile-up.
      const open = selectFixableFindings(store().listFindings(project.id, { status: 'open' }));
      const dispatched = dispatchFix(project, open, createdBy);
      if (!dispatched) {
        return res.status(409).json({ error: NO_FIX_AGENT_ERROR });
      }
      // 200 when an already-running fix session was reused (idempotency guard),
      // 201 when a new one was started.
      res.status(dispatched.reused ? 200 : 201).json({
        sessionId: dispatched.sessionId,
        agentId: dispatched.agentId,
        findingCount: dispatched.findingCount,
        reused: dispatched.reused,
        session: dispatched.session,
      });
    },
  );

  // Batch fix: one session per requested category over its open findings,
  // optionally narrowed to a severity threshold.
  //
  //   {}                                      → open dependency findings
  //   { categories: ['code'] }                → open code findings
  //   { minSeverity: 'high' }                 → critical AND high (threshold)
  //
  // Threshold (vs. exact-severity) semantics are deliberate: you would never
  // want to fix all high while leaving the more-urgent criticals stranded. Same
  // Admin / Hub-hosted gate as the per-finding Fix route.
  router.post(
    '/api/projects/:projectId/security-audit/fix',
    requireRole('Admin'),
    (req: Request, res: Response) => {
      const project = findProjectOr404(req, res);
      if (!project) return;
      if (project.gitHost !== 'agenthub') {
        return res.status(409).json({ error: 'Project is not Agent Hub-hosted.' });
      }
      const parsed = BatchFixRequestSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        return res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid body' });
      }
      const { sessions, skipped } = fixCategories(
        project,
        parsed.data.categories ?? ['dependency'],
        (req as AuthenticatedRequest).authUserId ?? null,
        { minSeverity: parsed.data.minSeverity ?? null },
      );
      const first = sessions[0];
      if (!first && skipped[0]) {
        return res.status(409).json({ error: skipped[0].error });
      }
      // 201 when any session is new. Nothing to fix, or only running sessions
      // reused, is a 200 and not an error.
      res.status(sessions.some((s) => !s.reused) ? 201 : 200).json({
        sessionId: first?.sessionId ?? null,
        agentId: first?.agentId ?? null,
        findingCount: first?.findingCount ?? 0,
        reused: first?.reused ?? false,
        session: first?.session ?? null,
        sessions: sessions.map(({ session: _row, ...rest }) => rest),
        skipped,
      });
    },
  );

  router.post(
    '/api/projects/:projectId/security-audit/findings/:id/dismiss',
    requireRole('Admin'),
    (req: Request, res: Response) => {
      const project = findProjectOr404(req, res);
      if (!project) return;
      const parsed = DismissRequestSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        return res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid body' });
      }
      const createdBy = (req as AuthenticatedRequest).authUserId ?? null;
      const id = req.params.id as string;
      // Ids are uuids from two tables; try the dependency table first, then the
      // scanner table.
      const updated = store().dismissFinding({
        projectId: project.id,
        id,
        reason: parsed.data.reason ?? null,
        createdBy,
        suppress: parsed.data.suppress !== false,
      });
      if (updated) {
        syncSecurityFindings(project, { broadcast: deps.broadcast });
        return res.json(toFindingDto(updated));
      }
      const scanUpdated = scanStore().dismissFinding({
        projectId: project.id,
        id,
        reason: parsed.data.reason ?? null,
        dismissedBy: createdBy,
      });
      if (!scanUpdated) return res.status(404).json({ error: 'Finding not found' });
      syncSecurityFindings(project, { broadcast: deps.broadcast });
      res.json(toScanFindingDto(scanUpdated));
    },
  );

  return router;
}
