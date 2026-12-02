import { defineConfig, devices } from '@playwright/test';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { finalizeJunitReporter } from './finalize-junit.js';

/**
 * Local desktop mode (`npm run test:e2e:local`).
 *
 * Kept apart from the main E2E config because Open Folder, work-in-place
 * sessions and the local-only routes exist only when the server runs with
 * AGENT_HUB_MODE=local (what Electron and `npm run dev:local` set). The main
 * suite runs a multi-user Hub that refuses those routes.
 *
 * The server gets an allowlisted environment, a throwaway data dir and HOME,
 * and fake agent CLIs, so no spec can reach a remote Hub or a real CLI.
 */

const SERVER_PORT = Number(process.env.E2E_LOCAL_SERVER_PORT) || 4071;
const CLIENT_PORT = Number(process.env.E2E_LOCAL_CLIENT_PORT) || 4070;
const TEST_DIR = './local';
const here = path.dirname(fileURLToPath(import.meta.url));
const FAKE_CLI = path.join(here, 'organizations', 'fake-agent-cli.sh');

// Playwright evaluates the config in the runner and again in each worker;
// the env var keeps them on the same root so specs can find it.
const ROOT =
  process.env.E2E_LOCAL_ROOT ||
  (process.env.E2E_LOCAL_ROOT = mkdtempSync(path.join(os.tmpdir(), 'agent-hub-e2e-local-')));
const DATA_DIR = path.join(ROOT, 'data');
const HOME = path.join(ROOT, 'home');
mkdirSync(DATA_DIR, { recursive: true });
mkdirSync(HOME, { recursive: true });
const PROJECTS_FILE = path.join(DATA_DIR, 'projects.json');
// Workers evaluate this file again; seed once so the server's list survives.
if (!existsSync(PROJECTS_FILE)) writeFileSync(PROJECTS_FILE, '[]');

/** PATH without session spawn guards, which wrap git and refuse outside a Hub session. */
const cleanPath = (process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin')
  .split(path.delimiter)
  .filter((entry) => entry && !entry.includes('spawn-guards') && !entry.includes('default-skills'))
  .join(path.delimiter);

const serverEnv: Record<string, string> = {
  PATH: cleanPath,
  LANG: process.env.LANG || 'C.UTF-8',
  TMPDIR: os.tmpdir(),
  HOME,
  NODE_ENV: 'development',
  AGENT_HUB_MODE: 'local',
  AGENT_HUB_PORT: String(SERVER_PORT),
  AGENT_HUB_DATA_DIR: DATA_DIR,
  AGENT_HUB_PROJECTS_DIR: path.join(HOME, 'projects'),
  CLAUDE_BIN: FAKE_CLI,
  CURSOR_BIN: FAKE_CLI,
  CODEX_BIN: FAKE_CLI,
  GEMINI_BIN: FAKE_CLI,
  GROK_BIN: FAKE_CLI,
  AGENT_HUB_PROVISIONING_STUB: '1',
  AGENT_HUB_DISABLE_INITIAL_BUILD: '1',
  AGENT_HUB_DISABLE_PUSH_CI: '1',
};

const shellQuote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;

export default defineConfig({
  testDir: TEST_DIR,
  fullyParallel: false,
  forbidOnly: !!process.env.CI,
  retries: 0,
  workers: 1,
  timeout: 90_000,
  expect: { timeout: 15_000 },
  reporter: [
    [process.env.CI ? 'github' : 'list'],
    ['html', { open: 'never', outputFolder: 'playwright-report-local' }],
    ...finalizeJunitReporter('e2e-local', TEST_DIR),
  ],
  outputDir: 'test-results-local',
  globalTeardown: './local/teardown.ts',
  use: {
    baseURL: `http://localhost:${CLIENT_PORT}`,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    actionTimeout: 15_000,
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  webServer: [
    {
      // Playwright merges the runner's environment into webServer env, so the
      // allowlist goes through `env -i` instead.
      command: `env -i ${Object.entries(serverEnv)
        .map(([k, v]) => `${k}=${shellQuote(v)}`)
        .join(' ')} ${shellQuote(process.execPath)} --import tsx index.ts`,
      cwd: '../server',
      port: SERVER_PORT,
      reuseExistingServer: false,
      timeout: 90_000,
    },
    {
      command: `npx vite --port ${CLIENT_PORT} --strictPort`,
      cwd: '../client',
      port: CLIENT_PORT,
      reuseExistingServer: false,
      env: {
        PATH: process.env.PATH ?? '',
        HOME: process.env.HOME ?? '',
        VITE_API_PORT: String(SERVER_PORT),
      },
      timeout: 60_000,
    },
  ],
});
