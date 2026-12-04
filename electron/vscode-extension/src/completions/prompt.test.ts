import { parseAiRequest } from '../../../code-mode-ai-protocol.js';
import {
  buildCompletionPrompt,
  completionMode,
  DEFAULT_BUDGETS,
  headChars,
  tailChars,
  type PromptBudgets,
  type PromptInput,
} from './prompt.js';

function input(over: Partial<PromptInput> = {}): PromptInput {
  return {
    before: 'const a = ',
    after: ';\n',
    languageId: 'typescript',
    relativePath: 'src/a.ts',
    neighbors: [],
    mode: 'line',
    maxLines: 8,
    ...over,
  };
}

const size = (b: ReturnType<typeof buildCompletionPrompt>) =>
  (b.request.system ?? '').length + b.prefix.length + b.suffix.length;

describe('completion mode', () => {
  it('completes one line when code follows the cursor on its line', () => {
    expect(completionMode('if (', ') {}')).toBe('line');
    expect(completionMode('const x = foo', '\n')).toBe('line');
  });

  it('completes a block on a blank line or after an opener', () => {
    expect(completionMode('function f() {\n  ', '\n}')).toBe('block');
    expect(completionMode('function f() {', '\n}')).toBe('block');
    expect(completionMode('def f(x):', '\n')).toBe('block');
    expect(completionMode('const f = () =>', '')).toBe('block');
  });
});

describe('budget slicing', () => {
  it('keeps the end of the prefix and the start of the suffix, on line boundaries when cheap', () => {
    const text = Array.from({ length: 100 }, (_, i) => `line ${i}`).join('\n');
    const tail = tailChars(text, 50);
    expect(text.endsWith(tail)).toBe(true);
    expect(tail.startsWith('line')).toBe(true);
    expect(tail.length).toBeLessThanOrEqual(50);
    const head = headChars(text, 50);
    expect(text.startsWith(head)).toBe(true);
    expect(head.endsWith('\n')).toBe(true);
    expect(tailChars('abc', 0)).toBe('');
  });
});

describe('buildCompletionPrompt', () => {
  it('sends plain code as prompt and suffix and the rest in the system instruction', () => {
    const b = buildCompletionPrompt(
      input({ neighbors: [{ path: 'src/b.ts', text: 'export const b = 1;\n'.repeat(20) }] }),
    );
    expect(b.request).toMatchObject({
      purpose: 'completion',
      prompt: 'const a = ',
      suffix: ';\n',
      temperature: 0,
    });
    expect(b.request.system).toContain('Language: typescript. File: src/a.ts.');
    expect(b.request.system).toContain('--- src/b.ts\nexport const b = 1;');
    expect(b.request.system).toContain('Complete the current line only');
    expect(parseAiRequest(JSON.parse(JSON.stringify(b.request))).ok).toBe(true);
  });

  it('caps block completions by lines in the instruction and output tokens', () => {
    const b = buildCompletionPrompt(input({ mode: 'block', maxLines: 4 }));
    expect(b.request.system).toContain('at most 4 lines');
    expect(b.request.maxOutputTokens).toBe(256);
    expect(buildCompletionPrompt(input()).request.maxOutputTokens).toBe(128);
  });

  it('favors the prefix over the suffix within their budgets', () => {
    const before = 'b'.repeat(20_000);
    const after = 'a'.repeat(20_000);
    const b = buildCompletionPrompt(input({ before, after }));
    expect(b.prefix.length).toBe(DEFAULT_BUDGETS.prefixChars);
    expect(b.suffix.length).toBe(DEFAULT_BUDGETS.suffixChars);
    expect(b.prefix.length).toBeGreaterThan(b.suffix.length);
  });

  it('never exceeds the hard cap: drops other files, then suffix, then prefix', () => {
    const budgets: PromptBudgets = {
      prefixChars: 3_000,
      suffixChars: 2_000,
      neighborChars: 2_000,
      neighborFileChars: 1_000,
      totalChars: 4_500,
    };
    const neighbors = [
      { path: 'x.ts', text: 'x'.repeat(5_000) },
      { path: 'y.ts', text: 'y'.repeat(5_000) },
    ];
    const b = buildCompletionPrompt(
      input({ before: 'b'.repeat(9_000), after: 'a'.repeat(9_000), neighbors }),
      budgets,
    );
    expect(size(b)).toBeLessThanOrEqual(budgets.totalChars);
    expect(b.request.system).not.toContain('Other open files');
    expect(b.prefix.length).toBe(3_000);
    expect(b.suffix.length).toBeLessThan(2_000);

    const tight = buildCompletionPrompt(
      input({ before: 'b'.repeat(9_000), after: 'a'.repeat(9_000) }),
      { ...budgets, totalChars: 2_000 },
    );
    expect(size(tight)).toBeLessThanOrEqual(2_000);
    expect(tight.suffix).toBe('');
    expect(tight.prefix.length).toBeGreaterThan(0);
  });

  it('keeps other files inside their budgets, most recent first', () => {
    const b = buildCompletionPrompt(
      input({
        neighbors: [
          { path: 'one.ts', text: '1'.repeat(4_000) },
          { path: 'two.ts', text: '2'.repeat(4_000) },
          { path: 'three.ts', text: '3'.repeat(4_000) },
        ],
      }),
    );
    const system = b.request.system ?? '';
    expect(system).toContain('--- one.ts');
    expect(system).toContain('--- two.ts');
    expect(system).not.toContain('--- three.ts');
    expect(system.match(/1/g)?.length).toBeLessThanOrEqual(DEFAULT_BUDGETS.neighborFileChars);
    expect(size(b)).toBeLessThanOrEqual(DEFAULT_BUDGETS.totalChars);
  });

  it('sends a placeholder prompt at the start of an empty file', () => {
    const b = buildCompletionPrompt(input({ before: '', after: '' }));
    expect(b.request.prompt).toBe('\n');
    expect(b.request.suffix).toBeUndefined();
    expect(parseAiRequest(b.request).ok).toBe(true);
  });
});
