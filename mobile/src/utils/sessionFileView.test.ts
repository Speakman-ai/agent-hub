import { expect, it } from 'vitest';
import { fileReadView } from './sessionFileView';

it('shows text, or says why a file cannot be shown', () => {
  expect(fileReadView({ content: 'x = 1\n' })).toEqual({ kind: 'text', text: 'x = 1\n' });
  expect(fileReadView({ binary: true }).kind).toBe('notice');
  expect(fileReadView({ tooLarge: true }).kind).toBe('notice');
  expect(fileReadView({ unsupportedEncoding: true }).kind).toBe('notice');
});
