import type { Page } from '@playwright/test';

/** Picks a project in the app top bar. */
export async function selectTopBarProject(page: Page, projectId: string) {
  await page.getByTestId('topbar-project-switcher').getByTestId('project-switcher').click();
  await page.getByTestId(`project-switcher-option-${projectId}`).click();
}

/** Opens a project page from the top bar's More menu (`wiki`, `qa`, `pulls`, …). */
export async function openTopBarPage(page: Page, projectId: string, key: string) {
  await selectTopBarProject(page, projectId);
  await page.getByTestId('topbar-more').click();
  await page.getByTestId(`topbar-more-${key}`).click();
}
