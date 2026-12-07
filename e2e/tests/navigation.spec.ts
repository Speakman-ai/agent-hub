/**
 * Navigation tests — verify sidebar links and view switching.
 */

import { test, expect } from '../fixtures.js';
import { openTopBarPage, selectTopBarProject } from '../topBar.js';

test.describe('Sidebar navigation', () => {
  test('navigates to Settings view', async ({ page }) => {
    await page.goto('/');
    await page.waitForLoadState('networkidle');
    await page.getByTestId('topbar-settings').click();
    await expect(page.getByText('General')).toBeVisible();
  });

  test('navigates to Skills view', async ({ page }) => {
    await page.goto('/');
    await page.waitForLoadState('networkidle');
    await page.getByText('Skills').click();
    await expect(page.locator('text=Skills')).toBeVisible();
  });

  test('navigates to Kanban board for a project', async ({ seededApp }) => {
    const { page, project } = seededApp;
    await selectTopBarProject(page, project.id);
    await page.getByTestId('code-view-toggle-board').click();
    await expect(page.getByText('To Do')).toBeVisible({ timeout: 5000 });
  });

  test('navigates to Wiki for a project', async ({ seededApp }) => {
    const { page, project } = seededApp;
    await openTopBarPage(page, project.id, 'wiki');
    await expect(page.getByText('Wiki').first()).toBeVisible();
  });
});
