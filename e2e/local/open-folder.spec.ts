/**
 * Local desktop mode: a folder opened as a work-in-place project.
 *
 * The browser cannot drive Electron's folder picker, so the spec calls the
 * endpoint the picker feeds (POST /api/projects/open-folder) and then opens
 * the app on a new session of the folder's dev agent. Nothing here sends a
 * chat message, so no agent CLI runs, and no remote Hub is configured.
 */
import { test, expect } from '@playwright/test';
import { execFileSync } from 'child_process';
import { mkdirSync, writeFileSync } from 'fs';
import path from 'path';

const SERVER_PORT = Number(process.env.E2E_LOCAL_SERVER_PORT) || 4071;
const API = `http://localhost:${SERVER_PORT}/api`;

function makeGitFolder(name: string): string {
  const root = process.env.E2E_LOCAL_ROOT;
  if (!root) throw new Error('E2E_LOCAL_ROOT is unset; run with playwright.local.config.ts');
  const dir = path.join(root, 'folders', name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'README.md'), `# ${name}\n`);
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=e2e', '-c', 'user.email=e2e@e2e.test', ...args], {
      cwd: dir,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    });
  git('init', '-q', '-b', 'main');
  git('add', '.');
  git('commit', '-qm', 'init');
  return dir;
}

test('an opened folder works in place: terminal open, uncommitted changes listed, no Finalize', async ({
  page,
  request,
}) => {
  const folder = makeGitFolder('local-e2e-folder');

  const opened = await request.post(`${API}/projects/open-folder`, { data: { path: folder } });
  expect(opened.status(), await opened.text()).toBe(201);
  const project = await opened.json();
  expect(project.cwd).toBe(folder);
  expect(project.workInPlace).toBe(true);

  // Opening the same folder again returns the same project.
  const reopened = await request.post(`${API}/projects/open-folder`, { data: { path: folder } });
  expect(reopened.status()).toBe(200);
  expect((await reopened.json()).id).toBe(project.id);

  const agentId = `${project.id}-dev`;
  const created = await request.post(`${API}/agents/${agentId}/sessions`, {
    data: { name: 'Local folder session' },
  });
  expect(created.ok(), await created.text()).toBeTruthy();
  const session = await created.json();
  expect(session.use_worktree).toBeFalsy();

  await page.goto(`/#/chat?session=${session.id}&agent=${agentId}`);

  // A work-in-place session opens the terminal without being asked.
  await expect(page.getByTestId('session-terminal-pane')).toBeVisible();

  // An unlinked work-in-place project has nothing for Finalize to ship.
  await expect(page.getByTestId('finalize-button')).toHaveCount(0);
  await expect(page.getByTestId('cloud-finalize-open')).toHaveCount(0);

  writeFileSync(path.join(folder, 'notes.txt'), 'written outside the agent\n');
  // Narrow toolbars fold the session actions into a menu.
  const trigger = page.getByTestId('session-actions-trigger');
  if (await trigger.isVisible()) await trigger.click();
  await page.getByTestId('toggle-changes-pane').click();
  const pane = page.getByTestId('session-changes-pane');
  await expect(pane).toBeVisible();
  await expect(page.getByTestId('session-changes-pane-title')).toContainText('Uncommitted changes');
  await expect(
    page.getByTestId('session-changes-pane-file').filter({ hasText: 'notes.txt' }),
  ).toBeVisible();
  // Committed files are not changes.
  await expect(
    page.getByTestId('session-changes-pane-file').filter({ hasText: 'README.md' }),
  ).toHaveCount(0);
});
