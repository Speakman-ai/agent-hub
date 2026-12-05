import { describe, expect, it } from 'vitest';
import { parseReActBlock } from '../chat.js';

const block = (action: Record<string, unknown>) =>
  `<agenthub:react>${JSON.stringify({ actions: [action] })}</agenthub:react>`;

describe('parseReActBlock: devtools', () => {
  it('validates the op and carries the parsed action', () => {
    const r = parseReActBlock(
      block({ tool: 'devtools', op: 'network', status: '4xx', url: '/api/*' }),
    );
    expect(r).toEqual({
      actions: [
        {
          tool: 'devtools',
          op: 'network',
          devtools: { op: 'network', status: [4], url: '/api/*', limit: 50 },
        },
      ],
    });
  });

  it('rejects a malformed devtools action with the reason', () => {
    expect(parseReActBlock(block({ tool: 'devtools', op: 'dom' }))).toEqual({
      error: 'malformed',
      detail: 'devtools dom requires selector (CSS)',
    });
    expect(parseReActBlock(block({ tool: 'devtools', op: 'hack' }))).toMatchObject({
      error: 'malformed',
    });
  });
});
