/**
 * Syntax colors for the phone's read-only diffs and files. A phone app ships
 * as one bundle, so it carries no highlight.js grammars: the Hub colors the
 * code (`POST /api/highlight`) and the app renders the runs it returns. Until
 * they arrive, or when the Hub cannot answer, code shows plain.
 */
import { useEffect, useRef, useState } from 'react';
import {
  HIGHLIGHT_LIMITS,
  PLAIN_LANGUAGE,
  fromWireLines,
  type SyntaxToken,
  type WireLine,
} from '@shared/codeLanguage';
import { api } from './api';

/** Per block, per line, the colored runs. */
export type HighlightedBlocks = SyntaxToken[][][];

/** Recently colored requests by language and code; diff screens re-render often. */
const cache = new Map<string, HighlightedBlocks>();
const pending = new Map<string, Promise<HighlightedBlocks | null>>();
const CACHE_SIZE = 48;

/** Whether the Hub would color these blocks at all, so plain code skips the request. */
export function canHighlight(language: string, blocks: string[]): boolean {
  if (language === PLAIN_LANGUAGE || !blocks.length) return false;
  if (blocks.length > HIGHLIGHT_LIMITS.maxBlocks) return false;
  let total = 0;
  for (const block of blocks) total += block.length;
  return total > 0 && total <= HIGHLIGHT_LIMITS.maxTotalChars;
}

function keyFor(language: string, blocks: string[]): string {
  return `${language}\u0000${blocks.join('\u0001')}`;
}

/** Ask the Hub for colors, once per distinct request; null when it cannot answer. */
export function fetchHighlight(
  language: string,
  blocks: string[],
): Promise<HighlightedBlocks | null> {
  const key = keyFor(language, blocks);
  const hit = cache.get(key);
  if (hit) return Promise.resolve(hit);
  let request = pending.get(key);
  if (!request) {
    request = Promise.resolve()
      .then(() => api.highlightCode(language, blocks))
      .then((body: any) => {
        if (!body || !Array.isArray(body.blocks) || body.blocks.length !== blocks.length)
          return null;
        const result = (body.blocks as WireLine[][]).map(fromWireLines);
        cache.set(key, result);
        if (cache.size > CACHE_SIZE) cache.delete(cache.keys().next().value!);
        return result;
      })
      .catch(() => null)
      .finally(() => pending.delete(key));
    pending.set(key, request);
  }
  return request;
}

/** Colors already fetched for these blocks, without asking. */
export function cachedHighlight(language: string, blocks: string[]): HighlightedBlocks | null {
  return cache.get(keyFor(language, blocks)) ?? null;
}

/**
 * The Hub's colors for `blocks`, or null while they load, when the language
 * is plain, or when the request fails. Pass null to color nothing.
 */
export function useHighlightedBlocks(
  language: string,
  blocks: string[] | null,
): HighlightedBlocks | null {
  const wanted = !!blocks && canHighlight(language, blocks);
  const key = wanted ? keyFor(language, blocks!) : null;
  const [state, setState] = useState<{ key: string | null; value: HighlightedBlocks | null }>(
    () => ({ key, value: wanted ? cachedHighlight(language, blocks!) : null }),
  );
  // `key` stands for the language and the blocks' content; the arrays
  // themselves are rebuilt on every render.
  const request = useRef({ language, blocks });
  request.current = { language, blocks };
  useEffect(() => {
    const { language: lang, blocks: code } = request.current;
    if (!key || !code) return undefined;
    let live = true;
    void fetchHighlight(lang, code).then((value) => {
      if (live) setState({ key, value });
    });
    return () => {
      live = false;
    };
  }, [key]);
  if (!key) return null;
  if (state.key === key) return state.value;
  return cachedHighlight(language, blocks!);
}
