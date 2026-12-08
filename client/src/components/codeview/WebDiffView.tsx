import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { DiffView, DiffModeEnum } from '@git-diff-view/react';
import '@git-diff-view/react/styles/diff-view.css';
import {
  ChevronDown,
  ChevronRight,
  Columns2,
  File,
  Folder,
  GitBranch,
  Pencil,
  RefreshCw,
  Rows3,
  Save,
  X,
} from 'lucide-react';
import { getApiBase, getAuthHeaders } from '../../utils/connection';
import { gatewayProjectHeaders } from '../../utils/gatewayProject';
import { ChangesTree, CommitsList, CHANGES_POLL_MS } from './ChangesTree';
import {
  changeCounts,
  changesBaseLabel,
  selectionKey,
  type ChangeSelection,
  type ChangesSummary,
} from './changesTreeModel';
import { useSessionChanges } from './useSessionChanges';
import { CodeEditor } from './CodeEditor';
import { languageForPath } from '@shared/codeLanguage';
import { scopedHighlightJsCss } from '@shared/syntaxHighlight';
import { clearDraft, openFileFor, readDraft, setOpenFile, writeDraft } from './webCodeDrafts';
import {
  canEdit,
  diffPathFor,
  diffRenderFor,
  diffStamp,
  editorText,
  failureMessage,
  filePathFor,
  folderPathFor,
  restoreLineEndings,
  saveOutcome,
  type DiffRender,
  type FileDiffBody,
  type FileReadBody,
} from './webDiffModel';

async function requestJson(
  path: string,
  init: RequestInit = {},
): Promise<{ status: number; body: unknown }> {
  const url = `${getApiBase()}${path}`;
  const res = await fetch(url, {
    ...init,
    headers: {
      ...getAuthHeaders(),
      ...gatewayProjectHeaders(url),
      ...(init.body ? { 'Content-Type': 'application/json' } : {}),
    },
  });
  let body: unknown = null;
  try {
    body = await res.json();
  } catch {
    /* not JSON */
  }
  return { status: res.status, body };
}

/**
 * The diff viewer brings its own GitHub-dark highlight.js theme; this puts the
 * app's syntax colors over it so a diff colors code the way chat and the
 * editor do. One class more specific than the library's rules.
 */
const DIFF_SYNTAX_CSS = scopedHighlightJsCss(
  '.web-diff-syntax .diff-tailwindcss-wrapper[data-theme="dark"] .diff-line-syntax-raw',
);

const MODE_KEY = 'changesPaneMode';
const SECTIONS_KEY = 'code-view:web-sections';
type SectionId = 'changes' | 'commits' | 'files';

function readMode(): DiffModeEnum {
  try {
    return localStorage.getItem(MODE_KEY) === 'unified' ? DiffModeEnum.Unified : DiffModeEnum.Split;
  } catch {
    return DiffModeEnum.Split;
  }
}

function readSections(): Record<SectionId, boolean> {
  const fallback = { changes: true, commits: true, files: false };
  try {
    const raw = JSON.parse(localStorage.getItem(SECTIONS_KEY) ?? 'null') as Record<
      string,
      unknown
    > | null;
    if (!raw) return fallback;
    const pick = (id: SectionId) =>
      typeof raw[id] === 'boolean' ? (raw[id] as boolean) : fallback[id];
    return { changes: pick('changes'), commits: pick('commits'), files: pick('files') };
  } catch {
    return fallback;
  }
}

function RailSection({
  title,
  open,
  onToggle,
  badge,
  children,
}: {
  title: string;
  open: boolean;
  onToggle(): void;
  badge?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div
      className={`flex min-h-0 flex-col border-t border-gh-borderMuted ${open ? 'flex-1' : 'shrink-0'}`}
    >
      <button
        type="button"
        aria-expanded={open}
        className="flex h-7 shrink-0 items-center gap-1 px-2 text-left text-[11px] font-semibold uppercase text-gh-muted hover:bg-gh-overlay/50"
        onClick={onToggle}
      >
        {open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
        <span className="flex-1">{title}</span>
        {badge}
      </button>
      {open && <div className="min-h-0 flex-1 overflow-auto text-xs">{children}</div>}
    </div>
  );
}

interface Entry {
  name: string;
  path: string;
  directory: boolean;
}

/** All files of the session folder, one folder read at a time. */
function WebFilesTree({
  sessionId,
  revision,
  selected,
  onOpen,
}: {
  sessionId: string;
  /** Bumped on every change-list reload; open folders are read again. */
  revision: number;
  selected: string | null;
  onOpen(path: string): void;
}) {
  const [listings, setListings] = useState(() => new Map<string, Entry[] | { error: string }>());
  const [expanded, setExpanded] = useState(() => new Set<string>(['']));
  const expandedRef = useRef(expanded);
  expandedRef.current = expanded;
  // Per folder, only the newest read may land.
  const tickets = useRef(new Map<string, number>());
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const load = useCallback(
    (folder: string) => {
      const ticket = (tickets.current.get(folder) ?? 0) + 1;
      tickets.current.set(folder, ticket);
      const current = () => alive.current && tickets.current.get(folder) === ticket;
      void requestJson(folderPathFor(sessionId, folder)).then(
        ({ status, body }) => {
          if (!current()) return;
          const entries = (body as { entries?: Entry[] } | null)?.entries;
          setListings((old) =>
            new Map(old).set(
              folder,
              status === 200 && entries ? entries : { error: failureMessage(status, body) },
            ),
          );
        },
        (err: unknown) => {
          if (current()) setListings((old) => new Map(old).set(folder, { error: String(err) }));
        },
      );
    },
    [sessionId],
  );
  // Each reload reads every open folder again (errors included) and forgets
  // closed ones, so reopening a folder never shows an old listing.
  useEffect(() => {
    const open = expandedRef.current;
    setListings((old) => new Map([...old].filter(([folder]) => open.has(folder))));
    for (const folder of open) load(folder);
  }, [load, revision]);
  const toggle = (folder: string) => {
    const open = expanded.has(folder);
    setExpanded((old) => {
      const next = new Set(old);
      if (open) next.delete(folder);
      else next.add(folder);
      return next;
    });
    if (!open) load(folder);
  };
  const rows: ReactNode[] = [];
  const walk = (folder: string, depth: number) => {
    const listing = listings.get(folder);
    if (!listing) {
      rows.push(
        <p
          key={`${folder}:loading`}
          className="py-0.5 text-gh-muted"
          style={{ paddingLeft: 8 + depth * 14 }}
        >
          Loading…
        </p>,
      );
      return;
    }
    if (!Array.isArray(listing)) {
      rows.push(
        <p
          key={`${folder}:error`}
          role="alert"
          className="py-0.5 text-gh-danger"
          style={{ paddingLeft: 8 + depth * 14 }}
        >
          {listing.error}
        </p>,
      );
      return;
    }
    for (const entry of listing) {
      const open = entry.directory && expanded.has(entry.path);
      rows.push(
        <button
          key={entry.path}
          type="button"
          data-file-path={entry.path}
          aria-expanded={entry.directory ? open : undefined}
          aria-current={selected === entry.path || undefined}
          title={entry.path}
          className={`flex h-6 w-full items-center gap-1 pr-2 text-left ${selected === entry.path ? 'bg-gh-overlay' : 'hover:bg-gh-overlay/50'}`}
          style={{ paddingLeft: 8 + depth * 14 }}
          onClick={() => (entry.directory ? toggle(entry.path) : onOpen(entry.path))}
        >
          {entry.directory ? (
            <>
              {open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
              <Folder size={12} className="shrink-0 text-gh-muted" />
            </>
          ) : (
            <File size={12} className="ml-3 shrink-0 text-gh-muted" />
          )}
          <span className="min-w-0 flex-1 truncate">{entry.name}</span>
        </button>,
      );
      if (open) walk(entry.path, depth + 1);
    }
  };
  walk('', 0);
  return (
    <div role="tree" aria-label="All files">
      {rows}
    </div>
  );
}

function Placeholder({
  children,
  tone = 'muted',
}: {
  children: ReactNode;
  tone?: 'muted' | 'danger';
}) {
  return (
    <div
      className={`flex flex-1 items-center justify-center p-6 text-center text-xs ${tone === 'danger' ? 'text-gh-danger' : 'text-gh-muted'}`}
      role={tone === 'danger' ? 'alert' : undefined}
    >
      {children}
    </div>
  );
}

function DiffPane({
  sessionId,
  selection,
  summary,
  revision,
  mode,
}: {
  sessionId: string;
  selection: ChangeSelection;
  summary: ChangesSummary | null;
  /** Bumped on every change-list reload. */
  revision: number;
  mode: DiffModeEnum;
}) {
  const stamp = diffStamp(selection, summary, revision);
  const key = selectionKey(selection);
  const [answer, setAnswer] = useState<{
    stamp: string;
    key: string;
    render?: DiffRender;
    error?: string;
  } | null>(null);
  const latest = useRef({ stamp, selection });
  latest.current = { stamp, selection };
  useEffect(() => {
    let live = true;
    const asked = latest.current.selection;
    const askedKey = selectionKey(asked);
    const isCurrent = () => live && latest.current.stamp === stamp;
    void requestJson(diffPathFor(sessionId, asked)).then(
      ({ status, body }) => {
        if (!isCurrent()) return;
        setAnswer(
          status === 200
            ? { stamp, key: askedKey, render: diffRenderFor(asked, body as FileDiffBody) }
            : { stamp, key: askedKey, error: failureMessage(status, body) },
        );
      },
      (err: unknown) => {
        if (isCurrent()) setAnswer({ stamp, key: askedKey, error: String(err) });
      },
    );
    return () => {
      live = false;
    };
  }, [sessionId, stamp]);
  // A reload keeps the same file's previous diff on screen until the new one lands.
  const shown =
    answer && (answer.stamp === stamp || (answer.key === key && answer.render)) ? answer : null;
  if (!shown) return <Placeholder>Loading diff…</Placeholder>;
  if (shown.error)
    return <Placeholder tone="danger">Could not load the diff: {shown.error}</Placeholder>;
  const render = shown.render!;
  if (render.kind === 'binary') {
    return <Placeholder>Binary file. There is no text diff to show.</Placeholder>;
  }
  if (render.kind === 'tooLarge') {
    return <Placeholder>This diff is too large to show here.</Placeholder>;
  }
  if (render.kind === 'empty') return <Placeholder>No text changes in this file.</Placeholder>;
  return (
    <div className="web-diff-syntax min-h-0 flex-1 overflow-auto" data-testid="web-diff-body">
      <style>{DIFF_SYNTAX_CSS}</style>
      <DiffView
        data={render.data}
        diffViewMode={mode}
        diffViewTheme="dark"
        diffViewHighlight
        diffViewWrap={false}
        diffViewFontSize={12}
      />
    </div>
  );
}

type EditorState =
  | { phase: 'loading' }
  | { phase: 'error'; message: string }
  | { phase: 'binary' }
  | { phase: 'encoding' }
  | { phase: 'tooLarge'; size: number }
  | {
      phase: 'ready';
      /** The file as read, line endings and all. */
      original: string;
      version: string;
      text: string;
      saving: boolean;
      conflict: string | null;
      error: string | null;
      /** The file on disk moved while there were unsaved edits. */
      diskChanged: boolean;
      saved: boolean;
    };

/**
 * One file in a text editor. Saves send the version that was read, so a file
 * the agent wrote meanwhile is refused instead of overwritten, and the edits
 * stay in the editor until the person reloads.
 */
export function FileEditor({
  sessionId,
  path,
  reloadToken,
  onSaved,
  onDirtyChange,
  onClose,
}: {
  sessionId: string;
  path: string;
  reloadToken: number;
  onSaved(): void;
  onDirtyChange?(dirty: boolean): void;
  onClose(): void;
}) {
  const [state, setState] = useState<EditorState>({ phase: 'loading' });
  const language = languageForPath(path);
  const stateRef = useRef(state);
  stateRef.current = state;
  // Reads supersede reads. Only a foreground load (which resets the editor)
  // supersedes a save in flight, and a background read is dropped when a save
  // started after it, so neither the save's own `code_changed` nor an old
  // read answer can strand or undo a save.
  const readGeneration = useRef(0);
  const loadGeneration = useRef(0);
  const saveGeneration = useRef(0);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const dirty = state.phase === 'ready' && state.text !== editorText(state.original);
  useEffect(() => onDirtyChange?.(dirty), [dirty, onDirtyChange]);
  useEffect(() => {
    if (state.phase !== 'ready') return;
    if (dirty) {
      writeDraft(sessionId, {
        path,
        original: state.original,
        version: state.version,
        text: state.text,
      });
    } else {
      clearDraft(sessionId, path);
    }
  }, [state, dirty, sessionId, path]);

  /** Read the file. `background` only takes the disk version when nothing is unsaved. */
  const read = useCallback(
    async (background: boolean, discardDraft = false) => {
      if (discardDraft) clearDraft(sessionId, path);
      const ticket = ++readGeneration.current;
      if (!background) loadGeneration.current++;
      const savesAtStart = saveGeneration.current;
      const current = () =>
        alive.current &&
        ticket === readGeneration.current &&
        (!background || savesAtStart === saveGeneration.current);
      if (!background) setState({ phase: 'loading' });
      let answer: { status: number; body: unknown };
      try {
        answer = await requestJson(filePathFor(sessionId, path));
      } catch (err) {
        if (current() && !background) setState({ phase: 'error', message: String(err) });
        return;
      }
      if (!current()) return;
      const { status, body } = answer;
      const file = body as FileReadBody | null;
      if (status !== 200 || !file) {
        if (!background) setState({ phase: 'error', message: failureMessage(status, body) });
        return;
      }
      if (background) {
        setState((prev) => {
          if (prev.phase !== 'ready' || prev.saving || file.version === prev.version) return prev;
          const unsaved = prev.text !== editorText(prev.original);
          if (unsaved || typeof file.content !== 'string' || !file.version) {
            return { ...prev, diskChanged: true };
          }
          return {
            ...prev,
            original: file.content,
            version: file.version,
            text: editorText(file.content),
            conflict: null,
            diskChanged: false,
          };
        });
        return;
      }
      if (file.tooLarge) setState({ phase: 'tooLarge', size: file.size });
      else if (file.unsupportedEncoding) setState({ phase: 'encoding' });
      else if (file.binary || typeof file.content !== 'string' || !file.version) {
        setState({ phase: 'binary' });
      } else {
        // Unsaved text from an earlier visit comes back with the version it
        // was based on, so a file that moved since is flagged, not overwritten.
        const draft = readDraft(sessionId, path);
        const moved = !!draft && draft.version !== file.version;
        setState({
          phase: 'ready',
          original: draft && moved ? draft.original : file.content,
          version: draft && moved ? draft.version : file.version,
          text: draft ? draft.text : editorText(file.content),
          saving: false,
          conflict: null,
          error: null,
          diskChanged: moved,
          saved: false,
        });
      }
    },
    [sessionId, path],
  );

  useEffect(() => {
    void read(false);
  }, [read]);
  const firstToken = useRef(reloadToken);
  useEffect(() => {
    if (reloadToken === firstToken.current) return;
    if (stateRef.current.phase === 'ready') void read(true);
  }, [reloadToken, read]);

  const save = async () => {
    const s = stateRef.current;
    if (s.phase !== 'ready' || s.saving) return;
    const content = restoreLineEndings(s.text, s.original);
    saveGeneration.current++;
    const load = loadGeneration.current;
    const current = () => alive.current && load === loadGeneration.current;
    setState({ ...s, saving: true, error: null, saved: false });
    let answer: { status: number; body: unknown };
    try {
      answer = await requestJson(`/sessions/${encodeURIComponent(sessionId)}/file`, {
        method: 'PUT',
        body: JSON.stringify({ path, content, version: s.version }),
      });
    } catch (err) {
      if (current()) {
        setState((prev) =>
          prev.phase === 'ready' ? { ...prev, saving: false, error: String(err) } : prev,
        );
      }
      return;
    }
    const outcome = saveOutcome(answer.status, answer.body);
    // The kept draft outlives this editor: bring it up to the saved version
    // even when the editor closed while the save was in flight, keeping any
    // text typed after the save was sent.
    if (outcome.kind === 'saved') {
      const draft = readDraft(sessionId, path);
      if (draft && draft.version === s.version) {
        if (draft.text === editorText(content)) clearDraft(sessionId, path);
        else writeDraft(sessionId, { ...draft, original: content, version: outcome.version });
      }
    }
    if (!current()) return;
    setState((prev) => {
      if (prev.phase !== 'ready') return prev;
      if (outcome.kind === 'saved') {
        return {
          ...prev,
          saving: false,
          original: content,
          version: outcome.version,
          conflict: null,
          diskChanged: false,
          saved: true,
        };
      }
      if (outcome.kind === 'stale') return { ...prev, saving: false, conflict: outcome.message };
      return { ...prev, saving: false, error: outcome.message };
    });
    if (outcome.kind === 'saved') onSaved();
  };

  const reload = () => {
    if (dirty && !window.confirm('Discard your edits and load the file as it is on disk?')) return;
    void read(false, true);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's') {
      event.preventDefault();
      void save();
    }
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="web-file-editor">
      <div className="flex h-8 shrink-0 items-center gap-2 border-b border-gh-borderMuted px-2 text-xs">
        <span className="min-w-0 flex-1 truncate font-mono" title={path}>
          {path}
          {dirty && (
            <span className="ml-1 text-gh-attention" aria-label="Unsaved changes">
              ●
            </span>
          )}
        </span>
        {state.phase === 'ready' && state.saved && !dirty && (
          <span className="text-gh-success" role="status">
            Saved
          </span>
        )}
        <button
          type="button"
          onClick={reload}
          className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-gh-muted hover:bg-gh-overlay hover:text-gh-fg"
          title="Load the file from disk"
        >
          <RefreshCw size={12} aria-hidden />
          Reload
        </button>
        <button
          type="button"
          onClick={() => void save()}
          disabled={state.phase !== 'ready' || state.saving || !dirty}
          className="inline-flex items-center gap-1 rounded border border-gh-border px-1.5 py-0.5 text-gh-fg hover:bg-gh-overlay disabled:opacity-50"
          title="Save (Mod+S)"
          data-testid="web-file-save"
        >
          <Save size={12} aria-hidden />
          {state.phase === 'ready' && state.saving ? 'Saving…' : 'Save'}
        </button>
        <button
          type="button"
          onClick={() => {
            if (dirty && !window.confirm('Close the file and discard your edits?')) return;
            clearDraft(sessionId, path);
            onClose();
          }}
          className="rounded p-1 text-gh-muted hover:bg-gh-overlay hover:text-gh-fg"
          aria-label="Close the editor"
          title="Close the editor"
        >
          <X size={12} aria-hidden />
        </button>
      </div>
      {state.phase === 'ready' && state.conflict && (
        <div
          role="alert"
          data-testid="web-file-conflict"
          className="flex shrink-0 items-center gap-2 border-b border-gh-borderMuted bg-gh-attention/10 px-2 py-1.5 text-xs text-gh-fg"
        >
          <span className="flex-1">
            Not saved: {state.conflict} Your edits are still here. Reload to get the version on disk
            (your edits are discarded), or copy them first.
          </span>
          <button
            type="button"
            onClick={reload}
            className="rounded border border-gh-border px-1.5 py-0.5 hover:bg-gh-overlay"
            data-testid="web-file-reload"
          >
            Reload
          </button>
        </div>
      )}
      {state.phase === 'ready' && state.diskChanged && !state.conflict && (
        <div
          role="status"
          className="shrink-0 border-b border-gh-borderMuted px-2 py-1.5 text-xs text-gh-attention"
        >
          The file changed on disk. Your edits are kept, and saving them will be refused until you
          reload.
        </div>
      )}
      {state.phase === 'ready' && state.error && (
        <div
          role="alert"
          className="shrink-0 border-b border-gh-borderMuted px-2 py-1.5 text-xs text-gh-danger"
        >
          Not saved: {state.error}
        </div>
      )}
      {state.phase === 'loading' && <Placeholder>Loading file…</Placeholder>}
      {state.phase === 'error' && (
        <Placeholder tone="danger">Could not open the file: {state.message}</Placeholder>
      )}
      {state.phase === 'binary' && (
        <Placeholder>Binary file. It cannot be edited here.</Placeholder>
      )}
      {state.phase === 'encoding' && (
        <Placeholder>This file is not UTF-8 text, so it cannot be edited here.</Placeholder>
      )}
      {state.phase === 'tooLarge' && (
        <Placeholder>
          This file is too large to edit here ({Math.round(state.size / 1024)} KB).
        </Placeholder>
      )}
      {state.phase === 'ready' && (
        <CodeEditor
          ariaLabel={`Edit ${path}`}
          language={language}
          value={state.text}
          onChange={(text) =>
            setState((prev) => (prev.phase === 'ready' ? { ...prev, text, saved: false } : prev))
          }
          onKeyDown={onKeyDown}
        />
      )}
    </div>
  );
}

type Opened = { kind: 'diff' } | { kind: 'edit'; path: string };

interface Props {
  sessionId: string;
  /** Bumped by the page on `code_changed` and at turn end. */
  reloadToken?: number;
  /** The session's target branch; a change reloads against the new base. */
  baseHint?: string | null;
  onClose(): void;
  onSummary?(summary: ChangesSummary): void;
  pollMs?: number;
  /**
   * The app's left sidebar slot. When set, Changes, Commits and All files
   * render there instead of in a rail of their own, so the page has one.
   */
  railTarget?: HTMLElement | null;
  /** A file was picked in the rail; the app closes its sidebar drawer on phones. */
  onRailPick?(): void;
}

/**
 * The Code view in the browser: the session's Changes, Commits and All files,
 * a split or unified diff of the selected file, and a single-file editor. It
 * reads through the session file API, which answers from the Hub's worktree
 * or from the machine a desktop-run session runs on.
 */
export default function WebDiffView(props: Props) {
  return <SessionWebDiffView key={props.sessionId} {...props} />;
}

function SessionWebDiffView({
  sessionId,
  reloadToken = 0,
  baseHint = null,
  onClose,
  onSummary,
  pollMs = CHANGES_POLL_MS,
  railTarget = null,
  onRailPick,
}: Props) {
  const changes = useSessionChanges({ sessionId, reloadToken, baseHint });
  const { refresh, summary, selection, select } = changes;
  // Each load answers with a new summary object; count them so the open diff re-reads too.
  const loads = useRef<{ summary: ChangesSummary | null; revision: number }>({
    summary: null,
    revision: 0,
  });
  if (loads.current.summary !== summary) {
    loads.current = { summary, revision: loads.current.revision + 1 };
  }
  const revision = loads.current.revision;
  const [mode, setMode] = useState(readMode);
  const [sections, setSections] = useState(readSections);
  const [opened, setOpenedState] = useState<Opened>(() => {
    const path = openFileFor(sessionId);
    return path ? { kind: 'edit', path } : { kind: 'diff' };
  });
  const setOpened = useCallback(
    (next: Opened) => {
      setOpenFile(sessionId, next.kind === 'edit' ? next.path : null);
      setOpenedState(next);
    },
    [sessionId],
  );
  const dirtyRef = useRef(false);
  const onDirtyChange = useCallback((dirty: boolean) => {
    dirtyRef.current = dirty;
  }, []);

  const onSummaryRef = useRef(onSummary);
  onSummaryRef.current = onSummary;
  useEffect(() => {
    if (summary) onSummaryRef.current?.(summary);
  }, [summary]);

  const loading = useRef(changes.loading);
  loading.current = changes.loading;
  useEffect(() => {
    const timer = setInterval(() => {
      if (document.visibilityState !== 'hidden' && !loading.current) refresh();
    }, pollMs);
    return () => clearInterval(timer);
  }, [pollMs, refresh]);

  // Open the first change when nothing is selected, as a review starts at the top.
  const first = summary?.files[0];
  useEffect(() => {
    if (!selection && first && opened.kind === 'diff') {
      select({
        kind: 'change',
        path: first.path,
        ...(first.oldPath ? { oldPath: first.oldPath } : {}),
        status: first.status,
      });
    }
  }, [selection, first, opened.kind, select]);

  const leaveEditor = () => {
    if (opened.kind !== 'edit') return true;
    if (dirtyRef.current && !window.confirm('Discard your unsaved edits?')) return false;
    clearDraft(sessionId, opened.path);
    return true;
  };

  const pick = (next: ChangeSelection) => {
    if (opened.kind === 'edit' && !leaveEditor()) return;
    select(next);
    setOpened({ kind: 'diff' });
  };
  const openFile = (path: string) => {
    if (opened.kind === 'edit' && opened.path === path) return;
    if (opened.kind === 'edit' && !leaveEditor()) return;
    setOpened({ kind: 'edit', path });
  };

  const toggleSection = (id: SectionId) =>
    setSections((old) => {
      const next = { ...old, [id]: !old[id] };
      try {
        localStorage.setItem(SECTIONS_KEY, JSON.stringify(next));
      } catch {
        /* storage unavailable */
      }
      return next;
    });
  const toggleMode = () =>
    setMode((m) => {
      const next = m === DiffModeEnum.Split ? DiffModeEnum.Unified : DiffModeEnum.Split;
      try {
        localStorage.setItem(MODE_KEY, next === DiffModeEnum.Unified ? 'unified' : 'split');
      } catch {
        /* storage unavailable */
      }
      return next;
    });

  const pickFromRail = (next: ChangeSelection) => {
    pick(next);
    onRailPick?.();
  };
  const openFromRail = (path: string) => {
    openFile(path);
    onRailPick?.();
  };

  const files = summary?.files ?? [];
  const counts = changeCounts(files);
  const base = changesBaseLabel(summary);
  const selected = opened.kind === 'diff' ? selectionKey(selection) : '';

  const rail = (
    <div
      className={
        railTarget
          ? 'flex min-h-0 flex-1 flex-col bg-gh-subtle'
          : 'flex max-h-[45%] w-full shrink-0 flex-col border-b border-gh-borderMuted bg-gh-subtle sm:max-h-none sm:w-72 sm:border-b-0 sm:border-r'
      }
      data-testid="web-code-rail"
    >
      <div className="flex h-8 shrink-0 items-center gap-1 px-2 text-xs">
        <GitBranch size={12} className="shrink-0 text-gh-muted" />
        <span className="min-w-0 flex-1 truncate text-gh-muted" data-testid="changes-base">
          {base ? (
            <>
              vs <span className="font-mono text-gh-fg">{base}</span>
            </>
          ) : (
            'Base branch…'
          )}
        </span>
        {files.length > 0 && (
          <span className="shrink-0 text-[10px] tabular-nums">
            <span className="text-gh-success">+{counts.additions}</span>{' '}
            <span className="text-gh-danger">−{counts.deletions}</span>
          </span>
        )}
        <button
          type="button"
          title="Refresh changes"
          aria-label="Refresh changes"
          className="rounded p-1 hover:bg-gh-overlay"
          onClick={refresh}
        >
          <RefreshCw size={12} className={changes.loading ? 'animate-spin' : ''} />
        </button>
      </div>
      <RailSection
        title="Changes"
        open={sections.changes}
        onToggle={() => toggleSection('changes')}
        badge={files.length > 0 && <span className="text-[10px] tabular-nums">{files.length}</span>}
      >
        <ChangesTree
          summary={summary}
          loading={changes.loading}
          error={changes.error}
          selected={selected}
          onSelect={pickFromRail}
        />
      </RailSection>
      {summary?.diffBase !== 'working-tree' && (
        <RailSection
          title="Commits"
          open={sections.commits}
          onToggle={() => toggleSection('commits')}
          badge={
            changes.commits.length > 0 && (
              <span className="text-[10px] tabular-nums">{changes.commits.length}</span>
            )
          }
        >
          <CommitsList
            commits={changes.commits}
            error={changes.commitsError}
            truncated={changes.commitsTruncated}
            loadCommit={changes.loadCommit}
            selected={selected}
            onSelect={pickFromRail}
          />
        </RailSection>
      )}
      <RailSection title="All files" open={sections.files} onToggle={() => toggleSection('files')}>
        <WebFilesTree
          sessionId={sessionId}
          revision={revision}
          selected={opened.kind === 'edit' ? opened.path : null}
          onOpen={openFromRail}
        />
      </RailSection>
    </div>
  );

  return (
    <section
      className="flex min-h-0 min-w-0 flex-1 flex-col bg-gh-canvas text-gh-fg sm:flex-row"
      aria-label="Session code"
      data-testid="web-code-view"
    >
      {railTarget ? createPortal(rail, railTarget) : rail}
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        {opened.kind === 'edit' ? (
          <FileEditor
            key={opened.path}
            sessionId={sessionId}
            path={opened.path}
            reloadToken={revision}
            onSaved={refresh}
            onDirtyChange={onDirtyChange}
            onClose={() => {
              dirtyRef.current = false;
              setOpened({ kind: 'diff' });
            }}
          />
        ) : (
          <>
            <div className="flex h-8 shrink-0 items-center gap-2 border-b border-gh-borderMuted px-2 text-xs">
              <span className="min-w-0 flex-1 truncate font-mono" title={selection?.path}>
                {selection
                  ? selection.kind === 'commit'
                    ? `${selection.path} @ ${selection.sha.slice(0, 7)}`
                    : selection.path
                  : ''}
              </span>
              {canEdit(selection) && (
                <button
                  type="button"
                  onClick={() => openFile(selection!.path)}
                  className="inline-flex items-center gap-1 rounded border border-gh-border px-1.5 py-0.5 hover:bg-gh-overlay"
                  data-testid="web-diff-edit"
                >
                  <Pencil size={12} aria-hidden />
                  Edit
                </button>
              )}
              <button
                type="button"
                onClick={toggleMode}
                title={mode === DiffModeEnum.Split ? 'Inline diff' : 'Side-by-side diff'}
                aria-label={
                  mode === DiffModeEnum.Split
                    ? 'Show the diff inline'
                    : 'Show the diff side by side'
                }
                className="rounded p-1 text-gh-muted hover:bg-gh-overlay hover:text-gh-fg"
                data-testid="web-diff-mode"
              >
                {mode === DiffModeEnum.Split ? <Rows3 size={14} /> : <Columns2 size={14} />}
              </button>
              <button
                type="button"
                onClick={onClose}
                title="Back to chat"
                aria-label="Back to chat"
                className="rounded p-1 text-gh-muted hover:bg-gh-overlay hover:text-gh-fg"
              >
                <X size={14} />
              </button>
            </div>
            {selection ? (
              <DiffPane
                sessionId={sessionId}
                selection={selection}
                summary={summary}
                revision={revision}
                mode={mode}
              />
            ) : (
              <Placeholder>
                {changes.error
                  ? `Could not load changes: ${changes.error}`
                  : files.length === 0 && summary
                    ? 'No changes yet. Open a file from All files to edit it.'
                    : 'Select a file to see its diff.'}
              </Placeholder>
            )}
          </>
        )}
      </div>
    </section>
  );
}
