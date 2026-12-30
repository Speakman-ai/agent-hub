import { configureToolErrorProjectResolver } from './tool-errors-store.js';
import { configureRemoteWikiProjectResolver } from './remote-wiki-context.js';
import { buildStarterContextFiles } from './project-context-starters.js';
import {
  readFileSync,
  writeFileSync,
  renameSync,
  existsSync,
  mkdirSync,
  rmSync,
  readdirSync,
  cpSync,
} from 'fs';
import { execSync } from 'child_process';
import path from 'path';
import config from './config.js';
import { getDb, getStmts } from './db.js';
import { removeStaleMcpConfigFiles } from './hooks.js';
import { resolveProjectSkillsDir, setProjectSkillsDataDir } from './project-skill-paths.js';
import { resolveProjectBrandingDir, setProjectBrandingDataDir } from './project-branding.js';
import {
  getProjectMode,
  getWorkflowWorkspaceDir,
  isPlaceholderWorkflowCwd,
} from './project-mode.js';
import type { Project, Agent, EnrichedAgent, AgentLookup } from './types.js';
import {
  buildReviewerAgentSystemPrompt,
  buildReviewerIdentityMarkdown,
  reviewerSystemPromptIsStale,
} from './reviewer-agent-prompt.js';
import {
  QA_AGENT_COLOR,
  QA_AGENT_ROLE,
  buildQaAgentSystemPrompt,
  buildQaIdentityMarkdown,
  qaAgentId,
} from './qa-agent-prompt.js';
import { isInternalSystemProject } from '../shared/utils/hub.js';
import { mayChangeRecordedFolder } from './own-folders.js';
export { deleteProjectSkillsDir, resolveProjectSkillsDir } from './project-skill-paths.js';

// Mutable state
let PROJECTS_PATH: string = path.join(config.dataDir, 'projects.json');
let projects: Project[] = [];

// Bootstrap

/**
 * Hidden workspaces of the business organization feature this server no longer
 * has: tagged `workspaceKind: 'organization'`, with ids under a reserved prefix
 * that user project ids cannot produce. Every way into the registry drops them.
 */
function isOrganizationWorkspace(entry: unknown): boolean {
  if (!entry || typeof entry !== 'object') return false;
  const { workspaceKind, id } = entry as { workspaceKind?: unknown; id?: unknown };
  return (
    workspaceKind === 'organization' || (typeof id === 'string' && id.startsWith('__organization_'))
  );
}

function withoutOrganizationWorkspaces(list: Project[]): Project[] {
  return list.filter((entry) => !isOrganizationWorkspace(entry));
}

/** Parse a projects.json registry; dropped entries leave the file on the next save. */
function readProjectsFile(filePath: string): Project[] {
  const raw = JSON.parse(readFileSync(filePath, 'utf-8')) as unknown;
  if (!Array.isArray(raw)) return raw as Project[];
  return withoutOrganizationWorkspaces(raw as Project[]);
}

function initProjects(dataDir?: string): void {
  if (dataDir) {
    setProjectSkillsDataDir(dataDir);
    setProjectBrandingDataDir(dataDir);
    PROJECTS_PATH = path.join(dataDir, 'projects.json');
  }
  if (!existsSync(PROJECTS_PATH)) {
    mkdirSync(path.dirname(PROJECTS_PATH), { recursive: true });
    writeFileSync(PROJECTS_PATH, '[]', 'utf-8');
  }
  projects = readProjectsFile(PROJECTS_PATH);
  hydrateProjects();
  migrateWorkflowProjectWorkspaces();
  migrateProjectSkillDirectories();
  migrateProjectBrandingDirectories();
  migrateWebhookRepoToProject();
  migrateAgentMcpServers();
  migrateStaleMcpConfigFiles();
}

/**
 * Repoint existing workflow (no-code) projects whose `cwd` is a legacy
 * placeholder (`/tmp`, empty, or `config.defaultCwd`) at their durable
 * managed workspace dir, and create it on disk. Older workflow-create
 * paths stamped `/tmp` — shared across projects, wiped on reboot — so
 * without this backfill a no-code project made before the fix keeps
 * scattering agent resources into `/tmp`. Only known placeholders are
 * touched; a cwd the user set deliberately is left alone. Persists once if
 * anything changed.
 */
function migrateWorkflowProjectWorkspaces(): void {
  let changed = false;
  for (const p of projects) {
    if (getProjectMode(p) !== 'workflow') continue;
    if (!isPlaceholderWorkflowCwd(p.cwd, config.defaultCwd)) continue;
    const workspaceDir = getWorkflowWorkspaceDir(getProjectDataDir(p.id));
    try {
      mkdirSync(workspaceDir, { recursive: true });
    } catch (err) {
      console.warn(
        `[project-model] Failed to create workflow workspace for "${p.id}": ${(err as Error).message}`,
      );
      continue;
    }
    if (p.cwd !== workspaceDir) {
      p.cwd = workspaceDir;
      changed = true;
      console.log(`[project-model] Repointed workflow project "${p.id}" cwd to ${workspaceDir}`);
    }
  }
  if (changed) {
    try {
      saveProjects();
    } catch (err) {
      console.warn(
        `[project-model] Failed to persist workflow workspace migration: ${(err as Error).message}`,
      );
    }
  }
}

/**
 * Scrub the retired `Agent.mcpServers` field out of persisted agents.
 *
 * The MCP subsystem was deleted. Dropping the TypeScript
 * property stops new writes but does nothing to `projects.json`, which is
 * parsed with `JSON.parse` and re-serialized wholesale — unknown keys ride
 * along untouched. On an install that ever configured a per-agent server
 * that means the stored map (including any `env` values, which were kept in
 * plaintext here, unlike the encrypted per-user registry) survives every
 * boot AND is still handed to clients by the agent read routes, which
 * serialize the same objects.
 *
 * Runs on every boot, persists only when it actually removed something, so
 * the steady state is a no-op. Safe to delete once installs have aged past
 * the removal release.
 */
function migrateAgentMcpServers(): void {
  let removed = 0;
  for (const project of projects) {
    for (const agent of project.agents || []) {
      const raw = agent as unknown as Record<string, unknown>;
      if (raw.mcpServers === undefined) continue;
      delete raw.mcpServers;
      removed++;
    }
  }
  if (removed === 0) return;
  try {
    saveProjects();
    console.log(
      `[Migration] ✓ Removed retired mcpServers config from ${removed} agent(s) in projects.json`,
    );
  } catch (err) {
    console.warn(`[project-model] Failed to persist mcpServers scrub: ${(err as Error).message}`);
  }
}

/**
 * Remove plaintext MCP config files left in known project and session
 * worktrees by the retired Claude spawn path. The session table retains the
 * worktree cwd even after a session ends, so it gives the upgrade migration a
 * bounded list of historical worktrees to clean without recursively walking
 * arbitrary user directories.
 *
 * The operation is intentionally best-effort and idempotent. A missing or
 * inaccessible worktree must not prevent the server from starting.
 */
function migrateStaleMcpConfigFiles(): void {
  const cwds = projects.map((project) => project.cwd).filter(Boolean);
  try {
    const rows = getDb()
      .prepare('SELECT worktree_path FROM sessions WHERE worktree_path IS NOT NULL')
      .all() as Array<{ worktree_path: string | null }>;
    cwds.push(...rows.map((row) => row.worktree_path).filter((cwd): cwd is string => Boolean(cwd)));
  } catch {
    // Fresh/legacy databases may not have the sessions table yet.
  }
  removeStaleMcpConfigFiles(cwds.filter(mayChangeRecordedFolder));
}

// Core accessors

function getProjects(): Project[] {
  return projects;
}

function setProjects(p: Project[]): void {
  projects = withoutOrganizationWorkspaces(p);
}

function getProjectsPath(): string {
  return PROJECTS_PATH;
}

// Computed data-dir helpers

function getProjectDataDir(projectId: string): string {
  return path.join(config.projectsDir, projectId);
}

/**
 * The single source of truth for a project's **writable** skills directory
 * (`<active data dir>/project-skills/<projectId>`). Every project-skill read and write path must
 * derive the directory through here so the list endpoint never disagrees with
 * the create/update/delete endpoints.
 *
 * This intentionally lives under the central Hub data dir rather than the
 * operational project workspace (`project.ahw`). Hosted/restart flows may
 * recreate workspace directories, but project-authored skills are user data and
 * must survive with the rest of the instance state.
 */
function resolveLegacyProjectSkillsDir(project: { id: string; ahw?: string }): string {
  const base = project.ahw || (project.id ? getProjectDataDir(project.id) : '');
  return base ? path.join(base, 'skills') : '';
}

function copyMissingDirectoryEntries(srcDir: string, destDir: string): boolean {
  if (!existsSync(srcDir)) return false;
  mkdirSync(destDir, { recursive: true });
  let copied = false;
  for (const entry of readdirSync(srcDir, { withFileTypes: true })) {
    const src = path.join(srcDir, entry.name);
    const dest = path.join(destDir, entry.name);
    if (existsSync(dest)) continue;
    cpSync(src, dest, { recursive: true });
    copied = true;
  }
  return copied;
}

function migrateProjectSkillDirectories(): void {
  for (const project of projects) {
    const canonicalDir = resolveProjectSkillsDir(project);
    const legacyDir = resolveLegacyProjectSkillsDir(project);
    if (!canonicalDir || !legacyDir || canonicalDir === legacyDir) continue;
    try {
      if (copyMissingDirectoryEntries(legacyDir, canonicalDir)) {
        console.log(
          `[skills] Migrated project skills for "${project.id}" from ${legacyDir} to ${canonicalDir}`,
        );
      }
    } catch (err) {
      console.warn(
        `[skills] Failed to migrate project skills for "${project.id}": ${(err as Error).message}`,
      );
    }
  }
}

/**
 * Move per-project email-logo branding files out of the ephemeral workspace
 * dir (`config.projectsDir/<id>/branding`, i.e. legacy `project.ahw/branding`)
 * into the durable data dir (`<dataDir>/project-branding/<id>`). The workspace
 * tree is separately bind-mounted and recreated by hosted restart/redeploy
 * flows, which wiped every project's logo bytes on restart while the
 * `projects.json` metadata (durable) kept dangling at the missing files —
 * emails then silently fell back to the global logo. Mirrors
 * `migrateProjectSkillDirectories`; idempotent (copies only missing entries).
 */
function migrateProjectBrandingDirectories(): void {
  for (const project of projects) {
    const canonicalDir = resolveProjectBrandingDir(project.id);
    const legacyDir = path.join(getProjectDataDir(project.id), 'branding');
    if (!canonicalDir || canonicalDir === legacyDir) continue;
    try {
      if (copyMissingDirectoryEntries(legacyDir, canonicalDir)) {
        console.log(
          `[branding] Migrated project email logo for "${project.id}" from ${legacyDir} to ${canonicalDir}`,
        );
      }
    } catch (err) {
      console.warn(
        `[branding] Failed to migrate project branding for "${project.id}": ${(err as Error).message}`,
      );
    }
  }
}

function hydrateProjects(): void {
  for (const p of projects) {
    p.ahw = getProjectDataDir(p.id);
  }
  warnOnMissingProjectCwds();
}

// Surface projects whose `cwd` doesn't exist on this host/container at boot.
// We don't auto-create here — chat.ts has a lazy pre-spawn ensure step that
// is the actual self-heal — but logging at startup makes misconfigurations
// (e.g. host-style paths inside an ECR container) visible immediately
// instead of only failing on the user's first chat turn.
function warnOnMissingProjectCwds(): void {
  for (const p of projects) {
    if (!p.cwd) continue;
    if (!existsSync(p.cwd)) {
      console.warn(
        `[project-model] project "${p.id}" cwd does not exist: ${p.cwd} ` +
          `(will be auto-created on first chat spawn; update projects.json or Settings → Project to silence)`,
      );
    }
  }
}

// Persistence

function saveProjects(): void {
  writeProjectsFile(PROJECTS_PATH, projects);
}

function writeProjectsFile(filePath: string, list: Project[]): void {
  const toSave = list.map((p) => {
    const { ahw: _ahw, ...rest } = p;
    return rest;
  });
  const temporary = `${filePath}.tmp`;
  writeFileSync(temporary, JSON.stringify(toSave, null, 2) + '\n', { flush: true });
  renameSync(temporary, filePath);
}

/** All projects of the organization in `dataDir`, also while another one is active. */
function listProjectsIn(dataDir: string): Project[] {
  const filePath = path.join(dataDir, 'projects.json');
  if (filePath === PROJECTS_PATH) return projects;
  return existsSync(filePath) ? readProjectsFile(filePath) : [];
}

/** A project of the organization in `dataDir`, also while another one is active. */
function findProjectIn(dataDir: string, projectId: string): Project | null {
  const filePath = path.join(dataDir, 'projects.json');
  if (filePath === PROJECTS_PATH) return findProject(projectId);
  if (!existsSync(filePath)) return null;
  const project = readProjectsFile(filePath).find((p) => p.id === projectId);
  return project ? { ...project, ahw: getProjectDataDir(projectId) } : null;
}

/** Change such a project and store it. `change` calls `save`. Does nothing when it is gone. */
function changeProjectIn(
  dataDir: string,
  projectId: string,
  change: (project: Project, save: () => void) => void,
): void {
  const filePath = path.join(dataDir, 'projects.json');
  const active = filePath === PROJECTS_PATH;
  if (!active && !existsSync(filePath)) return;
  const list = active ? projects : readProjectsFile(filePath);
  const project = list.find((p) => p.id === projectId);
  if (project) change(project, () => writeProjectsFile(filePath, list));
}

function reloadProjects(dataDir: string): void {
  setProjectSkillsDataDir(dataDir);
  setProjectBrandingDataDir(dataDir);
  PROJECTS_PATH = path.join(dataDir, 'projects.json');
  if (!existsSync(PROJECTS_PATH)) {
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(PROJECTS_PATH, '[]', 'utf-8');
  }
  projects = readProjectsFile(PROJECTS_PATH);
  hydrateProjects();
  migrateWorkflowProjectWorkspaces();
  migrateProjectSkillDirectories();
  migrateProjectBrandingDirectories();
  // Also run on reload, not just initProjects: an org that never happens to be
  // the boot-active one only ever reaches this path (performOrgSwitch calls
  // initDb then reloadProjects). Without it, that org's DB would keep a legacy
  // webhook_configs table forever, un-consumed and un-dropped. Idempotent — a
  // single SELECT that throws immediately once the table is gone.
  migrateWebhookRepoToProject();
  migrateAgentMcpServers();
  migrateStaleMcpConfigFiles();
  // Docs are no longer auto-seeded, Intake is retired, and Reviewer creation is
  // limited to explicit GitHub/hosting flows. Context files are still seeded so
  // projects always have SOUL.md/AGENTS.md/etc. on disk.
  ensureContextFiles();
}

// Migration

interface RawProject {
  id: string;
  ahw?: string;
  [key: string]: unknown;
}

function migrateAhwDirectories(): void {
  const raw = JSON.parse(readFileSync(PROJECTS_PATH, 'utf-8')) as RawProject[];
  let migrated = false;

  for (const p of raw) {
    const oldAhw = p.ahw;
    const newDataDir = getProjectDataDir(p.id);

    if (!oldAhw) continue;
    if (oldAhw !== newDataDir && existsSync(oldAhw)) {
      console.log(`[Migration] Migrating ahw for project "${p.id}": ${oldAhw} → ${newDataDir}`);
      try {
        mkdirSync(newDataDir, { recursive: true });
        execSync(`cp -rn "${oldAhw}/"* "${newDataDir}/" 2>/dev/null || true`, { stdio: 'pipe' });
        execSync(`cp -rn "${oldAhw}/".[!.]* "${newDataDir}/" 2>/dev/null || true`, {
          stdio: 'pipe',
        });
        console.log(`[Migration] ✓ Copied files for "${p.id}"`);
      } catch (err) {
        console.error(`[Migration] Failed to copy files for "${p.id}":`, (err as Error).message);
      }
    }

    if (p.ahw) {
      delete p.ahw;
      migrated = true;
    }
  }

  if (migrated) {
    writeFileSync(PROJECTS_PATH, JSON.stringify(raw, null, 2) + '\n');
    console.log('[Migration] ✓ Removed ahw field from projects.json');
    projects = readProjectsFile(PROJECTS_PATH);
    hydrateProjects();
  }
}

/**
 * One-shot upgrade migration: copy a project's GitHub repo association out of
 * the legacy `webhook_configs.repo_url` column into `project.githubRepo`.
 *
 * GitHub App + inbound-webhook infrastructure was removed. Before
 * that, a project's GitHub repo could live ONLY in `webhook_configs` (set when
 * the operator registered an inbound webhook and never mirrored to
 * `project.githubRepo`). The webhook read path is gone, so an instance
 * upgrading from a webhook-era config would otherwise silently lose its repo
 * association — and with it reviewer seeding, since `ensureReviewerAgents`
 * keys off `project.githubRepo`.
 *
 * `webhook_configs` has no bootstrap DDL any more, so this is the last read
 * it will ever get: we consume the rows and then drop the table in the same
 * pass. That keeps the upgrade path alive for a webhook-era install while
 * guaranteeing the table doesn't linger forever. We read it raw rather than
 * via a prepared statement because the rest of the webhook DB layer was
 * deleted with the feature.
 *
 * Idempotent across boots: after the first run the table is gone, the SELECT
 * throws "no such table", and the function returns immediately. It also never
 * overwrites an existing `project.githubRepo`.
 */
function migrateWebhookRepoToProject(): void {
  const db = getDb();
  let rows: Array<{ project_id: string; repo_url: string | null }> = [];
  try {
    rows = db
      .prepare('SELECT project_id, repo_url FROM webhook_configs ORDER BY created_at DESC')
      .all() as Array<{ project_id: string; repo_url: string | null }>;
  } catch {
    // Legacy table missing (fresh install, or already migrated + dropped).
    return;
  }

  let migrated = false;
  for (const wh of rows) {
    const project = findProject(wh.project_id);
    if (!project) continue;
    if (project.githubRepo) continue;

    // Accept both web/HTTPS (github.com/owner/repo) and SSH
    // (git@github.com:owner/repo) URL shapes, with an optional `.git` clone
    // suffix. Downstream GitHub calls + project UI expect a normalized
    // `owner/repo`, so strip a trailing `.git` rather than letting it leak
    // into `project.githubRepo` (e.g. a clone URL like
    // https://github.com/acme/widgets.git must migrate to "acme/widgets").
    const match = wh.repo_url?.match(/github\.com[/:]([^/]+\/[^/]+?)(?:\.git)?(?:[/?#]|$)/);
    if (!match) continue;

    project.githubRepo = match[1];
    migrated = true;
    console.log(
      `[Migration] Set githubRepo="${project.githubRepo}" on project "${project.id}" from legacy webhook config`,
    );
  }

  if (migrated) {
    saveProjects();
    console.log('[Migration] ✓ Migrated legacy webhook repo URLs to project.githubRepo');
  }

  try {
    db.exec('DROP TABLE IF EXISTS webhook_configs');
  } catch (err) {
    console.warn('[Migration] DROP TABLE webhook_configs failed:', (err as Error).message);
  }
}

// Lookup helpers

function allAgents(): EnrichedAgent[] {
  return projects.flatMap((p) =>
    p.agents.map(
      (a): EnrichedAgent => ({
        ...a,
        projectId: p.id,
        projectName: p.name,
        cwd: p.cwd,
        ahw: p.ahw,
        workspace: p.ahw,
      }),
    ),
  );
}

function findAgent(agentId: string): AgentLookup | null {
  for (const p of projects) {
    const a = p.agents.find((ag) => ag.id === agentId);
    if (a) return { project: p, agent: a };
  }
  return null;
}

function findProject(projectId: string): Project | null {
  return projects.find((p) => p.id === projectId) || null;
}

function getEnrichedAgent(agentId: string): EnrichedAgent | null {
  const found = findAgent(agentId);
  if (!found) return null;
  const { project, agent } = found;
  return {
    ...agent,
    projectId: project.id,
    projectName: project.name,
    cwd: project.cwd,
    ahw: project.ahw,
    workspace: project.ahw,
  };
}

// Auto-create helpers

/**
 * RETIREMENT SWEEP — "Ticket Intake" agents (role: 'intake') are decommissioned
 * platform-wide. They are no longer auto-created (this function never seeds),
 * AND any pre-existing intake agent left in a project's roster is purged here
 * so legacy projects stop exposing and running their old Ticket Intake agents.
 *
 * Runs on startup (server/index.ts) and is re-invoked on project create /
 * onboard (server/routes/projects.ts) as an idempotent global sweep. Mirrors
 * the hard-delete cleanup in the `DELETE /api/agents/:id` handler: it wipes every child DB row
 * keyed by the agent (sessions cascade messages/skill_invocations/etc. via FK
 * ON DELETE CASCADE), removes the on-disk workspace, then drops the agent (and
 * any stale sub-agent refs) from projects.json.
 *
 * Intake agents carry no heartbeat config, so there is no scheduled task to
 * unschedule here (and importing `heartbeat.js` would introduce an import
 * cycle). If a DB wipe fails for an agent, its roster entry is intentionally
 * left in place so the next sweep retries rather than orphaning child rows.
 */
function retireIntakeAgents(): void {
  let changed = false;
  for (const project of projects) {
    const intakeAgents = (project.agents || []).filter((a) => a.role === 'intake');
    if (intakeAgents.length === 0) continue;

    const removedIds = new Set<string>();
    for (const agent of intakeAgents) {
      const agentId = agent.id;

      // 1. Atomically wipe every child row keyed by this agent.
      try {
        const stmts = getStmts();
        getDb().transaction(() => {
          stmts.deleteSessionsByAgent.run(agentId);
          stmts.deleteHeartbeatLogsByAgent.run(agentId);
          stmts.deleteSlackMessagesByAgent.run(agentId);
          stmts.deleteSessionAgentsByAgent.run(agentId);
          stmts.deleteActiveTasksByAgent.run(agentId);
          stmts.deleteAgentSkillOverridesByAgent.run(agentId);
        })();
      } catch (e) {
        console.error(
          `[Intake Retire] DB cleanup failed for "${agentId}"; leaving roster entry for a later sweep:`,
          e,
        );
        continue;
      }

      // 2. Best-effort: remove the on-disk agent workspace.
      try {
        const agentDir = path.join(getProjectDataDir(project.id), 'agents', agentId);
        if (existsSync(agentDir)) {
          rmSync(agentDir, { recursive: true, force: true });
        }
      } catch (e) {
        console.error(`[Intake Retire] workspace removal failed for "${agentId}":`, e);
      }

      removedIds.add(agentId);
      console.log(
        `[Intake Retire] Removed retired intake agent "${agentId}" from project "${project.id}"`,
      );
    }

    if (removedIds.size === 0) continue;

    // 3. Drop the retired agents from the roster.
    project.agents = (project.agents || []).filter((a) => !removedIds.has(a.id));
    changed = true;
  }

  if (changed) {
    saveProjects();
  }
}

/**
 * Legacy hook — skill authoring now uses `session_mode = 'skill-builder'` on any
 * dev agent (see `skill-builder-mode-prompt.ts`). Kept as a no-op so existing
 * callers and backfill migrations remain safe to invoke.
 */
function ensureSkillBuilderAgents(_projectId?: string): void {
  // Intentionally empty — do not seed `{projectId}-skill-builder` agents.
}

/**
 * Seeds the per-project QA agent (role `qa`). With a `projectId` only that
 * project is considered (project creation); with no argument every project is
 * (the one-shot per-org backfill in migrations/backfill-qa-agents.ts).
 *
 * Idempotent per project: a project that already has a `qa` agent, or whose
 * `<projectId>-qa` id is taken, is skipped. Hub system
 * workspaces and projects with no agents yet are skipped too. This cannot tell
 * "never had one" from "user deleted it", which is why callers outside project
 * creation go through the marker-guarded backfill instead of running it on boot.
 */
function ensureQaAgents(projectId?: string): boolean {
  let changed = false;
  for (const project of projects) {
    if (projectId && project.id !== projectId) continue;
    if (isInternalSystemProject(project)) continue;
    if (!project.agents || project.agents.length === 0) continue;
    if (project.agents.some((a) => a.role === QA_AGENT_ROLE)) continue;

    const id = qaAgentId(project.id);
    if (findAgent(id)) continue;

    const agentDir = path.join(getProjectDataDir(project.id), 'agents', id);
    mkdirSync(agentDir, { recursive: true });
    writeFileSync(
      path.join(agentDir, 'IDENTITY.md'),
      buildQaIdentityMarkdown(project.name),
      'utf-8',
    );

    project.agents.push({
      id,
      name: `${project.name} QA`,
      engine: 'claude-code',
      role: QA_AGENT_ROLE,
      isDev: false,
      color: QA_AGENT_COLOR,
      systemPrompt: buildQaAgentSystemPrompt(project.name),
    });
    changed = true;
    console.log(`[QA Agent] Created "${id}" for project "${project.id}"`);
  }
  if (changed) saveProjects();
  return changed;
}

function writeReviewerIdentityFile(
  projectId: string,
  reviewerId: string,
  projectName: string,
): void {
  const dataDir = getProjectDataDir(projectId);
  const agentDir = path.join(dataDir, 'agents', reviewerId);
  mkdirSync(agentDir, { recursive: true });
  writeFileSync(
    path.join(agentDir, 'IDENTITY.md'),
    buildReviewerIdentityMarkdown(projectName),
    'utf-8',
  );
}

/**
 * Ensures every project that has GitHub integration (a `githubRepo` set) gets a
 * dedicated Reviewer agent. The Reviewer is the single, project-wide review
 * advisor for Finalize (local-diff in-session verdict) and Hub-hosted PR
 * auto-review / Request review (formal native review via the Hub API). The
 * standing prompt is mode-aware; it is deliberately decoupled from
 * autonomous-mode dispatch.
 *
 * Also rewrites standing prompts that still tell the model to fetch a PR and
 * abort when none exists — that seed parked Finalize at review with no verdict.
 */
function ensureReviewerAgents(opts: { onlyHosted?: boolean } = {}): boolean {
  let changed = false;

  for (const project of projects) {
    // `onlyHosted` scopes a run to Agent Hub-hosted projects (boot +
    // hosting-enable callers) so the deprecated retroactive backfill for
    // plain GitHub projects stays off.
    if (opts.onlyHosted && project.gitHost !== 'agenthub') continue;
    if (!project.agents || project.agents.length === 0) continue;

    // Seed / refresh for projects with a review surface: GitHub integration
    // or Agent Hub git hosting (the Finalize review phase needs the Reviewer).
    const hasGithubRepo = Boolean(project.githubRepo);
    const hostedOnHub = project.gitHost === 'agenthub';
    if (!hasGithubRepo && !hostedOnHub) continue;

    const existing = project.agents.find((a) => a.role === 'reviewer');
    if (existing) {
      // Standing prompt still tells the model to fetch a PR and abort when
      // none exists. Finalize never has a PR at review time, so rewrite.
      if (reviewerSystemPromptIsStale(existing.systemPrompt)) {
        existing.systemPrompt = buildReviewerAgentSystemPrompt(project.name);
        writeReviewerIdentityFile(project.id, existing.id, project.name);
        changed = true;
        console.log(
          `[Reviewer Agent] Rewrote stale GitHub-PR prompt for "${existing.id}" on project "${project.id}"`,
        );
      }
      continue;
    }

    const reviewerId = `${project.id}-reviewer`;
    if (findAgent(reviewerId)) continue;

    const reviewerAgent: Agent = {
      id: reviewerId,
      name: `${project.name} Reviewer`,
      engine: 'claude-code',
      role: 'reviewer',
      canReview: true,
      color: '#10B981',
      systemPrompt: buildReviewerAgentSystemPrompt(project.name),
    };

    writeReviewerIdentityFile(project.id, reviewerId, project.name);

    project.agents.push(reviewerAgent);
    changed = true;
    console.log(`[Reviewer Agent] Created "${reviewerId}" for project "${project.id}"`);
  }

  if (changed) {
    saveProjects();
  }
  return changed;
}

function ensureContextFiles(): void {
  for (const project of projects) {
    if (!project.ahw || !project.agents || project.agents.length === 0) continue;
    const dataDir = project.ahw;
    mkdirSync(dataDir, { recursive: true });

    const starters = buildStarterContextFiles(project.name);

    let seeded = false;
    for (const [filename, content] of Object.entries(starters)) {
      const filePath = path.join(dataDir, filename);
      if (!existsSync(filePath)) {
        writeFileSync(filePath, content, 'utf-8');
        seeded = true;
      }
    }
    if (seeded) {
      console.log(`[Context Files] Seeded starter files for project "${project.id}"`);
    }
  }
}

configureToolErrorProjectResolver((agentId) => findAgent(agentId)?.project.id ?? null);
configureRemoteWikiProjectResolver((projectId) => findProject(projectId));

// Exports
export {
  // Bootstrap
  initProjects,
  migrateAhwDirectories,
  migrateWebhookRepoToProject,
  migrateWorkflowProjectWorkspaces,
  migrateAgentMcpServers,
  migrateStaleMcpConfigFiles,
  // State accessors
  getProjects,
  setProjects,
  getProjectsPath,
  // Core lookups
  findProject,
  findProjectIn,
  listProjectsIn,
  changeProjectIn,
  findAgent,
  allAgents,
  getEnrichedAgent,
  getProjectDataDir,
  // Persistence
  saveProjects,
  reloadProjects,
  hydrateProjects,
  migrateProjectSkillDirectories,
  // Auto-create helpers
  retireIntakeAgents,
  ensureSkillBuilderAgents,
  ensureQaAgents,
  ensureReviewerAgents,
  ensureContextFiles,
};
