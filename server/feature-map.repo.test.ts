/** This repository's own feature map loads. A merge of two branches' entries can break it. */
import path from 'path';
import { fileURLToPath } from 'url';
import { expect, it } from 'vitest';
import { loadFeatureMap } from './feature-map.js';

it('loads .agent-hub/features.yaml', async () => {
  const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const { error, map } = await loadFeatureMap(repo);
  expect(error).toBeNull();
  expect(map?.features.length).toBeGreaterThan(0);
});
