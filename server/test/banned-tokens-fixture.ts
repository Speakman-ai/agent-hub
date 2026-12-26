import { createHash } from 'crypto';
import { rollingHash } from '../banned-tokens.js';

/** A `.agent-hub/banned-tokens.json` body that bans one made-up word. */
export function bannedTokensFile(word: string, label = 'test name'): string {
  const sha256 = createHash('sha256').update(word).digest('hex');
  return JSON.stringify({
    tokens: [{ sha256, length: word.length, rolling: rollingHash(word), label }],
  });
}
