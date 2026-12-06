/**
 * Writes the shared design tokens into files that cannot import them.
 * `electron/design-tokens.test.ts` fails when the output is stale.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { withShellTokens } from '../electron/design-tokens-shell.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const shell = path.join(root, 'electron/code-mode-shell.html');
const before = fs.readFileSync(shell, 'utf8');
const after = withShellTokens(before);
if (after !== before) {
  fs.writeFileSync(shell, after);
  console.log('updated electron/code-mode-shell.html');
} else {
  console.log('electron/code-mode-shell.html is up to date');
}
