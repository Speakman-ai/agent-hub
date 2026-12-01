import { describe, expect, it } from 'vitest';
import { collapseFormalValue, formatFormalChange, isFormalTraceView } from './formalTrace';

describe('formalTrace display helpers', () => {
  it('keeps short values whole and collapses long or multi-line ones', () => {
    expect(collapseFormalValue('count = 1')).toEqual({ text: 'count = 1', collapsed: false });
    expect(collapseFormalValue('x'.repeat(10), 4)).toEqual({ text: 'xxxx …', collapsed: true });
    expect(collapseFormalValue('[a |-> 1,\n b |-> 2]')).toEqual({
      text: '[a |-> 1, …',
      collapsed: true,
    });
  });

  it('formats a change as a new value or an old -> new transition', () => {
    expect(formatFormalChange({ name: 'count', after: '0' })).toBe('count = 0');
    expect(formatFormalChange({ name: 'count', before: '0', after: '1' })).toBe('count: 0 -> 1');
  });

  it('recognises the wire shape', () => {
    expect(isFormalTraceView({ schema: 1, failures: [], problems: [] })).toBe(true);
    expect(isFormalTraceView({ failures: [] })).toBe(false);
    expect(isFormalTraceView(null)).toBe(false);
  });
});
