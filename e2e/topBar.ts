import type { Page } from '@playwright/test';

/** Picks a project in the app top bar. */
export async function selectTopBarProject(page: Page, projectId: string) {
  await page.getByTestId('topbar-project-switcher').getByTestId('project-switcher').click();
  await page.getByTestId(`project-switcher-option-${projectId}`).click();
}

/** Opens a project page from the sidebar (`wiki`, `qa`, `pulls`, …), expanding its groups. */
export async function openTopBarPage(page: Page, projectId: string, key: string) {
  await selectTopBarProject(page, projectId);
  const collapsed = page
    .getByTestId(`sidebar-project-pages-${projectId}`)
    .locator('button[aria-expanded="false"]');
  while ((await collapsed.count()) > 0) await collapsed.first().click();
  await page.getByTestId(`sidebar-page-${key}`).click();
}
