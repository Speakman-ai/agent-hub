/**
 * Test stand-in for the Hub's `POST /api/highlight`: marks a few keywords and
 * double-quoted strings, in the Hub's wire format. Only tests import this.
 */
const KEYWORDS = new Set(['const', 'let', 'def', 'return', 'import', 'export']);

export function fakeHighlightCode(language: string, blocks: string[]) {
  const colored = language !== 'plaintext';
  return Promise.resolve({
    language,
    blocks: blocks.map((block) =>
      block
        .split('\n')
        .map((line) =>
          (line.match(/"[^"]*"|\w+|[^\w"]+/g) ?? []).map((part) => [
            part,
            !colored
              ? ''
              : KEYWORDS.has(part)
                ? 'hljs-keyword'
                : part.startsWith('"')
                  ? 'hljs-string'
                  : '',
          ]),
        ),
    ),
  });
}
