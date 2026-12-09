import path from 'path';
import { fileURLToPath } from 'url';
import { defineConfig } from 'vitest/config';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

// Mobile (React Native / Expo) unit tests — pure-JS modules in `src/utils/`
// plus component-adjacent helpers (e.g. chatMessageUserFlags for ChatMessage).
export default defineConfig({
  resolve: {
    alias: {
      '@shared': path.join(repoRoot, 'shared'),
    },
    // Shared hooks import `react`; resolve the app's copy, as Metro does
    // (metro.config.js), not the one under shared/node_modules.
    dedupe: ['react'],
  },
  test: {
    globals: true,
    environment: 'node',
    // Stub static image assets (require('./x.png')) so image-loading components
    // are importable — see vitest.setup.assets.cjs.
    setupFiles: ['./vitest.setup.assets.cjs'],
    include: [
      'src/utils/**/*.test.ts',
      'src/hooks/**/*.test.ts',
      'src/hooks/**/*.test.tsx',
      'src/context/**/*.test.ts',
      'src/components/**/*.test.ts',
      'src/components/**/*.test.tsx',
      'src/screens/**/*.test.ts',
      'src/screens/**/*.test.tsx',
      'scripts/**/*.test.mjs',
    ],
  },
});
