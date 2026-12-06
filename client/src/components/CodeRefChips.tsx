import { Fragment } from 'react';
import { FileCode } from 'lucide-react';
import { splitCodeRefs } from '../utils/codeRefs';

/**
 * Plain message text with inline-code file references (`src/view.ts:120-164`)
 * shown as compact chips. The chip carries `data-file-path` and
 * `data-file-line`, so in the Code mode panel a click opens that file at that
 * line in the editor (the hosted chat column); elsewhere it is just a label.
 */
export function CodeRefText({ text }: { text: string }) {
  const segments = splitCodeRefs(text);
  return (
    <>
      {segments.map((s, i) => {
        if (s.kind === 'text') return <Fragment key={i}>{s.text}</Fragment>;
        const name = s.ref.path.slice(s.ref.path.lastIndexOf('/') + 1) || s.ref.path;
        const label = `${name}${s.location.slice(s.ref.path.length)}`;
        return (
          <span
            key={i}
            data-testid="code-ref-chip"
            data-file-path={s.ref.path}
            data-file-line={s.ref.line ? String(s.ref.line) : undefined}
            title={s.location}
            className="mx-0.5 inline-flex max-w-full items-center gap-1 rounded-md bg-gray-700/60 px-1.5 py-px align-baseline font-mono text-[0.85em] text-gray-100"
          >
            <FileCode size={12} className="shrink-0" aria-hidden />
            <span className="truncate">{label}</span>
          </span>
        );
      })}
    </>
  );
}
