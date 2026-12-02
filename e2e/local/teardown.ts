import { rmSync } from 'fs';

/** Removes the throwaway root playwright.local.config.ts created. */
export default async function globalTeardown() {
  const root = process.env.E2E_LOCAL_ROOT;
  if (root) rmSync(root, { recursive: true, force: true });
}
