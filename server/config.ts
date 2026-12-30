import './second-hub-boot.js';
import { readFileSync, copyFileSync, cpSync, existsSync, mkdirSync, readdirSync } from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { assertSafeTestDataDir, isTestContext } from './db-safety.js';
import { assertOwnDataDir } from './hub-data-owner.js';
import { childEnvFromHub } from './child-env.js';
import { applySessionTmpDir } from './session-tmp-dir.js';
import { LIVE_HUB_CONFIG_KEYS, secondaryHubReason } from './second-hub.js';
import { skillDirFitsHost } from './skill-host-gate.js';
import type { AppConfig, EmbeddingProviderSetting, ProjectMode } from './types.js';
import { CURSOR_AGENT_HUB_MODEL_ALLOWLIST } from './cursor-agent-allowlist.js';
import { DEFAULT_DESKTOP_WORKER_SESSION_CAP } from './desktop-runner/epic-run-target.js';
import {
  resolveSpawnPath,
  refreshShellPath,
  getCachedShellPath,
  mergePaths,
} from './shell-path.js';
import { getActualPort } from './server-port.js';
import { resolveAlbIdleTimeoutSeconds } from './http-keep-alive.js';
import { ensurePerUserHome } from './per-user-home.js';
import { ensureHostCliHome } from './host-cli-home.js';
import { isLocalBundledServer } from './local-mode.js';
import {
  hasPopulatedCodexDeviceAuth,
  perUserCodexHomePath,
} from './per-user-codex-device-login.js';
import { readSpawnCredsFile } from './spawn-creds-file.js';
import { ensureSpawnCredsForSession } from './spawn-creds-mint.js';
import { resolvePersonalOAuthConfig } from './personal-oauth-config.js';
import { resolveGithubAppConfig } from './github-app-config.js';
import { resolveGoogleOAuthConfig } from './google-oauth-config.js';
import { normalizeSmtpConfig } from './smtp-config.js';
import { coerceReviewerSandboxMode } from './finalize/reviewer-read-access.js';
import { CODEX_CAPABILITY_MODELS, CODEX_DEFAULT_MODEL } from './codex-model-capability.js';
import { CODEX_AUTO_MODEL } from './codex-auth.js';
import { MUSE_DEFAULT_MODEL, MUSE_MODELS, applyMuseSpawnEnv } from './muse-cli.js';
import { sanitizeSpawnPythonEnv } from './spawn-python-env.js';
import { resolveDedupThreshold } from './skill-lessons.js';
import { resolveMaxRetireShare } from './memory-entries.js';
import { deriveLocalDockerPreviewSubdomainBase } from './preview/preview-routing-mode.js';

/** Epic workers one desktop machine runs at once when its app reports no cap. */
export function resolveDesktopWorkerSessionCap(raw: unknown): number {
  const n = typeof raw === 'string' ? Number(raw.trim()) : raw;
  return typeof n === 'number' && Number.isInteger(n) && n >= 1 && n <= 32
    ? n
    : DEFAULT_DESKTOP_WORKER_SESSION_CAP;
}

export { refreshShellPath, getCachedShellPath };

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HOME = os.homedir();

// Bundled agent-hub skill location
// The agent-hub skill ships its shell wrappers (`board.sh`, `wiki-search.sh`,
// `server.sh`, …) under `server/default-skills/agent-hub/scripts`. Spawned
// sessions document those wrappers but historically had no reliable way to
// reach them: the scripts were neither on PATH nor pointed at by any env var,
// so the first documented invocation (`scripts/board.sh`) failed and the agent
// fell back to hand-rolled curl. `resolveSkillsDir` returns the skill root
// when present so `buildSpawnEnv` can export it as `AGENT_HUB_SKILLS_DIR` and
// prepend its `scripts/` dir to PATH (wrappers become callable by bare name).
const DEFAULT_SKILLS_DIR: string = path.join(__dirname, 'default-skills');
const AGENT_HUB_SKILL_DIR: string = path.join(DEFAULT_SKILLS_DIR, 'agent-hub');

/**
 * Absolute path to the bundled `agent-hub` skill directory, or null when it
 * cannot be found on disk (e.g. an unusual packaged layout). Exported so the
 * spawn-env smoke test can assert the contract without re-deriving the path.
 */
export function resolveSkillsDir(): string | null {
  return existsSync(AGENT_HUB_SKILL_DIR) ? AGENT_HUB_SKILL_DIR : null;
}

/**
 * Absolute paths to every bundled default-skill `scripts/` dir that exists on
 * disk, `agent-hub` first. Each domain skill (aws-cli, gcloud, github, google,
 * designs, …) documents its wrappers as bare-name commands
 * (`aws-whoami.sh`, `gh-pr.sh`, …), but only `agent-hub/scripts` was ever put
 * on PATH — so every other skill's wrappers failed with "command not found".
 * Returning all of them lets `buildSpawnEnv` prepend each dir so the documented
 * commands resolve regardless of CWD. `agent-hub` stays first so its canonical
 * wrappers win any name tie; the remainder are sorted for deterministic PATH
 * ordering. Same-named `_common.sh` files never collide because each skill
 * sources its own copy by relative path (`${DIR}/_common.sh`), not via PATH.
 */
export function resolveSkillScriptsDirs(): string[] {
  const dirs: string[] = [];
  const agentHubScripts = path.join(AGENT_HUB_SKILL_DIR, 'scripts');
  if (existsSync(agentHubScripts)) dirs.push(agentHubScripts);
  let entries: string[] = [];
  try {
    entries = readdirSync(DEFAULT_SKILLS_DIR);
  } catch {
    return dirs;
  }
  for (const name of entries.sort()) {
    if (name === 'agent-hub') continue;
    const scriptsDir = path.join(DEFAULT_SKILLS_DIR, name, 'scripts');
    if (existsSync(scriptsDir) && skillDirFitsHost(path.join(DEFAULT_SKILLS_DIR, name)))
      dirs.push(scriptsDir);
  }
  return dirs;
}

// Data directory
const DEFAULT_DATA_DIR = path.join(HOME, '.agent-hub', 'data');
const DATA_DIR = process.env.AGENT_HUB_DATA_DIR || DEFAULT_DATA_DIR;

// Hard safety rail: refuse to load in test context pointing at a real data
// dir. History: (1) `server/designs-store.test.ts`'s bulk-wipe beforeEach
// once deleted production design rows because AGENT_HUB_DATA_DIR was set in
// setup.ts instead of vitest.config.ts `test.env`. The original rail here
// (`TEST_MODE=1 && DATA_DIR === DEFAULT`) fixed that — then failed us twice
// over on 2026-07-01: a vitest run that never loaded vitest.config.ts had no
// AGENT_HUB_TEST_MODE, and its inherited AGENT_HUB_DATA_DIR (the server
// exports its dataDir to every spawned process) wasn't the *default* path, so
// the deploy tests' unqualified DELETEs wiped every kanban board in prod.
// `assertSafeTestDataDir` closes both holes: it detects test context from
// vitest's own worker env (VITEST / VITEST_WORKER_ID — present regardless of
// whether any config/setup file loaded) and rejects ANY dir outside
// os.tmpdir(), not just the default. `initDb()` (server/db.ts) re-runs the
// same check, and destructive test helpers verify the concrete DB file path
// (server/test/destructive-db.ts) — three independent layers.
assertSafeTestDataDir(DATA_DIR);
assertOwnDataDir(DATA_DIR);
const IS_SECOND_HUB = secondaryHubReason() !== null;

mkdirSync(DATA_DIR, { recursive: true });

// Load optional config.json
export const CONFIG_PATH: string = path.join(DATA_DIR, 'config.json');
const LEGACY_CONFIG_PATH: string = path.join(__dirname, 'config.json');

if (!existsSync(CONFIG_PATH) && existsSync(LEGACY_CONFIG_PATH)) {
  try {
    copyFileSync(LEGACY_CONFIG_PATH, CONFIG_PATH);
    console.log(`[config] Migrated config.json → ${CONFIG_PATH}`);
  } catch {
    // Non-fatal — we'll still read from the legacy path below.
  }
}

export let fileConfig: Record<string, unknown> = {};
try {
  fileConfig = JSON.parse(readFileSync(CONFIG_PATH, 'utf-8')) as Record<string, unknown>;
} catch {
  try {
    fileConfig = JSON.parse(readFileSync(LEGACY_CONFIG_PATH, 'utf-8')) as Record<string, unknown>;
  } catch {
    // No config.json anywhere — defaults will be used.
  }
}

if (IS_SECOND_HUB) {
  for (const key of LIVE_HUB_CONFIG_KEYS) delete fileConfig[key];
}

/** Strip legacy Cursor-IDE / Codex IDs from cursor-agent to Hub CLI models. */
function normalizeCursorAgentEngineModels(map: Record<string, string[]>): Record<string, string[]> {
  const next = { ...map };
  const hub = new Set<string>(CURSOR_AGENT_HUB_MODEL_ALLOWLIST);
  const cur = next['cursor-agent'];
  if (!Array.isArray(cur) || cur.length === 0) {
    next['cursor-agent'] = [...CURSOR_AGENT_HUB_MODEL_ALLOWLIST];
    return next;
  }
  const filtered = cur.filter((id) => hub.has(id));
  next['cursor-agent'] = filtered.length > 0 ? filtered : [...CURSOR_AGENT_HUB_MODEL_ALLOWLIST];
  return next;
}

function resolve(
  envKey: string | null,
  fileKey: string | null,
  fallback: string | null,
): string | null {
  if (envKey && process.env[envKey] !== undefined) return process.env[envKey]!;
  if (fileKey && fileConfig[fileKey] !== undefined) return fileConfig[fileKey] as string;
  return fallback;
}

function resolveInt(envKey: string | null, fileKey: string | null, fallback: number): number {
  const val = resolve(envKey, fileKey, String(fallback));
  const n = parseInt(val as string, 10);
  return Number.isNaN(n) ? fallback : n;
}

/** Parse `raw` when numeric; clamp into `[lo, hi]` (fallback when non-finite). */
function clampFiniteInt(raw: unknown, fallback: number, lo: number, hi: number): number {
  let n = typeof raw === 'number' && Number.isFinite(raw) ? Math.trunc(raw) : Math.trunc(fallback);
  if (!Number.isFinite(n)) n = Math.trunc(fallback);
  return Math.min(Math.max(n, lo), hi);
}

function envMeansTrue(key: keyof NodeJS.ProcessEnv): boolean {
  const v = process.env[key]?.trim().toLowerCase();
  return v === '1' || v === 'true' || v === 'yes' || v === 'on';
}

function envMeansFalse(key: keyof NodeJS.ProcessEnv): boolean {
  const v = process.env[key]?.trim().toLowerCase();
  return v === '0' || v === 'false' || v === 'no' || v === 'off';
}

/** A host count, null for "no limit of its own", or undefined when it is neither. */
export function parseProductionPoolMaxHosts(raw: unknown): number | null | undefined {
  if (raw === null) return null;
  return Number.isInteger(raw) && (raw as number) >= 1 && (raw as number) <= 50
    ? (raw as number)
    : undefined;
}

/** A price per hour above zero, or undefined. */
export function parseUsdPerHour(raw: unknown): number | undefined {
  return typeof raw === 'number' && Number.isFinite(raw) && raw > 0 && raw <= 1000
    ? raw
    : undefined;
}

/**
 * The default machine (c7i.xlarge, 190 GiB of disk, one public address) and the
 * default database (db.t4g.medium in two zones, 50 GiB) at us-east-1 list prices of
 * December 2026, rounded up: a cap should rather stop too early.
 */
export const DEFAULT_PRODUCTION_HOST_USD_PER_HOUR = 0.21;
export const DEFAULT_PRODUCTION_DATABASE_USD_PER_HOUR = 0.15;

/**
 * Booleans in config.json — accept strict `true`/`false` plus common string forms
 * when configs are generated or hand-edited inconsistently.
 */
export function coerceConfigBooleanLoose(raw: unknown, defaultValue: boolean): boolean {
  if (raw === true) return true;
  if (raw === false || raw === null) return false;
  if (typeof raw === 'string') {
    const s = raw.trim().toLowerCase();
    if (s === '1' || s === 'true' || s === 'yes' || s === 'on') return true;
    if (s === '0' || s === 'false' || s === 'no' || s === 'off' || s === '') return false;
  }
  return defaultValue;
}

// Auto-migrate legacy projects directory
const DEFAULT_PROJECTS_DIR = path.join(HOME, '.agent-hub', 'projects');
const LEGACY_PROJECTS_DIR = path.join(HOME, '.openclaw', 'projects');

if (!IS_SECOND_HUB && !existsSync(DEFAULT_PROJECTS_DIR) && existsSync(LEGACY_PROJECTS_DIR)) {
  try {
    cpSync(LEGACY_PROJECTS_DIR, DEFAULT_PROJECTS_DIR, { recursive: true });
    console.log(`[config] Migrated projects dir → ${DEFAULT_PROJECTS_DIR}`);
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    console.warn(`[config] Failed to migrate projects dir: ${message}`);
  }
}

// Exported config object

const DEFAULT_ENGINE_VALID_MODELS: Record<string, string[]> = {
  // Keep Claude model IDs and labels aligned with the web and mobile pickers.
  'claude-code': [
    'claude-opus-5-6',
    'claude-fable-5-2',
    // Opus 5.6 and Sonnet 5.6 superseded the 5.5 ids. There is no Haiku 5.6, so
    // Haiku stays on 5.5. The retired Sonnet and Opus ids keep display labels for historical sessions in
    // TopBar.tsx / systemBannerModel.ts / mobile engineOptions.ts.
    'claude-sonnet-5-6',
    'claude-haiku-5-5',
  ],
  // cursor-agent: only IDs the Hub passes through to `agent --model` (see
  // CURSOR_AGENT_HUB_MODEL_ALLOWLIST). Codex/GPT variants belong on codex-cli.
  'cursor-agent': [...CURSOR_AGENT_HUB_MODEL_ALLOWLIST],
  // NOTE: `gemini-cli` is intentionally NOT listed. Gemini is reserved for host
  // RAG/embeddings (see RAG_ONLY_ENGINES in engine-availability.ts and
  // wiki-embeddings.ts) and is not a selectable agent engine — the interactive
  // Gemini CLI is unusable anyway (Pro free tier zeroed to `limit: 0` on
  // 2026-04-01). `buildAuthenticatedModelConfig` also filters RAG-only engines
  // defensively, so a stray file-config entry can't re-advertise it either.
  // Codex model IDs per https://learn.chatgpt.com/docs/models.
  // IMPORTANT: the list below is the intersection of models accepted under
  // BOTH auth modes (ChatGPT OAuth and API-key). Under ChatGPT OAuth the
  // codex backend rejects older/API-only IDs with:
  //   "The '<model>' model is not supported when using Codex with a
  //   ChatGPT account." (HTTP 400, surfaced as a `turn.failed` JSONL event).
  // Empirically the following fail under ChatGPT:
  //   gpt-5, gpt-5-mini, gpt-5-codex, gpt-5.2-codex, gpt-5.1-codex-max,
  //   gpt-5.3-codex-spark, gpt-5.3-codex, the bare gpt-5.6 id, and every
  //   other gpt-5.x id (gpt-5.5 retired 2026-10-14, gpt-5.4 / gpt-5.4-mini
  //   2026-08-31, gpt-5.6 tiers dropped 2026-12-02).
  // This list is the set of known Codex ids, used to validate requests that
  // carry no account context (kanban assign, forward, autonomous). Every id is
  // capability-gated per account (codex-model-capability.ts): the picker and
  // per-user saves offer only what the account's models_cache.json lists, and
  // spawns drop --model for an id the account's cache does not list.
  // CODEX_AUTO_MODEL ("let Codex pick") is offered only when no id is verified.
  // The client (TopBar) and mobile (engineOptions) read the resolved list from
  // GET /api/config/models, so there is nothing to hand-sync there. Runtime guard in chat.ts will drop --model when an unsupported/stale
  // ID is still persisted on a session (so resumes from old DBs do not spin
  // forever).
  'codex-cli': [...CODEX_CAPABILITY_MODELS, CODEX_AUTO_MODEL],
  // Keep CLI model IDs aligned with the web and mobile pickers.
  'grok-cli': [
    'grok-4.7',
    'grok-4.7-build-fast',
    'grok-4.6',
    'grok-4.5',
    'grok-build',
    'grok-composer-2.5-fast',
  ],
  'muse-code': [...MUSE_MODELS],
};

const mergedEngineValidModelsRaw =
  (fileConfig.engineValidModels as Record<string, string[]>) || DEFAULT_ENGINE_VALID_MODELS;
const mergedEngineValidModels = normalizeCursorAgentEngineModels(mergedEngineValidModelsRaw);

const DEFAULT_ENGINE_DEFAULT_MODELS: Record<string, string> = {
  'claude-code': 'claude-opus-5-6',
  'cursor-agent': 'grok-4.7-high',
  // No `gemini-cli` default — Gemini is RAG-only, not a selectable engine.
  // Codex: GPT-6.3 Astra is the preferred model when the installed CLI
  // advertises it. Older CLIs default to the newest selectable model instead
  // (see buildAuthenticatedModelConfig).
  'codex-cli': CODEX_DEFAULT_MODEL,
  'grok-cli': 'grok-4.7',
  'muse-code': MUSE_DEFAULT_MODEL,
};

const mergedEngineDefaultModelsRaw =
  (fileConfig.engineDefaultModels as Record<string, string>) || DEFAULT_ENGINE_DEFAULT_MODELS;
const mergedEngineDefaultModels = { ...mergedEngineDefaultModelsRaw };

// Per-engine, per-project-mode default model. Workflow-mode projects get a
// lighter Claude default (Sonnet 5.6); dev/code-mode projects get Opus 5.6.
// Consulted only at the bottom default tier of model resolution — explicit
// picks and per-user overrides still win — and only when a caller threads the
// project mode through. Engines/modes without an entry fall through to the
// flat `engineDefaultModels`.
const DEFAULT_ENGINE_MODE_DEFAULT_MODELS: Record<string, Partial<Record<ProjectMode, string>>> = {
  'claude-code': {
    workflow: 'claude-sonnet-5-6',
    dev: 'claude-opus-5-6',
  },
};

const mergedEngineModeDefaultModels =
  (fileConfig.engineModeDefaultModels as Record<string, Partial<Record<ProjectMode, string>>>) ||
  DEFAULT_ENGINE_MODE_DEFAULT_MODELS;

/**
 * Common install directories used as the last-resort search list when a binary
 * is not on $PATH. Covers the typical landing spots for per-user installers
 * (pip/npm/bun), Homebrew (Apple Silicon and Intel), and legacy /usr/local.
 */
const COMMON_BIN_DIRS: string[] = [
  path.join(HOME, '.local', 'bin'),
  '/opt/homebrew/bin',
  '/usr/local/bin',
  path.join(HOME, '.bun', 'bin'),
  path.join(HOME, '.npm-global', 'bin'),
];

/**
 * Walk `dirs` in order and return the first `path.join(dir, name)` that exists
 * on disk. Exported for unit tests.
 */
export function findBinaryInDirs(name: string, dirs: readonly string[]): string | null {
  for (const dir of dirs) {
    if (!dir) continue;
    const candidate = path.join(dir, name);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

/**
 * Resolve a CLI binary path with auto-detection.
 *
 * Priority:
 *   1. Environment variable (`envKey`) if set and the path exists
 *   2. `config.json` value (`fileKey`) if set and the path exists
 *   3. PATH walk — every dir in the merged spawn PATH (login-shell + process)
 *   4. Common install directories (~/.local/bin, /opt/homebrew/bin, etc.)
 *   5. `staticFallback` — the historical default; what we hand back even if
 *      nothing exists, so downstream code surfaces a meaningful "not found"
 *      error instead of an empty string.
 *
 * A configured-but-missing env/config value emits a warning and continues with
 * the search instead of returning the broken path. This is important on fresh
 * machines where the user's existing config.json points at a path that no
 * longer exists (e.g. /usr/local/bin/claude vs the new ~/.local/bin/claude).
 *
 * Exported for unit tests (the production call sites are all in this file).
 */
export function pickBin(
  binaryName: string,
  envKey: string,
  fileKey: string,
  staticFallback: string,
): string {
  const envBin = process.env[envKey]?.trim();
  const rawFileBin = fileConfig[fileKey];
  const fileBin = typeof rawFileBin === 'string' ? rawFileBin.trim() : '';
  const candidate = envBin || fileBin || '';
  if (candidate && existsSync(candidate)) return candidate;
  if (candidate) {
    console.warn(
      `[config] ${fileKey} "${candidate}" not found — searching PATH and common dirs for "${binaryName}"`,
    );
  }
  // PATH walk — covers anything reachable via the merged spawn PATH, which
  // already includes the login-shell PATH (so newly installed CLIs like a
  // freshly `npm i -g @google/gemini-cli` are visible without a server
  // restart, modulo the shell-path cache).
  const pathDirs = resolveSpawnPath(process.env.PATH).split(path.delimiter);
  const onPath = findBinaryInDirs(binaryName, pathDirs);
  if (onPath) return onPath;
  // Common install dirs — last-ditch probe in case PATH is unusually sparse
  // (minimal Docker images, systemd units with empty PATH, etc.).
  const onCommon = findBinaryInDirs(binaryName, COMMON_BIN_DIRS);
  if (onCommon) return onCommon;
  return staticFallback;
}
const cursorAllowed = mergedEngineValidModels['cursor-agent'] || [];
if (!cursorAllowed.includes(mergedEngineDefaultModels['cursor-agent'])) {
  mergedEngineDefaultModels['cursor-agent'] = cursorAllowed[0] || 'composer-2.5';
}

const config: AppConfig = {
  // Server
  port: resolveInt('AGENT_HUB_PORT', 'port', 3051),
  host: resolve('AGENT_HUB_HOST', 'host', '0.0.0.0') as string,

  // CLI binary paths
  // All four engines auto-detect via `pickBin`: env override → config.json →
  // PATH walk → common install dirs → static fallback. The static fallbacks
  // below match the historical defaults so existing config.json files keep
  // working unchanged.
  //
  // cursorBin uses the binary name "agent" (not "cursor") because Cursor's
  // official per-user installer (https://cursor.com/install) drops a symlink
  // at $HOME/.local/bin/agent. The static fallback also tracks that path so
  // a fresh box with just the installer run works out of the box — no sudo
  // symlink into /usr/local/bin required.
  claudeBin: pickBin(
    'claude',
    'CLAUDE_BIN',
    'claudeBin',
    path.join(HOME, '.local', 'bin', 'claude'),
  ),
  cursorBin: pickBin('agent', 'CURSOR_BIN', 'cursorBin', path.join(HOME, '.local', 'bin', 'agent')),
  geminiBin: pickBin('gemini', 'GEMINI_BIN', 'geminiBin', '/usr/local/bin/gemini'),
  codexBin: pickBin('codex', 'CODEX_BIN', 'codexBin', '/usr/local/bin/codex'),
  grokBin: pickBin('grok', 'GROK_BIN', 'grokBin', path.join(HOME, '.local', 'bin', 'grok')),
  // Meta's installer and the Docker image's pinned install both land here.
  museBin: pickBin('muse', 'MUSE_BIN', 'museBin', path.join(HOME, '.local', 'bin', 'muse')),

  // Security scanner engines. The server image installs pinned builds in
  // /usr/local/bin; hosts without them (desktop, dev boxes) report the scan
  // category as unavailable instead of failing.
  gitleaksBin: pickBin('gitleaks', 'GITLEAKS_BIN', 'gitleaksBin', '/usr/local/bin/gitleaks'),
  opengrepBin: pickBin('opengrep', 'OPENGREP_BIN', 'opengrepBin', '/usr/local/bin/opengrep'),
  trivyBin: pickBin('trivy', 'TRIVY_BIN', 'trivyBin', '/usr/local/bin/trivy'),
  zizmorBin: pickBin('zizmor', 'ZIZMOR_BIN', 'zizmorBin', '/usr/local/bin/zizmor'),
  // Holds the checks bundle baked into the image so IaC scans never fetch it.
  trivyCacheDir: resolve('TRIVY_CACHE_DIR', 'trivyCacheDir', '/opt/trivy-cache') as string,

  // Directories
  defaultCwd: resolve('AGENT_HUB_DEFAULT_CWD', 'defaultCwd', HOME) as string,
  dataDir: resolve('AGENT_HUB_DATA_DIR', 'dataDir', DEFAULT_DATA_DIR) as string,
  uploadsDir: resolve(
    'AGENT_HUB_UPLOADS_DIR',
    'uploadsDir',
    path.join(__dirname, 'uploads'),
  ) as string,
  legacyUploadsDir: resolve('AGENT_HUB_LEGACY_UPLOADS_DIR', 'legacyUploadsDir', null) as
    | string
    | null,
  // Live default is ~/.agent-hub/projects (bind-mounted separately from
  // dataDir in docker-compose). In test context, fall back under DATA_DIR
  // so a forgotten AGENT_HUB_PROJECTS_DIR cannot mkdir into the operator's
  // real projects tree — that leak filled the Docker bind-mount with ~32k
  // leftover folders and made copy-template fail with EACCES. A second Hub keeps
  // them in its own data folder too.
  projectsDir: resolve(
    'AGENT_HUB_PROJECTS_DIR',
    'projectsDir',
    isTestContext() || IS_SECOND_HUB
      ? path.join(DATA_DIR, 'projects')
      : path.join(HOME, '.agent-hub', 'projects'),
  ) as string,

  // Models
  defaultModel: resolve(null, 'defaultModel', 'claude-opus-5-6') as string,

  engineDefaultModels: mergedEngineDefaultModels,
  engineModeDefaultModels: mergedEngineModeDefaultModels,

  engineValidModels: mergedEngineValidModels,

  // Timeouts
  defaultTimeoutMs: resolveInt(null, 'defaultTimeoutMs', 15 * 60 * 1000),
  docsTimeoutMs: resolveInt(null, 'docsTimeoutMs', 10 * 60 * 1000),
  slackTimeoutMs: resolveInt(null, 'slackTimeoutMs', 5 * 60 * 1000),
  // Per-participant turn timeout for multi-agent sessions (the Finalize
  // reviewer). `conferenceTimeoutMs` is the key older config files carry.
  multiAgentTurnTimeoutMs: resolveInt(
    null,
    'multiAgentTurnTimeoutMs',
    resolveInt(null, 'conferenceTimeoutMs', 10 * 60 * 1000),
  ),
  schedulerTimezone: (() => {
    const raw = resolve('AGENT_HUB_SCHEDULER_TIMEZONE', 'schedulerTimezone', 'UTC');
    const value = typeof raw === 'string' ? raw.trim() : '';
    if (!value) return 'UTC';
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: value });
      return value;
    } catch {
      console.warn(`[config] Invalid schedulerTimezone "${value}" — falling back to UTC`);
      return 'UTC';
    }
  })(),
  // Scheduled work → job queue. Default true: heartbeat/cron ticks enqueue a
  // job onto the in-house SQLite queue instead of running inline in the
  // node-cron callback. Set AGENT_HUB_SCHEDULED_JOBS_VIA_QUEUE=false (or
  // `"scheduledJobsViaQueue": false`) to fall back to the legacy direct path
  // for one release.
  scheduledJobsViaQueue: (() => {
    const k = 'AGENT_HUB_SCHEDULED_JOBS_VIA_QUEUE' as const;
    if (process.env[k] !== undefined) {
      if (envMeansFalse(k)) return false;
      if (envMeansTrue(k)) return true;
      return coerceConfigBooleanLoose(process.env[k], true);
    }
    return coerceConfigBooleanLoose(fileConfig.scheduledJobsViaQueue, true);
  })(),
  // Max scheduled jobs the queue worker runs concurrently. Load smoothing only
  // — see AppConfig doc. Clamped to at least 1.
  scheduledJobsConcurrency: Math.max(
    1,
    resolveInt('AGENT_HUB_SCHEDULED_JOBS_CONCURRENCY', 'scheduledJobsConcurrency', 10),
  ),
  // How long an automated turn for a desktop-run session waits for its
  // machine to reconnect before it is dropped with a note in the session.
  desktopHeldTurnTtlMinutes: Math.max(
    1,
    resolveInt('AGENT_HUB_DESKTOP_HELD_TURN_TTL_MINUTES', 'desktopHeldTurnTtlMinutes', 240),
  ),
  // Reviewer retries on a passing provider error (capacity, overload, rate
  // limit, 5xx). Clamped in finalize/reviewer-provider-error.ts.
  reviewerRetryMaxAttempts: resolveInt(
    'AGENT_HUB_REVIEWER_RETRY_MAX_ATTEMPTS',
    'reviewerRetryMaxAttempts',
    4,
  ),
  reviewerRetryBaseDelayMs: resolveInt(
    'AGENT_HUB_REVIEWER_RETRY_BASE_DELAY_MS',
    'reviewerRetryBaseDelayMs',
    20_000,
  ),
  reviewerRetryMaxDelayMs: resolveInt(
    'AGENT_HUB_REVIEWER_RETRY_MAX_DELAY_MS',
    'reviewerRetryMaxDelayMs',
    120_000,
  ),
  reviewerFallbackAfterFailures: resolveInt(
    'AGENT_HUB_REVIEWER_FALLBACK_AFTER_FAILURES',
    'reviewerFallbackAfterFailures',
    2,
  ),
  onDemandReviewerRetryMaxAttempts: resolveInt(
    'AGENT_HUB_ON_DEMAND_REVIEWER_RETRY_MAX_ATTEMPTS',
    'onDemandReviewerRetryMaxAttempts',
    2,
  ),
  // Wildcard subdomain base for "subdomain preview" mode. When set
  // (e.g. `preview.agenthub.dev.example.com`), the request
  // dispatcher accepts `<sessionId>.<base>` hostnames and rewrites
  // them to the same path-prefix proxy mount, letting apps render at
  // their default base of `/` with zero per-app config. Unset =
  // subdomain mode OFF; only the path-prefix proxy is active. Requires
  // a wildcard ACM cert + Route 53 alias + ALB listener cert
  // attachment in the operator's stack; see the session-previews RFC.
  previewSubdomainBase: (() => {
    const explicit = resolve('AGENT_HUB_PREVIEW_SUBDOMAIN_BASE', 'previewSubdomainBase', null);
    if (explicit && explicit.trim()) return explicit.trim();
    return deriveLocalDockerPreviewSubdomainBase(
      resolve('AGENT_HUB_PUBLIC_URL', 'publicUrl', null),
    );
  })(),

  // GitHub
  publicUrl: resolve('AGENT_HUB_PUBLIC_URL', 'publicUrl', null),
  defaultReviewer: resolve('AGENT_HUB_DEFAULT_REVIEWER', 'defaultReviewer', null),
  // Read-time migration: prefer `personalOAuth`, fall back to the legacy
  // `githubApp.{clientId,clientSecret}` block so installs upgrading from the
  // removed GitHub App keep working OAuth sign-in + token refresh. See
  // server/personal-oauth-config.ts.
  personalOAuth: resolvePersonalOAuthConfig(fileConfig),
  githubDeviceClientId: (() => {
    const raw = resolve('GITHUB_DEVICE_CLIENT_ID', 'githubDeviceClientId', null);
    return typeof raw === 'string' && raw.trim() ? raw.trim() : null;
  })(),
  // Server-global GitHub App (app id + private key + installation id) used
  // ONLY to mint an installation token for the Hub → GitHub mirror push, so
  // it can bypass branch protection on the mirrored default branch. Null
  // unless the `githubApp` block carries a complete app id + private key.
  // File-only (never surfaced via PATCH /api/config). See
  // server/github-app-config.ts.
  githubApp: resolveGithubAppConfig(fileConfig),
  // Server-global Google OAuth app credentials for the per-user "Connect
  // Google" flow. Null when unset. See server/google-oauth-config.ts.
  googleOAuth: resolveGoogleOAuthConfig(fileConfig),

  // Auth
  apiKey: resolve('AGENT_HUB_API_KEY', 'apiKey', null),
  smtp: normalizeSmtpConfig(fileConfig.smtp),
  // Brand deployment/release notification emails with the Agent Hub logo.
  // Default true; opt out with AGENT_HUB_EMAIL_LOGO_ENABLED=false or
  // `"emailLogoEnabled": false` in config.json.
  emailLogoEnabled: (() => {
    const k = 'AGENT_HUB_EMAIL_LOGO_ENABLED' as const;
    if (process.env[k] !== undefined) {
      if (envMeansFalse(k)) return false;
      if (envMeansTrue(k)) return true;
      return coerceConfigBooleanLoose(process.env[k], true);
    }
    return coerceConfigBooleanLoose(fileConfig.emailLogoEnabled, true);
  })(),
  // AI provider credentials for Claude / Cursor / Codex are strictly
  // per-account — they live encrypted in `orgs.db` `users` and are managed
  // via `/api/auth/me/*-auth` (see server/users-store.ts). There is
  // intentionally NO host-wide key for these engines: every spawn must use
  // the acting user's own login.
  //
  // OpenAI, Gemini, and xAI stay host-configured for non-agent surfaces.
  // `openaiApiKey` powers Whisper transcription + LLM session titles;
  // `geminiApiKey` backs wiki embeddings + the Gemini CLI;
  // `xaiApiKey` backs Grok transcription only — agent Grok CLI spawns are
  // strictly per-account.
  openaiApiKey: resolve('OPENAI_API_KEY', 'openaiApiKey', null),
  geminiApiKey: resolve('GEMINI_API_KEY', 'geminiApiKey', null),
  xaiApiKey: resolve('XAI_API_KEY', 'xaiApiKey', null),
  // Which embedding backend powers wiki and code semantic search: 'auto'
  // (Gemini when a key is set, otherwise the bundled local model), 'local',
  // 'gemini', or 'off' (keyword search only). Unknown values mean 'auto'.
  embeddingProvider: ((): EmbeddingProviderSetting => {
    const v = String(resolve('AGENT_HUB_EMBEDDING_PROVIDER', 'embeddingProvider', 'auto'))
      .trim()
      .toLowerCase();
    return v === 'local' || v === 'gemini' || v === 'off' ? v : 'auto';
  })(),
  // Which provider /api/transcribe uses. Recognized values are 'xai' (default)
  // and 'openai'. Anything unknown falls back to the default so a typo never
  // disables transcription silently.
  transcriptionProvider: ((): 'xai' | 'openai' => {
    const v = String(resolve('TRANSCRIPTION_PROVIDER', 'transcriptionProvider', 'xai'))
      .trim()
      .toLowerCase();
    return v === 'openai' ? 'openai' : 'xai';
  })(),
  // No env variable: turning the pool on is the owner's decision, and Terraform
  // only says which machines there are.
  productionPoolEnabled: fileConfig.productionPoolEnabled === true,
  productionPoolMaxHosts: parseProductionPoolMaxHosts(fileConfig.productionPoolMaxHosts) ?? null,
  productionHostUsdPerHour:
    parseUsdPerHour(fileConfig.productionHostUsdPerHour) ?? DEFAULT_PRODUCTION_HOST_USD_PER_HOUR,
  productionDatabaseUsdPerHour:
    parseUsdPerHour(fileConfig.productionDatabaseUsdPerHour) ??
    DEFAULT_PRODUCTION_DATABASE_USD_PER_HOUR,
  productionCostProjectId:
    typeof fileConfig.productionCostProjectId === 'string' && fileConfig.productionCostProjectId
      ? fileConfig.productionCostProjectId
      : null,
  // Optional Codex CLI profile name — when set, every `codex exec` spawn
  // gets `--profile <name>` appended so the CLI loads the matching profile
  // from `~/.codex/config.toml`. Empty / whitespace is treated as unset by
  // the spawn site. See https://developers.openai.com/codex/cli/reference.
  // Terms scrubbed from merge commit messages; see commit-message-redaction.ts.
  commitRedactions: (() => {
    const raw = resolve('AGENT_HUB_COMMIT_REDACTIONS', 'commitRedactions', null);
    return typeof raw === 'string' && raw.trim() ? raw : null;
  })(),
  codexProfile: (() => {
    const raw = resolve('CODEX_PROFILE', 'codexProfile', null);
    if (raw == null) return null;
    const trimmed = String(raw).trim();
    return trimmed.length > 0 ? trimmed : null;
  })(),

  // Slack
  slackWebhookUrl:
    (process.env.SLACK_WEBHOOK_URL as string) || (fileConfig.slackWebhookUrl as string) || null,

  // Default true: Codex's Linux bubblewrap sandbox fails in typical containers
  // (no unprivileged user namespaces). Opt out with AGENT_HUB_CODEX_DANGER_BYPASS=false
  // or `"codexDangerBypass": false` in config.json.
  codexDangerBypass: (() => {
    const k = 'AGENT_HUB_CODEX_DANGER_BYPASS' as const;
    if (process.env[k] !== undefined) {
      if (envMeansFalse(k)) return false;
      if (envMeansTrue(k)) return true;
      return coerceConfigBooleanLoose(process.env[k], true);
    }
    return coerceConfigBooleanLoose(fileConfig.codexDangerBypass, true);
  })(),

  // Default false: Finalize QA can test each change before it is pushed, so
  // sessions are not nudged to verify in the preview before committing.
  sessionVerifyGate: (() => {
    const k = 'AGENT_HUB_SESSION_VERIFY_GATE' as const;
    if (process.env[k] !== undefined) {
      if (envMeansTrue(k)) return true;
      if (envMeansFalse(k)) return false;
    }
    return coerceConfigBooleanLoose(fileConfig.sessionVerifyGate, false);
  })(),

  // Default true: Cursor's bubblewrap sandbox cannot create a user namespace
  // in a typical container, so every shell/file tool call in a cursor-agent
  // session fails. Opt out with AGENT_HUB_CURSOR_SANDBOX_BYPASS=false or
  // `"cursorSandboxBypass": false` in config.json.
  cursorSandboxBypass: (() => {
    const k = 'AGENT_HUB_CURSOR_SANDBOX_BYPASS' as const;
    if (process.env[k] !== undefined) {
      if (envMeansFalse(k)) return false;
      if (envMeansTrue(k)) return true;
      return coerceConfigBooleanLoose(process.env[k], true);
    }
    return coerceConfigBooleanLoose(fileConfig.cursorSandboxBypass, true);
  })(),

  reviewerSandboxMode: coerceReviewerSandboxMode(
    resolve('AGENT_HUB_REVIEWER_SANDBOX', 'reviewerSandboxMode', 'auto'),
  ),

  askModeSandboxMode: coerceReviewerSandboxMode(
    resolve('AGENT_HUB_ASK_MODE_SANDBOX', 'askModeSandboxMode', 'auto'),
  ),

  // Card → Done on push. Default false: a successful GitHub push parks the
  // linked kanban card in Review and only the PR-merge moves it to Done
  // ("Done means merged, not pushed"). Opt in to the legacy "pushed = shipped"
  // behavior (push moves the card straight to Done) with
  // AGENT_HUB_CARD_DONE_ON_PUSH=true or `"cardDoneOnPush": true` in config.json.
  cardDoneOnPush: (() => {
    const k = 'AGENT_HUB_CARD_DONE_ON_PUSH' as const;
    if (process.env[k] !== undefined) {
      if (envMeansFalse(k)) return false;
      if (envMeansTrue(k)) return true;
      return coerceConfigBooleanLoose(process.env[k], false);
    }
    return coerceConfigBooleanLoose(fileConfig.cardDoneOnPush, false);
  })(),

  // Host browser sessions (Stagehand / Playwright Chromium)
  browserMaxConcurrentContexts: clampFiniteInt(
    resolveInt('AGENT_HUB_BROWSER_MAX_CONTEXTS', 'browserMaxConcurrentContexts', 3),
    3,
    1,
    32,
  ),
  browserIdleTimeoutMs: clampFiniteInt(
    resolveInt('AGENT_HUB_BROWSER_IDLE_MS', 'browserIdleTimeoutMs', 15 * 60 * 1000),
    900_000,
    30_000,
    3_600_000,
  ),
  browserAllowDownloads:
    envMeansTrue('AGENT_HUB_BROWSER_ALLOW_DOWNLOADS') ||
    coerceConfigBooleanLoose(fileConfig.browserAllowDownloads, false),
  // Private/LAN/loopback targets for the host browser. On a single-user local
  // install the operator owns the network, so default on there; hosted
  // multi-user deployments default off (SSRF into the Hub's own network).
  browserAllowPrivateNetwork: (() => {
    const k = 'AGENT_HUB_BROWSER_ALLOW_PRIVATE_NETWORK' as const;
    if (envMeansTrue(k)) return true;
    if (envMeansFalse(k)) return false;
    return coerceConfigBooleanLoose(
      fileConfig.browserAllowPrivateNetwork,
      process.env.AGENT_HUB_MODE === 'local',
    );
  })(),
  browserBlockAdsTrackers: envMeansFalse('AGENT_HUB_BROWSER_BLOCK_ADS')
    ? false
    : fileConfig.browserBlockAdsTrackers !== false,

  // Durable blobs (artifacts, replays, and uploads)
  // When `artifactsBucket` is set, these blobs upload to S3 and downloads
  // stream from it; otherwise the Hub stores them in their local directories.
  artifactsBucket: resolve('AGENT_HUB_ARTIFACTS_BUCKET', 'artifactsBucket', null),
  artifactsBucketRegion: resolve(
    'AGENT_HUB_ARTIFACTS_BUCKET_REGION',
    'artifactsBucketRegion',
    null,
  ),

  // Session-replay retention in days. The platform default is intentionally
  // bounded so continuous capture cannot grow storage forever. Set to 0 only
  // when an operator explicitly wants keep-forever semantics.
  replayRetentionDays: Math.max(
    0,
    resolveInt('AGENT_HUB_REPLAY_RETENTION_DAYS', 'replayRetentionDays', 14),
  ),

  // How long the recordings of QA runs are kept, in days. 0 keeps them until
  // their plan or project is deleted.
  qaVideoRetentionDays: Math.max(
    0,
    resolveInt('AGENT_HUB_QA_VIDEO_RETENTION_DAYS', 'qaVideoRetentionDays', 30),
  ),

  // Continuous replay normally enforces mask-all as a strong privacy default.
  // Terraform can turn that default off for a non-production environment (for
  // example staging/test); a project-level explicit value still wins.
  replayMaskAllEnforced: (() => {
    const key = 'AGENT_HUB_REPLAY_MASK_ALL_ENFORCED' as const;
    if (process.env[key] !== undefined) {
      return (
        envMeansTrue(key) ||
        (!envMeansFalse(key) && coerceConfigBooleanLoose(process.env[key], true))
      );
    }
    return coerceConfigBooleanLoose(fileConfig.replayMaskAllEnforced, true);
  })(),

  skillLessonDedupThreshold: resolveDedupThreshold(
    process.env.AGENT_HUB_SKILL_LESSON_DEDUP_THRESHOLD ?? fileConfig.skillLessonDedupThreshold,
  ),
  memoryMaxRetireShare: resolveMaxRetireShare(
    process.env.AGENT_HUB_MEMORY_MAX_RETIRE_SHARE ?? fileConfig.memoryMaxRetireShare,
  ),
  desktopWorkerSessionCap: resolveDesktopWorkerSessionCap(
    process.env.AGENT_HUB_DESKTOP_WORKER_SESSION_CAP ?? fileConfig.desktopWorkerSessionCap,
  ),
  albIdleTimeoutSeconds: resolveAlbIdleTimeoutSeconds(
    process.env.AGENT_HUB_ALB_IDLE_TIMEOUT_SECONDS ?? fileConfig.albIdleTimeoutSeconds,
  ),

  // DB statement instrumentation (Phase 1 async-DB epic)
  // Off by default: when disabled, prepared statements are never wrapped, so
  // there is zero per-call overhead. Enable to time every statement and surface
  // slow ones at GET /api/config/db-stats. Threshold defaults to 10ms.
  dbInstrumentation: (() => {
    const block = (fileConfig.dbInstrumentation as Record<string, unknown> | undefined) || {};
    const envKey = 'AGENT_HUB_DB_INSTRUMENTATION' as const;
    const enabled =
      process.env[envKey] !== undefined
        ? envMeansTrue(envKey) ||
          (!envMeansFalse(envKey) && coerceConfigBooleanLoose(process.env[envKey], false))
        : coerceConfigBooleanLoose(block.enabled, false);
    const envThresh = process.env.AGENT_HUB_DB_SLOW_THRESHOLD_MS;
    const rawThresh = envThresh !== undefined ? Number(envThresh) : block.slowThresholdMs;
    const slowThresholdMs = clampFiniteInt(rawThresh, 10, 0, 60_000);
    const logSlow = coerceConfigBooleanLoose(block.logSlow, true);
    return { enabled, slowThresholdMs, logSlow };
  })(),

  // Async-DB reader pool (Phase 2 async-DB epic)
  // Sizes the worker_threads pool backing server/db-async. Infrastructure
  // only: no call site routes through it yet. Env overrides win over the
  // config.json `dbReaderPool` block.
  dbReaderPool: (() => {
    const block = (fileConfig.dbReaderPool as Record<string, unknown> | undefined) || {};
    const envNum = (key: string): number | undefined => {
      const raw = process.env[key];
      if (raw === undefined) return undefined;
      const n = Number(raw);
      return Number.isFinite(n) ? n : undefined;
    };
    const size = clampFiniteInt(envNum('AGENT_HUB_DB_READER_POOL_SIZE') ?? block.size, 2, 1, 16);
    const queryTimeoutMs = clampFiniteInt(
      envNum('AGENT_HUB_DB_READER_QUERY_TIMEOUT_MS') ?? block.queryTimeoutMs,
      30_000,
      100,
      600_000,
    );
    const maxQueueDepth = clampFiniteInt(
      envNum('AGENT_HUB_DB_READER_MAX_QUEUE_DEPTH') ?? block.maxQueueDepth,
      1_000,
      1,
      100_000,
    );
    const busyTimeoutMs = clampFiniteInt(
      envNum('AGENT_HUB_DB_READER_BUSY_TIMEOUT_MS') ?? block.busyTimeoutMs,
      5_000,
      0,
      60_000,
    );
    return { size, queryTimeoutMs, maxQueueDepth, busyTimeoutMs };
  })(),

  // Derived / helpers
  get allValidModels(): string[] {
    return Object.values(this.engineValidModels).flat();
  },
};

assertSafeTestDataDir(config.projectsDir, process.env, 'to use projects dir');

export function defaultModelForEngine(engine: string): string {
  return config.engineDefaultModels[engine] || config.engineValidModels[engine]?.[0] || '';
}

/** Retired Grok CLI slugs → current `grok models` ids. */
export const GROK_LEGACY_MODEL_ALIASES: Record<string, string> = {
  'grok-build-0.1': 'grok-build',
  'grok-code-fast-1': 'grok-build',
};

/**
 * Map a persisted session model to a Grok CLI `--model` value. Unknown /
 * retired ids fall back to `engineDefaultModels['grok-cli']`.
 */
export function resolveGrokSpawnModel(
  model: string | null | undefined,
  cfg: Pick<AppConfig, 'engineValidModels' | 'engineDefaultModels'>,
): string | undefined {
  const trimmed = model?.trim();
  if (!trimmed) return undefined;
  const mapped = GROK_LEGACY_MODEL_ALIASES[trimmed] ?? trimmed;
  const allowed = cfg.engineValidModels?.['grok-cli'];
  if (!allowed || allowed.length === 0) return mapped;
  if (allowed.includes(mapped)) return mapped;
  const fallback = cfg.engineDefaultModels?.['grok-cli']?.trim();
  if (fallback && allowed.includes(fallback)) return fallback;
  return undefined;
}

/**
 * `claude setup-token` is one logical string; terminal wrapping / copy-paste often inserts
 * newlines in the middle. Anthropic expects a single Bearer value — embedded whitespace breaks auth.
 */
export function normalizeClaudeSetupToken(raw: string): string | null {
  const collapsed = raw.trim().replace(/\s+/g, '');
  return collapsed.length > 0 ? collapsed : null;
}

/**
 * Per-spawn override applied on top of the host-wide `AppConfig`. Used
 * to inject a session owner's personal Claude credentials so each user
 * spawns `claude` under their own identity. Any present field wins over
 * the host config; absent fields fall through.
 */
export interface SpawnEnvOverride {
  /** Anthropic API key (raw `sk-ant-api03-…`). Empty / whitespace = no override. */
  anthropicApiKey?: string | null;
  /** `claude setup-token` OAuth bearer. Empty / whitespace = no override. */
  claudeCodeOAuthToken?: string | null;
  /** Cursor Agent CLI key — exported as CURSOR_API_KEY. */
  cursorApiKey?: string | null;
  /** Gemini CLI key — exported as GEMINI_API_KEY. */
  geminiApiKey?: string | null;
  /** Codex CLI key — fanned out to OPENAI_API_KEY and CODEX_API_KEY. */
  codexApiKey?: string | null;
  /** Grok (xAI) CLI key — exported as XAI_API_KEY, scoped to grok-cli only. */
  grokApiKey?: string | null;
  /** 1Password Service Account token — exported as OP_SERVICE_ACCOUNT_TOKEN. */
  onePasswordServiceAccountToken?: string | null;
}

export interface BuildSpawnEnvOptions {
  /** Per-user override; takes precedence over `cfg` for the matching fields. */
  userOverride?: SpawnEnvOverride | null;
  /**
   * Chat session id. When set (with `spawnCredsUserId` or `userId`) and the
   * deployment has no global `cfg.apiKey`, mints a per-session `ahub_*` token
   * into `<dataDir>/spawn-creds/<sessionId>.token` for `ah-api.sh`.
   */
  sessionId?: string | null;
  /**
   * User id for spawn-creds minting. Defaults to `userId` when omitted.
   * Chat passes `credsOwnerId ?? ownerId` so reviewer sessions (NULL owner)
   * still get org-owner API access without stamping session ownership.
   */
  spawnCredsUserId?: string | null;
  /**
   * Owning user id. When set, the spawn runs with HOME pinned to
   * `<dataDir>/per-user-creds/<userId>/home` so CLI engines that
   * authenticate via HOME (`cursor-agent`, `codex`, Gemini OAuth) write
   * their caches to a per-user subtree instead of the shared operator
   * HOME. See `server/per-user-home.ts` for the directory contract.
   *
   * Filesystem errors creating the directory are swallowed — the spawn
   * falls back to the host HOME so a transient FS error cannot block a
   * chat. When `userId` is null / undefined the spawn keeps the host
   * HOME inherited from `process.env`, preserving today's behavior for
   * the legacy global-apiKey path.
   */
  userId?: string | null;
  /**
   * Engine about to receive this env. Host-wide provider keys that are only
   * safe for a specific CLI are injected exclusively through this gate.
   */
  engine?: string | null;
  /**
   * Give the spawn the owner's own per-session `ahub_*` token as
   * `AGENT_HUB_API_KEY`, never the global break-glass key. API calls then
   * carry the owner's role and project visibility. With no owner or a failed
   * mint the key is removed, so the spawn fails closed.
   */
  userScopedApiKey?: boolean;
}

/** Treat null / undefined / empty / whitespace-only as "not provided". */
function presentString(v: string | null | undefined): string | null {
  if (v == null) return null;
  const trimmed = v.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function buildSpawnEnv(
  cfg: AppConfig = config,
  opts: BuildSpawnEnvOptions = {},
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = childEnvFromHub(process.env, opts.sessionId);
  // Merge the login-shell PATH into the spawn env so newly-installed CLIs
  // (aws, gh, etc.) are visible without restarting the server. See
  // server/shell-path.ts for the full rationale.
  env.PATH = resolveSpawnPath(process.env.PATH);

  // Skill-script contract: make the bundled skill wrappers reachable on first
  // call. Export the agent-hub skill root as `AGENT_HUB_SKILLS_DIR` and prepend
  // EVERY default-skill's `scripts/` dir to PATH so `board.sh`, `wiki-search.sh`
  // AND the domain wrappers (`aws-whoami.sh`, `gh-pr.sh`, `gcloud-q.sh`,
  // `google-cal.sh`, …) all resolve by bare name regardless of
  // the session's CWD or project. Without this the documented commands fail and
  // agents fall back to hand-rolled curl (which then 401s on JWT deployments)
  // or report the skill as broken. Prepend (not append) so the canonical
  // wrappers win over any same-named stragglers a project might carry;
  // `resolveSkillScriptsDirs` keeps `agent-hub/scripts` first so it wins ties.
  const skillsDir = resolveSkillsDir();
  if (skillsDir) {
    env.AGENT_HUB_SKILLS_DIR = skillsDir;
  }
  // mergePaths keeps first-seen order, dedupes (even if the host PATH already
  // contained a dir), and joins with the platform `path.delimiter` (`;` on
  // Windows). scriptsDirs[0] is agent-hub, so it lands leftmost and wins ties.
  const scriptsDirs = resolveSkillScriptsDirs();
  if (scriptsDirs.length > 0) {
    env.PATH = mergePaths(...scriptsDirs, env.PATH);
  }
  // Hub config must win over the server process env: spreading `process.env` would keep a stale
  // ANTHROPIC_API_KEY / CLAUDE_CODE_OAUTH_TOKEN after the user clears keys in Settings or switches
  // to OAuth-only — Anthropic then prefers the API key and breaks Bearer/OAuth with 401.
  //
  // Precedence for the two Claude credential vars (per-user → host →
  // unset). Each field is resolved independently so a user that has
  // only an API key still inherits the host's OAuth token, and vice
  // versa.
  const override = opts.userOverride ?? null;
  const ownerUserId = presentString(opts.userId);
  // Claude / Cursor / Codex credentials are strictly per-account: they come
  // ONLY from the acting user's `userOverride`. There is no host fallback —
  // a spawn with no per-user key for these engines simply gets none of these
  // vars set (and the session spawn path hard-fails before reaching here; see
  // `resolveSessionCliSpawnEnv`). This guarantees it is never ambiguous whose
  // keys a CLI is using: always the session owner's own login.
  const anthropicApiKey = presentString(override?.anthropicApiKey);
  if (anthropicApiKey) {
    env.ANTHROPIC_API_KEY = anthropicApiKey;
  } else {
    delete env.ANTHROPIC_API_KEY;
  }
  const rawOauth = presentString(override?.claudeCodeOAuthToken);
  const oauthToken = rawOauth ? normalizeClaudeSetupToken(rawOauth) : null;
  if (oauthToken) {
    env.CLAUDE_CODE_OAUTH_TOKEN = oauthToken;
  } else {
    delete env.CLAUDE_CODE_OAUTH_TOKEN;
  }
  const cursorApiKey = presentString(override?.cursorApiKey);
  if (cursorApiKey) {
    // Cursor Agent CLI (binary name `agent`) reads CURSOR_API_KEY when no
    // cached OAuth token is present. See
    // https://docs.cursor.com/en/cli/reference/authentication.
    env.CURSOR_API_KEY = cursorApiKey;
  } else {
    delete env.CURSOR_API_KEY;
  }
  // Gemini is the one host-configured engine: per-user override → host config.
  const geminiApiKey = presentString(override?.geminiApiKey) ?? presentString(cfg.geminiApiKey);
  if (geminiApiKey) {
    // The Gemini CLI reads GEMINI_API_KEY from the environment when no cached
    // OAuth token is present. See https://geminicli.com/docs/cli/cli-reference.
    env.GEMINI_API_KEY = geminiApiKey;
  } else {
    delete env.GEMINI_API_KEY;
  }
  // Recent Gemini CLI versions gate execution behind a "trusted folders" prompt
  // that cannot render in our headless spawns, so every non-interactive run
  // (chat, one-shot, cron, heartbeat, finalize) dies with
  // "Gemini CLI is not running in a trusted directory". Auto-approve the
  // workspace for the spawn the same way `--skip-trust` would. Only the gemini
  // binary reads this var; other engines ignore it. See
  // https://geminicli.com/docs/cli/trusted-folders/#headless-and-automated-environments
  env.GEMINI_CLI_TRUST_WORKSPACE = 'true';
  // XAI_API_KEY must never leak into non-Grok sessions. The engine-scoped
  // helper strips inherited values and adds the key back only for grok-cli —
  // preferring the acting user's own key over the host xAI key.
  applyEngineScopedSpawnEnv(env, cfg, opts.engine, override?.grokApiKey);
  // A host META_API_KEY beats the per-user Muse login, so it must never reach
  // any spawn; Muse-specific isolation is applied for muse-code below.
  delete env.META_API_KEY;
  const codexApiKey = presentString(override?.codexApiKey);
  if (codexApiKey) {
    // The Codex CLI reads OPENAI_API_KEY (preferred) or CODEX_API_KEY from the
    // environment when no ChatGPT OAuth token is cached. See
    // https://developers.openai.com/codex/noninteractive. We set both so either
    // variable name works regardless of which the installed CLI version prefers.
    env.OPENAI_API_KEY = codexApiKey;
    env.CODEX_API_KEY = codexApiKey;
  } else {
    // Don't leak a stale host-process OPENAI_API_KEY into the Codex spawn when
    // the user has explicitly cleared their key but the server process still
    // carries the env var inherited at startup.
    delete env.OPENAI_API_KEY;
    delete env.CODEX_API_KEY;
  }

  // 1Password is strictly per-user: a token in the host env must never reach
  // another user's session. Connect vars override a service account token in
  // the `op` CLI, so they are dropped too.
  delete env.OP_SERVICE_ACCOUNT_TOKEN;
  delete env.OP_CONNECT_HOST;
  delete env.OP_CONNECT_TOKEN;
  const onePasswordToken = presentString(override?.onePasswordServiceAccountToken);
  if (onePasswordToken) env.OP_SERVICE_ACCOUNT_TOKEN = onePasswordToken;

  // Hub API access for shell wrappers under the agent-hub skill (scripts/*.sh).
  // Reads `cfg.apiKey` at every call so a config rotation propagates to every
  // *new* spawn (heartbeat, cron, multi-agent, slack, design-chat,
  // one-shot, …) without a server restart. Long-running chat sessions whose
  // env was frozen pre-rotation recover via the per-session spawn-creds file
  // (see `server/spawn-creds-file.ts`); this var is the env-first path that
  // `ah-api.sh:ah_resolve_key` consults before the file fallback.
  //
  // We explicitly delete when `cfg.apiKey` is empty so a stale value inherited
  // from `process.env` (set at server start, then cleared in Settings) can't
  // shadow the current config.
  if (cfg.apiKey) {
    env.AGENT_HUB_API_KEY = cfg.apiKey;
  } else {
    delete env.AGENT_HUB_API_KEY;
  }
  // Where `ah-api.sh` finds the per-session token written by `/api/auth/setup`
  // recovery. The data folder itself is not handed over: a Hub started in the
  // session would open it. `AGENT_HUB_DATA_DIR` is a scratch folder here.
  env.AGENT_HUB_SPAWN_CREDS_DIR = path.join(cfg.dataDir, 'spawn-creds');

  // Per-user HOME — isolates `.cursor`, `.codex`, etc. CLI caches per
  // Hub user so each user's "Sign in with browser" / device-auth flow
  // writes tokens under their own subtree, and every downstream spawn
  // owned by that user reads the same cache. When `userId` is unset we
  // pin HOME to `<dataDir>/host-creds/home` so operator OAuth survives
  // container/instance restarts (Docker `/data` volume).
  //
  // The local desktop app is the exception: its one user owns the machine, so
  // spawns keep the real HOME (their ~/.ssh, ~/.gitconfig, shell profile and
  // CLI logins) and the CLAUDE_CONFIG_DIR / CODEX_HOME they set themselves.
  // See server/local-cli-home.ts.
  if (isLocalBundledServer()) {
    env.HOME = os.homedir();
  } else if (ownerUserId) {
    try {
      env.HOME = ensurePerUserHome(ownerUserId, cfg.dataDir);
      // Resolve Claude's cache under the effective HOME, including inside remote workers.
      delete env.CLAUDE_CONFIG_DIR;
    } catch {
      // Best-effort: a transient FS error must never block a spawn.
      // Fall through to the host HOME inherited via process.env.
    }

    // Per-user CODEX_HOME — see per-user-codex-device-login.ts.
    //
    // We set CODEX_HOME (engine-isolated, separate from the per-user
    // HOME above) ONLY when the user has actually completed a per-user
    // device login. Setting it eagerly for every user would point the
    // codex CLI at an empty directory and break the API-key fallback
    // path (no cached chatgpt auth + no apikey on disk → codex prompts
    // for login, which never works headless).
    //
    // Note: there is a deliberate small window where a user has finished
    // logging in to per-user CODEX_HOME but `buildSpawnEnv` runs before
    // the on-disk `auth.json` is durable — in that case the spawn falls
    // back to the per-user HOME's `.codex` (which is empty), and the
    // next spawn picks up CODEX_HOME normally. Acceptable: the user
    // re-issues their request and it works.
    if (hasPopulatedCodexDeviceAuth(ownerUserId, cfg.dataDir)) {
      try {
        env.CODEX_HOME = perUserCodexHomePath(ownerUserId, cfg.dataDir);
      } catch {
        // Invalid userId — leave CODEX_HOME alone. The HOME pin above
        // already gave us a useful fallback.
      }
    } else {
      // Defence-in-depth: a server started with CODEX_HOME in its env
      // would otherwise leak that value into spawns owned by users
      // who have not signed in per-user. Drop it so codex falls back
      // to `<HOME>/.codex` under the per-user HOME pin instead.
      delete env.CODEX_HOME;
    }
  } else {
    try {
      env.HOME = ensureHostCliHome(cfg.dataDir);
      // Codex reads CODEX_HOME when set; drop a stale server-process value
      // so host spawns use `<persistent HOME>/.codex` (same tree as
      // `/api/config/codex-auth` device login).
      delete env.CODEX_HOME;
    } catch {
      /* fall through to process.env.HOME */
    }
  }

  const sessionId = presentString(opts.sessionId);
  const spawnCredsUserId = presentString(opts.spawnCredsUserId) ?? ownerUserId;
  const userScopedApiKey = opts.userScopedApiKey === true;
  if (sessionId && spawnCredsUserId) {
    ensureSpawnCredsForSession({
      sessionId,
      ownerUserId: spawnCredsUserId,
      cfg,
      force: userScopedApiKey,
    });
  }
  if (userScopedApiKey) {
    delete env.AGENT_HUB_API_KEY;
    if (sessionId && spawnCredsUserId) {
      try {
        const tok = readSpawnCredsFile(sessionId, cfg.dataDir);
        if (tok) env.AGENT_HUB_API_KEY = tok;
      } catch {
        /* fail closed: no key rather than the break-glass one */
      }
    }
  }

  // JWT-only deployments mint a per-session `ahub_*` token on disk but leave
  // `cfg.apiKey` empty. Without this, spawned agents inherit an empty
  // `AGENT_HUB_API_KEY` and every hand-rolled curl (or skill doc that omits
  // auth headers) hits 401 — kanban card creation silently fails. Inject the
  // freshly minted token here; `ah-api.sh` still re-reads the file on every
  // call for mid-flight `/api/auth/setup` recovery.
  if (!userScopedApiKey && !cfg.apiKey && sessionId) {
    try {
      const spawnTok = readSpawnCredsFile(sessionId, cfg.dataDir);
      if (spawnTok) {
        env.AGENT_HUB_API_KEY = spawnTok;
      }
    } catch {
      /* best-effort — spawn proceeds; ah-api.sh may still read the file */
    }
  }

  if (sessionId) applySessionTmpDir(env, sessionId, cfg.dataDir);

  if (opts.engine === 'muse-code') applyMuseSpawnEnv(env);

  // Strip inherited venv relocation vars and pin npm/node-gyp at the image
  // Python so a leftover `.venv` cannot break native addon compiles.
  sanitizeSpawnPythonEnv(env);

  return env;
}

export function applyEngineScopedSpawnEnv(
  env: NodeJS.ProcessEnv,
  cfg: AppConfig = config,
  engine?: string | null,
  overrideXaiApiKey?: string | null,
): NodeJS.ProcessEnv {
  delete env.XAI_API_KEY;
  if (engine !== 'grok-cli') return env;
  // Grok Build CLI reads XAI_API_KEY from the environment when no `grok login`
  // cached token is present in the acting user's HOME. Only the per-user key
  // may be injected — there is no host fallback.
  const xaiApiKey = presentString(overrideXaiApiKey);
  if (xaiApiKey) {
    env.XAI_API_KEY = xaiApiKey;
  }
  return env;
}

/**
 * Normalize an operator-supplied Hub API base URL to `http(s)://host[:port]`
 * (origin only; paths are discarded). Invalid URLs / non-http(s) schemes
 * yield null — callers fall back to loopback when every layer is unusable.
 */
export function normalizedHttpOriginForAgentHub(raw: string | null | undefined): string | null {
  if (raw == null) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const withoutTrailingSlash = trimmed.replace(/\/+$/, '');
  try {
    const u = new URL(withoutTrailingSlash);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    return u.origin;
  } catch {
    return null;
  }
}

/**
 * Normalize a configured HTTP(S) URL to the REST base used for
 * `AGENT_HUB_URL` on spawned CLIs. Matches the `base` construction in
 * `getRedirectUri` (`server/routes/github-oauth.ts`): trim, strip trailing
 * slashes from the **full** string (so pathname is preserved), parse as URL,
 * require `http:` / `https:`.
 */
export function normalizedHttpSpawnBaseForAgentHub(raw: string | null | undefined): string | null {
  if (raw == null) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const base = trimmed.replace(/\/+$/, '');
  try {
    const u = new URL(base);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    return base;
  } catch {
    return null;
  }
}

/**
 * Base URL injected as `AGENT_HUB_URL` for spawned CLI processes (skills,
 * kanban helpers, reviewer curl templates, etc.).
 *
 * Remote tool sandboxes may not share loopback with the Hub process —
 * configuring `AGENT_HUB_AGENT_URL`, `agentHubUrl` in config.json, or
 * `AGENT_HUB_PUBLIC_URL` / `publicUrl` gives them a reachable address.
 *
 * Precedence:
 *   1. `AGENT_HUB_AGENT_URL` env or `agentHubUrl` in config.json
 *   2. Normalized `publicUrl` (same path rules as GitHub OAuth redirect base)
 *   3. `http://127.0.0.1:${getActualPort()}`
 */
export function resolveAgentHubApiBaseForSpawn(cfg: AppConfig): string {
  const explicit = normalizedHttpSpawnBaseForAgentHub(
    resolve('AGENT_HUB_AGENT_URL', 'agentHubUrl', null),
  );
  if (explicit) return explicit;
  const pub = normalizedHttpSpawnBaseForAgentHub(cfg.publicUrl);
  if (pub) return pub;
  return `http://127.0.0.1:${getActualPort()}`;
}

export default config;
