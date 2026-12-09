import { workbenchOverlay } from './codeview/workbenchOverlay';
import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { Bot, Braces, FileCode, ScrollText, TextSelect } from 'lucide-react';
import { isImeComposing } from '../utils/keyboard';
import { locateChatMarkdownCode } from '../utils/hubChatMarkdown';
import {
  addComposerMention,
  findMentionQuery,
  insertMentionText,
  reconcileComposerMentions,
  type ComposerMention,
} from '@shared/utils/hubChatRefs';
import {
  codeRefDisplay,
  codeRefFromItem,
  formatCodeRefToken,
  type ActiveEditorRef,
  type CodeModeRefSearchApi,
  type CodeRef,
  type CodeRefItem,
  type RefSearchResult,
} from '../utils/codeRefs';
import {
  filterRuleMentions,
  ruleMention,
  type RuleMentionOption,
} from '@shared/utils/ruleMentions';

const SEARCH_DEBOUNCE_MS = 120;

type MentionQuery = NonNullable<ReturnType<typeof findMentionQuery>>;

function queryKey(q: MentionQuery): string {
  return `${q.start}:${q.query}`;
}

export interface PickerAgent {
  id: string;
  name: string;
}

/** One row: an agent to address, the editor's current selection or file, a file, or a symbol. */
export type CodeRefOption =
  | { type: 'agent'; agent: PickerAgent }
  | { type: 'current'; which: 'selection' | 'file'; active: ActiveEditorRef }
  | { type: 'item'; item: CodeRefItem }
  | { type: 'rule'; rule: RuleMentionOption };

const SECTION_LABEL: Record<string, string> = {
  agent: 'Agents',
  current: 'Editor',
  file: 'Files',
  symbol: 'Symbols',
  rule: 'Rules',
};

function sectionOf(o: CodeRefOption): string {
  return o.type === 'item' ? o.item.kind : o.type;
}

/**
 * The rows for one query, in section order: agents (multi-agent sessions),
 * then the editor's current selection and file, then files, then symbols,
 * then rules to attach.
 */
export function buildCodeRefOptions(
  query: string,
  result: RefSearchResult | null,
  agents: PickerAgent[],
  rules: readonly RuleMentionOption[] = [],
): CodeRefOption[] {
  const q = query.toLowerCase();
  const out: CodeRefOption[] = agents
    .filter(
      (a, i, all) => a.name.toLowerCase().includes(q) && all.findIndex((b) => b.id === a.id) === i,
    )
    .map((agent) => ({ type: 'agent', agent }));
  const active = result?.active ?? null;
  const currentLabel = (which: 'selection' | 'file') =>
    which === 'selection' ? 'current selection' : 'current file';
  if (active) {
    const whiches: Array<'selection' | 'file'> = active.selection
      ? ['selection', 'file']
      : ['file'];
    for (const which of whiches) {
      if (
        !q ||
        currentLabel(which)
          .split(' ')
          .some((w) => w.startsWith(q))
      )
        out.push({ type: 'current', which, active });
    }
  }
  const items = result?.items ?? [];
  for (const kind of ['file', 'symbol'] as const) {
    for (const item of items) if (item.kind === kind) out.push({ type: 'item', item });
  }
  for (const rule of filterRuleMentions(rules, query)) out.push({ type: 'rule', rule });
  return out;
}

function dirOf(path: string): string {
  const at = path.lastIndexOf('/');
  return at > 0 ? path.slice(0, at) : '';
}

function optionKey(o: CodeRefOption): string {
  if (o.type === 'agent') return `agent:${o.agent.id}`;
  if (o.type === 'current') return `current:${o.which}`;
  if (o.type === 'rule') return `rule:${o.rule.name}`;
  const i = o.item;
  return `${i.kind}:${i.path}:${i.startLine ?? ''}:${i.name}`;
}

function OptionRow({ option }: { option: CodeRefOption }) {
  if (option.type === 'rule') {
    return (
      <>
        <ScrollText size={14} className="shrink-0 text-gray-400" aria-hidden />
        <span className="truncate font-medium">{option.rule.name}</span>
        {option.rule.description && (
          <span className="truncate text-xs text-gray-500">{option.rule.description}</span>
        )}
      </>
    );
  }
  if (option.type === 'agent') {
    return (
      <>
        <Bot size={14} className="shrink-0 text-gray-400" aria-hidden />
        <span className="truncate font-medium">{option.agent.name}</span>
      </>
    );
  }
  if (option.type === 'current') {
    const { active, which } = option;
    const range =
      which === 'selection' && active.selection
        ? `:${active.selection.startLine}-${active.selection.endLine}`
        : '';
    return (
      <>
        <TextSelect size={14} className="shrink-0 text-gray-400" aria-hidden />
        <span className="truncate font-medium">
          {which === 'selection' ? 'Current selection' : 'Current file'}
        </span>
        <span className="truncate text-xs text-gray-500">{`${active.path}${range}`}</span>
      </>
    );
  }
  const { item } = option;
  const Icon = item.kind === 'symbol' ? Braces : FileCode;
  const detail =
    item.kind === 'symbol'
      ? `${item.path}:${item.startLine}${item.container ? ` · ${item.container}` : ''}`
      : dirOf(item.path);
  return (
    <>
      <Icon size={14} className="shrink-0 text-gray-400" aria-hidden />
      <span className="truncate font-medium">{item.name}</span>
      {detail && <span className="truncate text-xs text-gray-500">{detail}</span>}
      {item.symbolKind && (
        <span className="ml-auto shrink-0 text-[10px] uppercase tracking-wide text-gray-500">
          {item.symbolKind}
        </span>
      )}
    </>
  );
}

export interface CodeRefPickerOptions {
  /** The editor search; null outside Code mode, which turns the picker off. */
  api: CodeModeRefSearchApi | null;
  value: string;
  /** Code reference tags in `value`, each tracked by its offset. */
  codeRefs: ComposerMention[];
  /** A pick reports the new text and the tags carried through it. */
  onChange: (value: string, codeRefs: ComposerMention[]) => void;
  textareaRef: { current: HTMLTextAreaElement | null };
  /** Agents `@` addresses in a multi-agent session; shown as their own section. */
  agents?: PickerAgent[];
  /** Rules `@` can attach; a pick is reported through `onMention`, not as a code tag. */
  rules?: readonly RuleMentionOption[];
  /**
   * A picked rule: the text went from `prevText` to `nextText` (already
   * reported through `onChange`) and `mention` should be tracked as a ref.
   */
  onMention?: (prevText: string, nextText: string, mention: ComposerMention, caret: number) => void;
  /** Tells the user why a pick did nothing (the editor lost its file, say). */
  notify?: (message: string) => void;
}

export interface CodeRefPicker {
  enabled: boolean;
  refresh: (text: string, caret: number | null) => void;
  /** True when the key belonged to the picker (the caller must stop). */
  handleKeyDown: (e: KeyboardEvent<HTMLTextAreaElement>) => boolean;
  close: () => void;
  open: boolean;
  popup: ReactNode;
}

/**
 * `@` in the Code mode panel composer: files and symbols from the open
 * worktree, searched by the editor, plus the editor's current selection and
 * file, plus the session's agents when `@` also addresses them. A picked
 * file or symbol becomes a tag that sends as its path and line range
 * (`encodeComposerCodeRefs`); a picked agent is inserted as `@Name` as before.
 */
export function useCodeRefPicker({
  api,
  value,
  codeRefs,
  onChange,
  textareaRef,
  agents = [],
  rules = [],
  onMention,
  notify,
}: CodeRefPickerOptions): CodeRefPicker {
  const [query, setQuery] = useState<MentionQuery | null>(null);
  const [results, setResults] = useState<{
    key: string;
    api: CodeModeRefSearchApi;
    result: RefSearchResult;
  } | null>(null);
  const [index, setIndex] = useState(0);
  const requestRef = useRef(0);
  const latest = useRef({ value, codeRefs, onChange, api, onMention });
  latest.current = { value, codeRefs, onChange, api, onMention };

  const refresh = (text: string, caret: number | null) => {
    if (!api) return;
    const found = caret == null ? null : findMentionQuery(text, caret, locateChatMarkdownCode);
    const next =
      found && found.trigger === '@' && !latest.current.codeRefs.some((m) => m.at === found.start)
        ? found
        : null;
    setQuery((cur) => (cur && next && queryKey(cur) === queryKey(next) ? cur : next));
  };

  const currentKey = query ? queryKey(query) : null;

  useEffect(() => {
    if (!api || !query) return;
    const key = queryKey(query);
    const id = ++requestRef.current;
    const timer = setTimeout(() => {
      api
        .searchRefs({ query: query.query, kind: 'all' })
        .then((res) => {
          if (requestRef.current !== id) return;
          // A superseded answer belongs to an older keystroke; the newer one is on its way.
          if ('reason' in res && res.reason === 'superseded') return;
          const result: RefSearchResult =
            'error' in res ? { items: [], active: null, symbols: false } : res;
          setResults({ key, api, result });
          setIndex(0);
        })
        .catch(() => {
          if (requestRef.current === id) {
            setResults({ key, api, result: { items: [], active: null, symbols: false } });
          }
        });
    }, SEARCH_DEBOUNCE_MS);
    return () => {
      clearTimeout(timer);
      requestRef.current += 1;
    };
    // `currentKey` identifies `query`; the object itself is replaced on every match.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentKey, api]);

  const close = () => {
    requestRef.current += 1;
    setQuery(null);
    setResults(null);
  };

  const fresh =
    results && results.api === api && results.key === currentKey ? results.result : null;
  // Agents need no search, so they show while the editor answers.
  const options = query ? buildCodeRefOptions(query.query, fresh, agents, rules) : [];

  /**
   * Replace the live `@query` with `display`, as a tracked tag when `token` is
   * given: a code tag, or with `asMention` a ref reported through `onMention`.
   */
  const insert = (forKey: string, display: string, token: string | null, asMention = false) => {
    const el = textareaRef.current;
    const { value: text, codeRefs: tracked, onChange: change, onMention: mention } = latest.current;
    if (!el) return;
    const caret = el.selectionStart ?? text.length;
    const live = findMentionQuery(text, caret, locateChatMarkdownCode);
    if (!live || queryKey(live) !== forKey) {
      refresh(text, caret);
      return;
    }
    const next = insertMentionText(text, live.start, caret, display);
    const carried = reconcileComposerMentions(text, next.text, tracked, next.caret);
    change(
      next.text,
      token && !asMention
        ? addComposerMention(carried, { display, token, at: live.start })
        : carried,
    );
    if (token && asMention)
      mention?.(text, next.text, { display, token, at: live.start }, next.caret);
    close();
    requestAnimationFrame(() => {
      el.focus();
      el.setSelectionRange(next.caret, next.caret);
    });
  };

  const insertRef = (forKey: string, ref: CodeRef) =>
    insert(forKey, codeRefDisplay(ref), formatCodeRefToken(ref));

  const pick = (option: CodeRefOption) => {
    if (!currentKey) return;
    const forKey = currentKey;
    if (option.type === 'agent') {
      insert(forKey, `@${option.agent.name}`, null);
      return;
    }
    if (option.type === 'rule') {
      const picked = ruleMention(option.rule.name);
      if (picked) insert(forKey, picked.display, picked.token, true);
      return;
    }
    if (option.type === 'item') {
      insertRef(forKey, codeRefFromItem(option.item));
      return;
    }
    // The editor may have moved on since the list was built: read it again now.
    const which = option.which;
    void api
      ?.activeEditorRef()
      .then((res) => {
        if (latest.current.api !== api) return;
        const active = 'error' in res ? null : res.active;
        if (!active || (which === 'selection' && !active.selection)) {
          notify?.(
            which === 'selection'
              ? 'Nothing is selected in the editor.'
              : 'No worktree file is open in the editor.',
          );
          close();
          return;
        }
        const sel = which === 'selection' ? active.selection : null;
        insertRef(
          forKey,
          sel
            ? { path: active.path, startLine: sel.startLine, endLine: sel.endLine }
            : { path: active.path },
        );
      })
      .catch(() => {
        if (latest.current.api === api) close();
      });
  };

  const open = !!api && options.length > 0;
  const pending = !!api && !!query && !fresh;

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>): boolean => {
    if (!api || isImeComposing(e)) return false;
    if (open) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        const step = e.key === 'ArrowDown' ? 1 : -1;
        setIndex((i) => (i + step + options.length) % options.length);
        return true;
      }
      if ((e.key === 'Enter' && !e.shiftKey) || e.key === 'Tab') {
        e.preventDefault();
        pick(options[index] ?? options[0]);
        return true;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        close();
        return true;
      }
    }
    // Results still on their way: Enter must not send the half-typed `@que`.
    if (pending && ((e.key === 'Enter' && !e.shiftKey) || e.key === 'Tab')) {
      e.preventDefault();
      return true;
    }
    return false;
  };

  let lastSection = '';
  const popup = open ? (
    <ul
      {...workbenchOverlay}
      role="listbox"
      aria-label="File and symbol references"
      data-testid="code-ref-popup"
      className="absolute bottom-full left-0 z-20 mb-1 max-h-72 w-full min-w-[16rem] overflow-y-auto rounded-lg border border-gray-700 bg-gray-900 py-1 shadow-xl"
    >
      {options.map((o, i) => {
        const section = sectionOf(o);
        const header = section !== lastSection ? SECTION_LABEL[section] : null;
        lastSection = section;
        return [
          header ? (
            <li
              key={`h:${section}`}
              role="presentation"
              className="px-3 pb-0.5 pt-1.5 text-[10px] uppercase tracking-wide text-gray-500"
            >
              {header}
            </li>
          ) : null,
          <li
            key={optionKey(o)}
            role="option"
            aria-selected={i === index}
            data-option={optionKey(o)}
            onMouseDown={(e) => {
              e.preventDefault();
              pick(o);
            }}
            onMouseEnter={() => setIndex(i)}
            className={`flex cursor-pointer items-center gap-2 px-3 py-1.5 text-sm ${
              i === index ? 'bg-blue-600/30 text-white' : 'text-gray-200'
            }`}
          >
            <OptionRow option={o} />
          </li>,
        ];
      })}
    </ul>
  ) : null;

  return { enabled: !!api, refresh, handleKeyDown, close, open, popup };
}
