import path from 'path';
import { defineConfig } from 'vitest/config';

/**
 * Runs tests of the other packages that only read source files, for the
 * `consistency` job of .agent-hub/ci.yaml. It installs the root and server
 * packages only, so `client/vite.config.ts` and its like cannot load there.
 */
const root = path.resolve(import.meta.dirname, '..');

export default defineConfig({
  root,
  resolve: { alias: { '@shared': path.join(root, 'shared') } },
  test: {
    globals: true,
    include: ['{client,mobile}/src/**/*.test.{ts,tsx}', 'electron/*.test.ts'],
    testTimeout: 60_000,
  },
});
