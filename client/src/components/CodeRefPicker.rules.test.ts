import { describe, it, expect } from 'vitest';
import { buildCodeRefOptions } from './CodeRefPicker';

const rules = [
  { name: 'style/react', description: 'React conventions', personal: false },
  { name: 'personal:terse', description: null, personal: true },
];

describe('buildCodeRefOptions rules section', () => {
  it('lists matching rules after files and symbols', () => {
    const options = buildCodeRefOptions(
      'react',
      {
        items: [{ kind: 'file', path: 'src/react.ts', name: 'react.ts' } as any],
        active: null,
        symbols: false,
      },
      [],
      rules,
    );
    expect(options.map((o) => o.type)).toEqual(['item', 'rule']);
    expect(options[1]).toEqual({ type: 'rule', rule: rules[0] });
  });

  it('shows no rules when none match', () => {
    expect(buildCodeRefOptions('zzz', null, [], rules)).toEqual([]);
  });
});
