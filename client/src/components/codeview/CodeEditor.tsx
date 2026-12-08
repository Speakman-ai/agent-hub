import { useCallback, useMemo, useRef, type KeyboardEvent } from 'react';
import { highlighter } from '@git-diff-view/react';
import {
  PLAIN_LANGUAGE,
  tokensFromHast,
  type HastLike,
  type SyntaxToken,
} from '@shared/codeLanguage';

/**
 * Above this many characters the editor shows plain text: highlighting runs on
 * every keystroke, and a big file would make typing lag.
 */
export const HIGHLIGHT_MAX_CHARS = 150_000;

/**
 * Tokens for the editor, from the grammars the diff viewer already loads
 * (lowlight with every highlight.js language), so the editor adds none of its
 * own. A language the engine does not know reads as plain text.
 */
export function highlightForEditor(text: string, language: string): SyntaxToken[] {
  if (language === PLAIN_LANGUAGE || text.length > HIGHLIGHT_MAX_CHARS) {
    return [{ text, classes: [] }];
  }
  try {
    const engine = highlighter?.getHighlighterEngine?.();
    if (!engine || !engine.registered(language)) return [{ text, classes: [] }];
    return tokensFromHast(engine.highlight(language, text) as HastLike);
  } catch {
    return [{ text, classes: [] }];
  }
}

const TEXT_CLASSES = 'm-0 whitespace-pre p-3 font-mono text-[12px] leading-5 [tab-size:4]';

/**
 * A textarea drawn over a highlighted copy of its own text. The textarea keeps
 * every editing behavior the browser gives it (undo, selection, IME, the
 * caller's key handling); its text is transparent so the colored copy behind
 * it shows through, and the copy follows its scroll.
 */
export function CodeEditor({
  value,
  language,
  ariaLabel,
  onChange,
  onKeyDown,
}: {
  value: string;
  language: string;
  ariaLabel: string;
  onChange(text: string): void;
  onKeyDown?(e: KeyboardEvent<HTMLTextAreaElement>): void;
}) {
  const tokens = useMemo(() => highlightForEditor(value, language), [value, language]);
  const backdrop = useRef<HTMLPreElement>(null);
  const follow = useCallback((e: { currentTarget: HTMLTextAreaElement }) => {
    const pre = backdrop.current;
    if (!pre) return;
    pre.scrollTop = e.currentTarget.scrollTop;
    pre.scrollLeft = e.currentTarget.scrollLeft;
  }, []);
  return (
    <div className="relative min-h-0 flex-1 overflow-hidden bg-gh-canvas" data-language={language}>
      <pre
        ref={backdrop}
        aria-hidden
        data-testid="code-editor-highlight"
        className={`hljs pointer-events-none absolute inset-0 overflow-hidden text-gh-fg ${TEXT_CLASSES}`}
      >
        {tokens.map((t, i) =>
          t.classes.length ? (
            <span key={i} className={t.classes.join(' ')}>
              {t.text}
            </span>
          ) : (
            t.text
          ),
        )}
        {/* A trailing newline in a pre collapses; this keeps the last empty line as tall as the textarea's. */}
        {'\n'}
      </pre>
      <textarea
        aria-label={ariaLabel}
        value={value}
        spellCheck={false}
        autoCapitalize="off"
        autoCorrect="off"
        wrap="off"
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={onKeyDown}
        onScroll={follow}
        className={`absolute inset-0 h-full w-full resize-none overflow-auto bg-transparent text-transparent caret-gh-fg outline-none selection:bg-gh-accent/30 ${TEXT_CLASSES}`}
      />
    </div>
  );
}
