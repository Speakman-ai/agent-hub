import { readFileSync, rmSync } from 'node:fs';
import path from 'node:path';

/** Retire only the old native chat-width file, after the page has saved its layout. */
export function createChatLayoutMigration(userData: string) {
  const file = path.join(userData, 'code-mode-layout.json');
  let width: number | null = null;
  try {
    const saved = JSON.parse(readFileSync(file, 'utf8')) as { panelWidth?: unknown };
    if (
      typeof saved?.panelWidth === 'number' &&
      Number.isFinite(saved.panelWidth) &&
      saved.panelWidth > 0
    ) {
      width = saved.panelWidth;
    }
  } catch {
    /* No saved width, or an invalid old file. */
  }
  return {
    width: () => width,
    complete() {
      // Keep the cached seed available to other Hub origins during this app run.
      // Never touch code-mode-browser.json, profiles or code-server workspaces.
      rmSync(file, { force: true });
    },
  };
}
