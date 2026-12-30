import { mkdirSync, writeFileSync, rmSync } from 'fs';
import path from 'path';
import os from 'os';
import crypto from 'crypto';
import { fileURLToPath } from 'url';
import { createRequire } from 'module';
import { promisify } from 'util';

// Per-FILE isolation. vitest invokes setupFiles before each test file is
// imported, so by overriding AGENT_HUB_DATA_DIR to a fresh random subdir
// here, every test file's first import of server/config.ts (which reads
// the env var at module load) sees a unique on-disk location. This is
// what lets `pool: 'forks'` + `isolate: true` run in parallel without
// leaking SQLite databases, projects.json, auth.json, etc. across files.
//
// Note: vitest forks reuse OS processes across files within a worker,
// so process.pid is NOT unique per file. The randomUUID subdir below is.
//
// vitest.config.ts seeded AGENT_HUB_DATA_DIR to a per-process base under
// os.tmpdir() — we nest one more level under it so cleanup is bounded and
// the safety rail in server/config.ts (which refuses to run tests pointing
// at the production data dir) still passes.
const BASE_DIR =
  process.env.AGENT_HUB_DATA_DIR ?? path.join(os.tmpdir(), `agent-hub-test-${process.pid}`);
const TEST_DATA_DIR = path.join(BASE_DIR, `file-${crypto.randomUUID()}`);

// Defence-in-depth: never let a test write outside os.tmpdir().
if (!TEST_DATA_DIR.startsWith(os.tmpdir())) {
  throw new Error(
    `[test/setup] AGENT_HUB_DATA_DIR must live under ${os.tmpdir()} for tests. Got: ${TEST_DATA_DIR}`,
  );
}

// Override BEFORE the test file body imports anything from server/.
process.env.AGENT_HUB_DATA_DIR = TEST_DATA_DIR;
// projectsDir defaults to ~/.agent-hub/projects (NOT under dataDir). Tests
// that POST /api/projects mkdir into that path leaked ~32k throwaway folders
// into the live Docker bind-mount and made provisioning copy-template fail
// with EACCES. Pin it under the same isolated tmp dir as dataDir.
process.env.AGENT_HUB_PROJECTS_DIR = path.join(TEST_DATA_DIR, 'projects');
mkdirSync(process.env.AGENT_HUB_PROJECTS_DIR, { recursive: true });
delete process.env.AGENT_HUB_API_KEY;
// App-wired push-CI / PR-CI triggers (smart-HTTP onPush, native PR create
// hooks) must never spawn the REAL finalize job runner in tests — it
// would `docker run --privileged`. Engine tests inject a mock
// `runJobPhase`, which bypasses this guard (see git-host/push-ci.ts).
process.env.AGENT_HUB_DISABLE_PUSH_CI = '1';
// Provisioning's initial-build kickoff dispatches a real agent session via
// the chat handler (CLI spawn) — same hard rule as above. Unit tests for
// the module pass `force: true` with mocked deps instead.
process.env.AGENT_HUB_DISABLE_INITIAL_BUILD = '1';
// Neutralize the session-branch git guard for tests. The spawn-guard `git`
// wrapper (server/finalize/spawn-guards/git) blocks `git checkout -b` /
// `git switch -c` / `git branch <name>` when AGENT_HUB_PROTECT_SESSION_BRANCH=1,
// which is set inside the Finalize DinD CI runner. Many tests build throwaway
// git repos and create branches in them (worktree.test.ts, native-pr/*,
// routes/pulls-native.test.ts, …) — those branch ops have nothing to do with
// the session-worktree invariant the guard protects, but would fail in the
// runner. Set the documented operator override so test-spawned branch ops pass
// through to real git regardless of the runner's guard env. This is the
// sanctioned override, not a guard defeat — no assertions are weakened.
process.env.AGENT_HUB_ALLOW_BRANCH_OPS = '1';
// Same rule for the external-push auto-review dispatch (Reviewer agent
// session spawn). Unit tests pass `force: true` with a mocked handleChat.
process.env.AGENT_HUB_DISABLE_AUTO_REVIEW = '1';
// Workspace cleanup's privileged-removal escalation (`forceRemoveWorkspaceTree`)
// would `docker run` a root container to unlink uid-0 leftovers. Tests run on
// node-owned temp fixtures where stage-1 `rm -rf` is sufficient, and must never
// shell out to docker — disable the escalation here.
process.env.AGENT_HUB_DISABLE_FORCE_RM_DOCKER = '1';
// Preview resource-limit pass (`applyPreviewResourceLimits`) would shell out to
// `docker update`. Tests never run real preview containers — disable it.
process.env.AGENT_HUB_DISABLE_PREVIEW_LIMITS = '1';
// The fleet scaler's tick also runs the idle-instance reaper, which builds real
// ECS / Auto Scaling clients. Scaler tests inject only an ECS client, so keep
// the reaper off by default; its own tests pass an explicit config and clients.
process.env.FINALIZE_FLEET_IDLE_INSTANCE_REAP = '0';
// Fresh deploy bootstrap env must not leak from the host (Agent Hub
// sessions, Docker, Terraform shells). If set, maybeAutoProvisionOwner runs at
// server boot, auth.json exists, and authMiddleware rejects unauthenticated
// API calls — most integration tests expect the legacy "no auth configured"
// open gate unless they attach Bearer tokens explicitly.
delete process.env.AGENT_HUB_DEFAULT_PASSWORD;
delete process.env.AGENT_HUB_DEFAULT_USERNAME;
// Deploy URL overrides in config.json must not leak from the host; tests
// write their own config.json and expect env not to win.
delete process.env.AGENT_HUB_PUBLIC_URL;
delete process.env.AGENT_HUB_AGENT_URL;
delete process.env.AGENT_HUB_CODEX_DANGER_BYPASS;
// Host-path translation env. Production deployments set these so
// compose-go can stat() build contexts at the host path (see
// server/preview/host-path-translation.ts). When a test process
// inherits them from the host (e.g. running vitest inside a Hub
// container that has them in its launch env), the strict resolver in
// resolveComposeProjectDirectory throws for any worktree path that
// isn't under those mapped roots — making the preview runtime
// tests fail with `worktree path is not under configured host roots`.
// Per-test fixtures that need these vars set them locally inside a
// try/finally; clearing them here gives every other test a clean slate.
delete process.env.AGENT_HUB_HOST_PROJECTS_DIR;
delete process.env.AGENT_HUB_HOST_WORKSPACES_DIR;
delete process.env.AGENT_HUB_HOST_MAC_PROJECTS_DIR;
delete process.env.AGENT_HUB_CONTAINER_PROJECTS_DIR;
delete process.env.AGENT_HUB_CONTAINER_WORKSPACES_DIR;
delete process.env.AGENT_HUB_CONTAINER_MAC_PROJECTS_DIR;
// Session-artifact / session-replay / upload storage must resolve to the local
// filesystem in tests. When the host (e.g. the Finalize CI runner) exports
// AGENT_HUB_ARTIFACTS_BUCKET, artifact + replay + attachment uploads route to
// real S3 and the runner's IAM role — which has no s3:PutObject grant — makes every
// POST /api/replays and POST /api/sessions/:id/artifacts 500. The artifacts /
// replays / rum tests all assert on local storage (`storageKind: 'local'`,
// 201), so clear these so no host env can silently flip storage to S3. A test
// that specifically exercises the S3 path sets the bucket locally in-fixture.
delete process.env.AGENT_HUB_ARTIFACTS_BUCKET;
delete process.env.AGENT_HUB_ARTIFACTS_BUCKET_REGION;

// Tests started from a session inherit what marks a second Hub, and would then see
// jobs, buckets and folders switched off. Tests about second Hubs set these.
delete process.env.AGENT_HUB_SESSION_ID;
delete process.env.AGENT_HUB_SECOND_HUB;
delete process.env.AGENT_HUB_DISABLE_DOCKER_FEATURES;
delete process.env.AGENT_HUB_PREVIEW;
delete process.env.AGENT_HUB_PREVIEW_FIXTURE;
delete process.env.AGENT_HUB_SPAWN_CREDS_DIR;
// The app under test starts its fleet scaler: with the runner's or the session's own
// fleet settings it would call AWS. Tests about these set them.
for (const name of Object.keys(process.env)) {
  if (/^FINALIZE_(FLEET|RUNNER_FLEET)_|^FINALIZE_RUNNER_BACKEND$|_BUCKET(_REGION)?$/.test(name)) {
    if (name !== 'FINALIZE_FLEET_IDLE_INSTANCE_REAP') delete process.env[name];
  }
}

// Hard guard: tests must never spawn the real CLI binaries
// History: tests that didn't mock `child_process` were spawning real `claude`
// children that never got reaped — they reparented to init, accumulated to
// ~20 instances holding ~250MB RSS each, and put the prod box into a swap
// death spiral. See CLAUDE.md "Testing — never spawn real CLI binaries".
//
// Two layers of protection:
//   1. Point CLAUDE_BIN / CURSOR_BIN / GEMINI_BIN / CODEX_BIN at a stub that
//      exits non-zero with a loud pointer to the fix. server/config.ts's
//      pickBin() prefers env-var paths when they exist, so this catches every
//      `spawn(claudeBin, ...)` site in the codebase.
//   2. Monkey-patch child_process.{spawn,spawnSync,execFile,execFileSync} via
//      the underlying CJS exports object so any DIRECT spawn('claude', ...)
//      that bypasses config also throws synchronously with a clear message.
//
// Tests that legitimately mock child_process (vi.mock) get their own mock
// and bypass this guard entirely — that's intended.
const SETUP_DIR = path.dirname(fileURLToPath(import.meta.url));
const NO_REAL_CLI = path.join(SETUP_DIR, 'fixtures', 'no-real-cli-in-tests.sh');
process.env.CLAUDE_BIN = NO_REAL_CLI;
process.env.CURSOR_BIN = NO_REAL_CLI;
process.env.GEMINI_BIN = NO_REAL_CLI;
process.env.CODEX_BIN = NO_REAL_CLI;
process.env.GROK_BIN = NO_REAL_CLI;
process.env.MUSE_BIN = NO_REAL_CLI;

const FORBIDDEN_BIN_RE =
  /(?:^|[/\\])(claude|claude-code|cursor-agent|gemini|codex|grok|muse)(?:\.exe)?$/i;

function makeGuard<T extends (...args: unknown[]) => unknown>(name: string, original: T): T {
  const wrapped = ((...args: unknown[]) => {
    const cmd = typeof args[0] === 'string' ? args[0] : '';
    if (cmd && FORBIDDEN_BIN_RE.test(cmd)) {
      throw new Error(
        `[test/setup] child_process.${name}(${JSON.stringify(cmd)}, ...) is forbidden in tests.\n` +
          `Tests must NEVER spawn the real claude/cursor/codex/gemini CLI binary.\n` +
          `Mock child_process (vi.mock('child_process', ...)) OR the wrapper that calls it,\n` +
          `e.g. vi.mock('./heartbeat.js', () => ({ runClaude: vi.fn() })).\n` +
          `See CLAUDE.md "Testing — never spawn real CLI binaries in tests".`,
      );
    }
    return (original as (...a: unknown[]) => unknown)(...args);
  }) as T;
  // Preserve util.promisify.custom so `promisify(execFile)` keeps its
  // documented `{ stdout, stderr }` resolution shape. Without this, the
  // generic callback-based promisify takes over and resolves to just the
  // raw stdout string — breaking every caller that destructures the result
  // (e.g. worktree.ts's runGit uses `const { stdout } = await execFileP(...)`,
  // which would then read `.stdout` off a string and throw).
  const customSym = (promisify as unknown as { custom: symbol }).custom;
  const customImpl = (original as unknown as Record<symbol, unknown>)[customSym];
  if (typeof customImpl === 'function') {
    (wrapped as unknown as Record<symbol, unknown>)[customSym] = customImpl;
  }
  return wrapped;
}

// child_process is a CJS module; require it via createRequire so we can mutate
// the exports object directly. ESM `import * as cp` would give us a frozen
// namespace, and reassignments to it would be silent no-ops.
const requireCjs = createRequire(import.meta.url);
const cp = requireCjs('child_process');
cp.spawn = makeGuard('spawn', cp.spawn);
cp.spawnSync = makeGuard('spawnSync', cp.spawnSync);
cp.execFile = makeGuard('execFile', cp.execFile);
cp.execFileSync = makeGuard('execFileSync', cp.execFileSync);

// Hard guard: tests must never hit a live deployment over the network
// Sibling rail to the CLI-spawn guard above and the DB-safety rail in
// server/db-safety.ts. Wraps global fetch so any call to a non-loopback host
// throws with a loud pointer to mock it. Loopback (supertest, preview health
// probes) passes through; a mocked globalThis.fetch bypasses the guard. See
// CLAUDE.md "Testing — tests must never hit a live deployment".
const { installTestNetworkGuard } = await import('./network-guard.js');
installTestNetworkGuard();

// The local embedding model downloads ~34 MB from the Hugging Face Hub and
// runs ONNX inference in a worker thread, where the fetch guard above does not
// reach. Tests get a runner that always fails, so a test with no Gemini key
// takes the FTS fallback. Inject a fake with `setEmbedClient(...)` or
// `createLocalEmbedClient({ createRunner })` instead.
vi.mock('../local-embeddings.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../local-embeddings.js')>();
  return {
    ...actual,
    createWorkerRunner: () => ({
      embed: () =>
        Promise.reject(
          new Error(
            '[test/setup] the real local embedding model is forbidden in tests; inject a fake client or runner',
          ),
        ),
      dispose: () => {},
    }),
  };
});

// Async DB read facade: route handlers migrated to the reader pool (Phase-2
// async-DB) call the facade instead of a synchronous SELECT. In tests we
// install the synchronous-backed facade so those handlers run without spawning
// worker_threads (fast, deterministic, no async teardown / open-handle leak),
// while still exercising the exact same async handler code. The reader pool
// itself is covered directly by reader-pool.test.ts / read-facade.test.ts.
const { setReadFacadeForTesting, syncReadFacade } = await import('../db-async/read-facade.js');
setReadFacadeForTesting(syncReadFacade);

// Test databases never need to survive a crash, and switching each new one to WAL
// waits on several disk syncs. A test about sync cost can set the pragma itself.
const sqliteProto = requireCjs('better-sqlite3').prototype;
const sqlitePragma = sqliteProto.pragma;
sqliteProto.pragma = function (this: unknown, source: string, options?: unknown) {
  if (/^\s*journal_mode\s*=\s*wal/i.test(source)) sqlitePragma.call(this, 'synchronous = OFF');
  return sqlitePragma.call(this, source, options);
};

// Files run side by side, so one can lose the CPU for longer than vitest's 1 s
// default. A wait that succeeds still returns as soon as it does.
const WAIT_TIMEOUT_MS = 10_000;
const { waitFor, waitUntil } = vi;
vi.waitFor = (callback, options) =>
  waitFor(callback, options === undefined ? { timeout: WAIT_TIMEOUT_MS } : options);
vi.waitUntil = (callback, options) =>
  waitUntil(callback, options === undefined ? { timeout: WAIT_TIMEOUT_MS } : options);

mkdirSync(TEST_DATA_DIR, { recursive: true });
writeFileSync(path.join(TEST_DATA_DIR, 'projects.json'), '[]');

// PR-env kill switch is ON in production (epic 88367984) — every PR-env
// code path short-circuits. PR-Env Removal #4 has now deleted the
// remaining backing code (the PR-env subsystem directory, three crons,
// and W4 observability routes), so the killswitch's last in-process
// consumer is the `features.prEnv` flag served by `/api/config`. We
// still flip it OFF here so any pre-existing test that imports the
// flag indirectly sees the historical "feature available" shape — the
// dedicated killswitch test (`server/pr-env-killswitch.test.ts`) flips
// it back on for the assertions that prove the production gate fires.
//
// Imported lazily so the module's module-level state is reset for every
// test file (per-FILE isolation matches the rest of this setup).
await import('../pr-env-killswitch.js').then((mod) => {
  mod.__setPrEnvKillSwitchForTests(false);
});

afterAll(async () => {
  try {
    const { sessionTmpRoot } = await import('../session-tmp-dir.js');
    rmSync(sessionTmpRoot(TEST_DATA_DIR), { recursive: true, force: true });
  } catch {
    // Best-effort cleanup
  }
  try {
    rmSync(TEST_DATA_DIR, { recursive: true, force: true });
  } catch {
    // Best-effort cleanup
  }
});
