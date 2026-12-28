/** The QA page is a read-only list of what Finalize tested, with nothing to run or approve. */
import { test, expect } from '../fixtures.js';

test.describe('QA page', () => {
  test('shows an empty history with its filters, and answers a link to nothing', async ({
    page,
    seed,
  }) => {
    test.setTimeout(90_000);
    const project = await seed.project();
    await seed.agent({ projectId: project.id, name: 'QA E2E Dev', role: 'dev' });
    await page.goto(`/#/${encodeURIComponent(`qa:${project.id}`)}`);
    // The first page of a cold server.
    await expect(page.getByTestId('qa-page')).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId('qa-empty')).toContainText('Nothing has been tested yet');
    await page.getByLabel('Result').selectOption('failed');
    await expect(page.getByTestId('qa-empty')).toHaveText('No results match.');
    const buttons = page.getByTestId('qa-page').getByRole('button');
    await expect(buttons.filter({ hasText: /plan|run|approve|sign off|board/i })).toHaveCount(0);

    await page.goto(`/projects/${project.id}/qa?plan=gone&run=gone`);
    await expect(page.getByTestId('qa-link-notice')).toContainText('does not exist', {
      timeout: 30_000,
    });
  });
});
