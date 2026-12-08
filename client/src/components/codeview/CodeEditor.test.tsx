import { fireEvent, render, screen } from '@testing-library/react';
import { highlighter } from '@git-diff-view/react';
import { MAPPED_LANGUAGES } from '@shared/codeLanguage';
import { CodeEditor, HIGHLIGHT_MAX_CHARS, highlightForEditor } from './CodeEditor';

describe('highlightForEditor', () => {
  it('has a grammar for every language the shared path map can name', () => {
    const engine = highlighter.getHighlighterEngine();
    expect(MAPPED_LANGUAGES.filter((l) => !engine.registered(l))).toEqual([]);
  });

  it('colors code in a known language', () => {
    const tokens = highlightForEditor('def run():\n    return 1\n', 'python');
    expect(tokens.find((t) => t.text === 'def')?.classes).toContain('hljs-keyword');
    expect(tokens.map((t) => t.text).join('')).toBe('def run():\n    return 1\n');
  });

  it('leaves plain text, unknown languages and very large files uncolored', () => {
    expect(highlightForEditor('const a = 1', 'plaintext')).toEqual([
      { text: 'const a = 1', classes: [] },
    ]);
    expect(highlightForEditor('const a = 1', 'no-such-language')).toEqual([
      { text: 'const a = 1', classes: [] },
    ]);
    const big = 'const a = 1;\n'.repeat(Math.ceil(HIGHLIGHT_MAX_CHARS / 13) + 1);
    expect(highlightForEditor(big, 'typescript')).toEqual([{ text: big, classes: [] }]);
  });
});

describe('CodeEditor', () => {
  it('edits through the textarea and keeps the colored copy scrolled with it', () => {
    const onChange = vi.fn();
    const onKeyDown = vi.fn();
    render(
      <CodeEditor
        ariaLabel="Edit a.ts"
        language="typescript"
        value={'let a = 1;\n'}
        onChange={onChange}
        onKeyDown={onKeyDown}
      />,
    );
    const box = screen.getByLabelText('Edit a.ts') as HTMLTextAreaElement;
    expect(box.value).toBe('let a = 1;\n');
    fireEvent.change(box, { target: { value: 'let b = 2;\n' } });
    expect(onChange).toHaveBeenCalledWith('let b = 2;\n');
    fireEvent.keyDown(box, { key: 's', metaKey: true });
    expect(onKeyDown).toHaveBeenCalled();

    const pre = screen.getByTestId('code-editor-highlight');
    expect(pre.querySelector('.hljs-keyword')?.textContent).toBe('let');
    box.scrollTop = 120;
    box.scrollLeft = 40;
    fireEvent.scroll(box);
    expect(pre.scrollTop).toBe(120);
    expect(pre.scrollLeft).toBe(40);
  });
});
