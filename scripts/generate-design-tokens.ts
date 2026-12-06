/**
 * Writes the shared design tokens into files that cannot import them: the
 * shell page's CSS variables, the editor theme, its contributions in the
 * extension manifest and the chat code block colors.
 * `electron/design-tokens.test.ts` fails when the output is stale.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { GENERATED_FILES, readCurrent } from '../electron/design-tokens-generated.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
for (const file of GENERATED_FILES) {
  const before = readCurrent(root, file.path);
  const after = file.expected(before);
  if (after !== before) {
    fs.mkdirSync(path.dirname(path.join(root, file.path)), { recursive: true });
    fs.writeFileSync(path.join(root, file.path), after);
    console.log(`updated ${file.path}`);
  } else {
    console.log(`${file.path} is up to date`);
  }
}
