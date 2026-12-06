import { defineConfig } from 'vitest/config';
import base from './vitest.config';

// Requires `npx playwright install chromium` from the repository root.
export default defineConfig({
  ...base,
  test: {
    ...base.test,
    include: ['src/**/*.browser-layout.test.tsx'],
    exclude: ['**/node_modules/**'],
  },
});
