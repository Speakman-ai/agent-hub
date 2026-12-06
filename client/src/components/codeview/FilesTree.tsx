import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import {
  ChevronRight,
  ChevronDown,
  File,
  Folder,
  Search,
  GitBranch,
  Blocks,
  Plus,
} from 'lucide-react';
import type { CodeFileEntry, CodeFilesRequest, CodeEditorState } from '@shared/codeViewFiles';
import type { CodeViewApi, CodeViewSessionRef, CodeViewState } from './codeViewModel';
import { ancestorFolders, canRunFileAction, filesKey, visibleFiles } from './filesTreeModel';
import { workbenchOverlay } from './workbenchOverlay';

interface Props {
  api: CodeViewApi;
  session: CodeViewSessionRef;
}
/** A key boundary prevents any in-flight directory read from a previous session populating this tree. */
export default function FilesTree(props: Props) {
  return <SessionFiles key={filesKey(props.session)} {...props} />;
}
function SessionFiles({ api, session }: Props) {
  const key = filesKey(session);
  const [children, setChildren] = useState(() => new Map<string, CodeFileEntry[]>());
  const [expanded, setExpanded] = useState(new Set<string>());
  const [selected, setSelected] = useState('');
  const [editor, setEditor] = useState<CodeEditorState | null>(null);
  const [completedReveal, setCompletedReveal] = useState(0);
  const [changes, setChanges] = useState(0);
  const [actionError, setError] = useState('');
  const [readErrors, setReadErrors] = useState(() => new Map<string, string>());
  const error = actionError || readErrors.values().next().value;
  const [ready, setReady] = useState(false);
  const [view, setView] = useState<string | null>(null);
  const [menu, setMenu] = useState<{ x: number; y: number; entry: CodeFileEntry | null } | null>(
    null,
  );
  const [dialog, setDialog] = useState<{
    op: 'newFile' | 'newFolder' | 'rename' | 'trash';
    path: string;
    value: string;
  } | null>(null);
  const [busy, setBusy] = useState(false);
  const alive = useRef(true);
  const loaded = useRef(new Set<string>());
  const listings = useRef(new Map<string, CodeFileEntry[]>());
  const generations = useRef(new Map<string, number>());
  const nextGeneration = useRef(0);
  const revealGeneration = useRef(0);
  const tree = useRef<HTMLDivElement>(null);
  const menuRoot = useRef<HTMLDivElement>(null);
  const dialogRoot = useRef<HTMLDivElement>(null);
  const rows = visibleFiles(children, expanded);
  const request = async (req: CodeFilesRequest) => {
    try {
      const result = await api.files!({ ...session, ...req });
      if (!alive.current) return null;
      if (!result.ok) {
        setError(result.error);
        return null;
      }
      return result;
    } catch (err) {
      if (alive.current) setError(String(err));
      return null;
    }
  };
  const knownDirectory = (path: string) =>
    path === '' ||
    listings.current
      .get(path.split('/').slice(0, -1).join('/'))
      ?.some((entry) => entry.path === path && entry.directory);
  const load = async (path: string): Promise<boolean> => {
    if (!alive.current || !knownDirectory(path)) return false;
    const generation = ++nextGeneration.current;
    generations.current.set(path, generation);
    // Include pending first reads in refreshes. Retiring a directory invalidates
    // its generation too, so neither late entries nor late errors can restore it.
    loaded.current.add(path);
    const result = await api.files!({ ...session, op: 'list', path }).catch((err) => ({
      ok: false as const,
      error: String(err),
    }));
    if (!alive.current || generations.current.get(path) !== generation) return false;
    if (!result.ok) {
      setReadErrors((old) => new Map(old).set(path, result.error));
      return false;
    }
    const entries = result.entries ?? [];
    const directories = new Set(
      entries.filter((entry) => entry.directory).map((entry) => entry.path),
    );
    const prefix = path ? `${path}/` : '';
    const retired = new Set<string>();
    for (const candidate of loaded.current) {
      if (candidate === path || !candidate.startsWith(prefix)) continue;
      const child = prefix + candidate.slice(prefix.length).split('/')[0];
      // Virtual deleted directories remain valid as long as Git lists them in
      // their parent. Physical existence is not the cache membership criterion.
      if (!directories.has(child)) {
        retired.add(candidate);
        loaded.current.delete(candidate);
        generations.current.delete(candidate);
      }
    }
    const next = new Map(listings.current).set(path, entries);
    for (const candidate of retired) next.delete(candidate);
    listings.current = next;
    setChildren(next);
    setReadErrors((old) => {
      const next = new Map(old);
      next.delete(path);
      for (const candidate of retired) next.delete(candidate);
      return next;
    });
    if (retired.size) {
      const removed = (candidate: string) =>
        [...retired].some((dir) => candidate === dir || candidate.startsWith(`${dir}/`));
      setExpanded((old) => new Set([...old].filter((dir) => !removed(dir))));
      setSelected((old) => (removed(old) ? '' : old));
    }
    setChanges(result.changes ?? 0);
    return true;
  };
  const refresh = async () => {
    // Reconcile each parent before scheduling children. A flat parallel refresh
    // races requests for vanished descendants against the parent's new snapshot.
    const visit = async (path: string): Promise<void> => {
      if (!loaded.current.has(path) || !(await load(path))) return;
      await Promise.all(
        (listings.current.get(path) ?? [])
          .filter((entry) => entry.directory && loaded.current.has(entry.path))
          .map((entry) => visit(entry.path)),
      );
    };
    await visit('');
  };
  const reveal = async (state: CodeEditorState | null) => {
    if (!alive.current) return;
    const generation = ++revealGeneration.current;
    setEditor(state);
    if (!state?.path) return;
    const parents = ancestorFolders(state.path);
    if (!listings.current.has('') && !(await load(''))) return;
    for (const parent of parents) {
      if (!knownDirectory(parent)) {
        // The editor can reveal a newly created folder before its watch event.
        // Refresh its parent to establish membership without probing absent paths.
        const ancestor = parent.split('/').slice(0, -1).join('/');
        if (!(await load(ancestor)) || !knownDirectory(parent)) return;
      }
      if (!listings.current.has(parent) && !(await load(parent))) return;
    }
    if (!alive.current || revealGeneration.current !== generation) return;
    setExpanded((old) => new Set([...old, ...parents]));
    setSelected(state.path);
    // Commit a reveal even when its path and cached listings did not change.
    // The scroll effect then runs after the expanded rows reach the DOM.
    setCompletedReveal(generation);
  };
  useEffect(() => {
    alive.current = true;
    let started = false;
    let stateReceived = false;
    const matches = (ref: CodeViewSessionRef) => filesKey(ref) === key;
    const start = (host: CodeViewState | null) => {
      if (
        !alive.current ||
        started ||
        !host?.shown ||
        !matches(host.shown) ||
        host.shown.status.state !== 'ready' ||
        !host.loaded.some(matches)
      )
        return;
      started = true;
      setReady(true);
      void request({ op: 'watch' })
        .then(async (result) => {
          if (!result) return;
          await load('');
          const initial = await request({ op: 'state' });
          if (!stateReceived && initial) await reveal(initial.state ?? null);
        })
        .catch((err) => {
          if (alive.current) setError(String(err));
        });
    };
    const offHost = api.onState(start);
    const offFiles = api.onFilesChanged?.((ref) => {
      if (matches(ref)) void refresh();
    });
    const offEditor = api.onEditorState?.((event) => {
      if (matches(event)) {
        stateReceived = true;
        void reveal(event.state);
      }
    });
    void api
      .getState()
      .then(start)
      .catch((err) => {
        if (alive.current) setError(String(err));
      });
    return () => {
      alive.current = false;
      offHost();
      offFiles?.();
      offEditor?.();
      void api.files?.({ ...session, op: 'unwatch' }).catch(() => undefined);
    };
    // SessionFiles is remounted at the identity boundary. Closures use refs for mutable tree state.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, key]);
  useEffect(() => {
    if (!editor?.path || completedReveal !== revealGeneration.current) return;
    tree.current
      ?.querySelector<HTMLElement>(`[data-file-path="${CSS.escape(editor.path)}"]`)
      ?.scrollIntoView?.({ block: 'nearest' });
  }, [editor?.path, children, completedReveal]);
  useEffect(() => {
    if (!menu) return;
    menuRoot.current?.querySelector<HTMLElement>('button')?.focus();
    const closeOutside = (event: MouseEvent) => {
      if (menuRoot.current?.contains(event.target as Node)) return;
      setMenu(null);
      tree.current?.focus();
    };
    document.addEventListener('mousedown', closeOutside);
    return () => document.removeEventListener('mousedown', closeOutside);
  }, [menu]);
  useEffect(() => {
    if (dialog) dialogRoot.current?.querySelector<HTMLElement>('input, button')?.focus();
  }, [dialog]);
  const open = async (entry: CodeFileEntry, preview: boolean) => {
    setSelected(entry.path);
    setError('');
    if (entry.directory) {
      if (expanded.has(entry.path))
        setExpanded((old) => {
          const next = new Set(old);
          next.delete(entry.path);
          return next;
        });
      else {
        setExpanded((old) => new Set([...old, entry.path]));
        await load(entry.path);
      }
    } else if (entry.exists !== false) {
      try {
        const result = await api.openFile?.({ ...session, path: entry.path, preview });
        if (alive.current && result && !result.ok) setError(result.error);
      } catch (err) {
        if (alive.current) setError(String(err));
      }
    }
  };
  const prompt = (op: NonNullable<typeof dialog>['op'], entry: CodeFileEntry | null) => {
    setMenu(null);
    setError('');
    const parent = entry?.directory
      ? entry.path
      : (entry?.path.split('/').slice(0, -1).join('/') ?? '');
    setDialog({
      op,
      path: op === 'rename' || op === 'trash' ? entry!.path : parent,
      value: op === 'rename' ? entry!.name : '',
    });
  };
  const closePopup = () => {
    setMenu(null);
    setDialog(null);
    tree.current?.focus();
  };
  const mutate = async () => {
    if (!dialog || busy) return;
    setBusy(true);
    setError('');
    try {
      const base =
        dialog.op === 'rename' || dialog.op === 'trash'
          ? dialog.path.split('/').slice(0, -1).join('/')
          : dialog.path;
      const destination = base ? `${base}/${dialog.value}` : dialog.value;
      const result = await request(
        dialog.op === 'trash'
          ? { op: 'trash', path: dialog.path, confirmed: true }
          : dialog.op === 'rename'
            ? { op: 'rename', path: dialog.path, destination }
            : { op: dialog.op, path: destination },
      );
      if (result) {
        if (base) {
          setExpanded((old) => new Set([...old, base]));
          await load(base);
        }
        await refresh();
        closePopup();
      }
    } finally {
      if (alive.current) setBusy(false);
    }
  };
  const keyDown = (e: KeyboardEvent) => {
    const index = rows.findIndex((r) => r.path === selected);
    const entry = rows[index];
    if (
      ![
        'ArrowDown',
        'ArrowUp',
        'ArrowLeft',
        'ArrowRight',
        'Home',
        'End',
        'Enter',
        'F2',
        'Delete',
        'ContextMenu',
      ].includes(e.key)
    )
      return;
    e.preventDefault();
    e.stopPropagation();
    let next: string | undefined;
    if (e.key === 'ArrowDown') next = rows[Math.min(rows.length - 1, index + 1)]?.path;
    if (e.key === 'ArrowUp') next = rows[Math.max(0, index - 1)]?.path;
    if (e.key === 'Home') next = rows[0]?.path;
    if (e.key === 'End') next = rows.at(-1)?.path;
    if (entry) {
      if (e.key === 'Enter') void open(entry, false);
      if (e.key === 'ArrowRight' && entry.directory) {
        if (!expanded.has(entry.path)) void open(entry, true);
        else next = rows[index + 1]?.path;
      }
      if (e.key === 'ArrowLeft') {
        if (entry.directory && expanded.has(entry.path)) void open(entry, true);
        else next = entry.path.split('/').slice(0, -1).join('/');
      }
      if (e.key === 'F2' && entry.exists !== false) prompt('rename', entry);
      if (e.key === 'Delete' && entry.exists !== false) prompt('trash', entry);
      if (e.key === 'ContextMenu') {
        const rect = tree.current!.getBoundingClientRect();
        setMenu({ x: rect.left + 12, y: rect.top + 24, entry });
      }
    }
    if (next) {
      setSelected(next);
      tree.current
        ?.querySelector<HTMLElement>(`[data-file-path="${CSS.escape(next)}"]`)
        ?.scrollIntoView?.({ block: 'nearest' });
    }
  };
  const popupKeys = (e: KeyboardEvent) => {
    e.stopPropagation();
    if (e.key === 'Escape' && !busy) {
      e.preventDefault();
      closePopup();
    }
    if (e.key === 'Tab' || (menu && ['ArrowDown', 'ArrowUp'].includes(e.key))) {
      const elements = [
        ...e.currentTarget.querySelectorAll<HTMLElement>('button:not(:disabled), input'),
      ];
      const i = elements.indexOf(document.activeElement as HTMLElement);
      const offset = e.shiftKey || e.key === 'ArrowUp' ? -1 : 1;
      e.preventDefault();
      elements[(i + offset + elements.length) % elements.length]?.focus();
    }
  };
  const statusColor = {
    M: 'text-gh-attention',
    A: 'text-gh-success',
    U: 'text-gh-success',
    D: 'text-gh-danger',
  };
  return (
    <section
      className="flex min-h-0 flex-1 flex-col bg-gh-subtle text-gh-fg"
      aria-label="Session files"
    >
      <div className="flex h-9 shrink-0 items-center gap-1 border-b border-gh-borderMuted px-2">
        <span className="flex-1 text-xs font-semibold uppercase text-gh-muted">Files</span>
        {(
          [
            { id: 'search', label: 'Search', Icon: Search },
            { id: 'scm', label: `Source Control (${changes})`, Icon: GitBranch },
            { id: 'extensions', label: 'Extensions', Icon: Blocks },
          ] as const
        ).map(({ id, label, Icon }) => (
          <button
            key={id}
            title={label}
            aria-label={label}
            aria-pressed={view === id}
            className="rounded p-1 hover:bg-gh-overlay focus-visible:outline-gh-accent"
            disabled={!ready}
            onClick={() => {
              const visible = view !== id;
              void request({ op: 'sidebar', view: id, visible }).then((result) => {
                if (result) setView(visible ? id : null);
              });
            }}
          >
            <Icon size={14} />
            {id === 'scm' && changes > 0 && <span className="text-[10px]">{changes}</span>}
          </button>
        ))}
        <button
          title="New File"
          aria-label="New File"
          className="rounded p-1 hover:bg-gh-overlay"
          disabled={!ready}
          onClick={() => prompt('newFile', null)}
        >
          <Plus size={14} />
        </button>
      </div>
      {error && (
        <p role="alert" className="px-2 py-1 text-xs text-gh-danger">
          {error}
        </p>
      )}
      {!ready && <p className="p-2 text-xs text-gh-muted">Opening session files…</p>}
      <div
        ref={tree}
        role="tree"
        aria-label="Files"
        tabIndex={0}
        aria-activedescendant={selected ? `file-${encodeURIComponent(selected)}` : undefined}
        className="min-h-0 flex-1 overflow-auto py-1 text-xs outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-gh-accent"
        onKeyDown={keyDown}
        onContextMenu={(e) => {
          e.preventDefault();
          setMenu({ x: e.clientX, y: e.clientY, entry: null });
        }}
      >
        {rows.map((entry) => (
          <div
            key={entry.path}
            id={`file-${encodeURIComponent(entry.path)}`}
            data-file-path={entry.path}
            role="treeitem"
            aria-level={entry.depth}
            aria-selected={selected === entry.path}
            aria-expanded={entry.directory ? expanded.has(entry.path) : undefined}
            title={entry.path}
            className={`flex h-7 cursor-default items-center gap-1 pr-2 ${selected === entry.path ? 'bg-gh-overlay' : 'hover:bg-gh-overlay/50'} ${entry.ignored ? 'opacity-50' : ''} ${entry.status ? statusColor[entry.status] : ''}`}
            style={{ paddingLeft: 8 + (entry.depth - 1) * 14 }}
            onClick={() => {
              tree.current?.focus();
              void open(entry, true);
            }}
            onDoubleClick={() => {
              if (!entry.directory) void open(entry, false);
            }}
            onContextMenu={(e) => {
              e.preventDefault();
              e.stopPropagation();
              setSelected(entry.path);
              setMenu({ x: e.clientX, y: e.clientY, entry });
            }}
          >
            {entry.directory ? (
              expanded.has(entry.path) ? (
                <ChevronDown size={12} />
              ) : (
                <ChevronRight size={12} />
              )
            ) : (
              <span className="w-3 shrink-0" />
            )}
            {entry.directory ? <Folder size={13} /> : <File size={13} />}
            <span
              className={`min-w-0 flex-1 truncate ${editor?.path === entry.path ? 'font-semibold text-gh-accent' : ''}`}
            >
              {entry.name}
            </span>
            {editor?.path === entry.path && editor.dirty && (
              <span aria-label="Unsaved changes">●</span>
            )}
            {entry.status && (
              <span
                aria-label={
                  { M: 'Modified', A: 'Added', U: 'Untracked', D: 'Deleted' }[entry.status]
                }
              >
                {entry.status}
              </span>
            )}
          </div>
        ))}
        {ready && children.get('')?.length === 0 && (
          <p className="p-2 text-gh-muted">This folder is empty.</p>
        )}
      </div>
      {menu &&
        createPortal(
          <div
            {...workbenchOverlay}
            ref={menuRoot}
            role="menu"
            aria-label="File actions"
            className="code-view-surface fixed z-[10000] w-48 rounded border border-gh-border bg-gh-subtle p-1 text-xs text-gh-fg shadow-xl"
            style={{
              left: Math.max(0, Math.min(menu.x, window.innerWidth - 200)),
              top: Math.max(0, Math.min(menu.y, window.innerHeight - 310)),
            }}
            onMouseDown={(e) => e.stopPropagation()}
            onKeyDown={popupKeys}
          >
            {(
              [
                'newFile',
                'newFolder',
                'rename',
                'trash',
                'reveal',
                'copyPath',
                'copyRelativePath',
              ] as const
            ).map((op) => (
              <button
                key={op}
                role="menuitem"
                disabled={!canRunFileAction(op, menu.entry)}
                className="block w-full rounded px-2 py-1.5 text-left hover:bg-gh-overlay focus:bg-gh-overlay disabled:opacity-40"
                onClick={() => {
                  if (op === 'newFile' || op === 'newFolder' || op === 'rename' || op === 'trash')
                    prompt(op, menu.entry);
                  else {
                    void request({ op, path: menu.entry!.path });
                    closePopup();
                  }
                }}
              >
                {
                  {
                    newFile: 'New File',
                    newFolder: 'New Folder',
                    rename: 'Rename',
                    trash: 'Delete…',
                    reveal: 'Reveal in File Manager',
                    copyPath: 'Copy Path',
                    copyRelativePath: 'Copy Relative Path',
                  }[op]
                }
              </button>
            ))}
          </div>,
          document.body,
        )}
      {dialog &&
        createPortal(
          <div
            {...workbenchOverlay}
            className="fixed inset-0 z-[10000] flex items-center justify-center bg-black/50"
            onKeyDown={popupKeys}
          >
            <div
              {...workbenchOverlay}
              ref={dialogRoot}
              role="dialog"
              aria-modal="true"
              aria-label={dialog.op === 'trash' ? 'Move to Trash' : 'File name'}
              className="code-view-surface w-80 rounded-lg border border-gh-border bg-gh-subtle p-4 text-sm text-gh-fg shadow-xl"
            >
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  void mutate();
                }}
              >
                <p className="mb-3">
                  {dialog.op === 'trash'
                    ? `Move ${dialog.path} to the trash?`
                    : dialog.op === 'rename'
                      ? `Rename ${dialog.path}`
                      : dialog.op === 'newFile'
                        ? 'New File'
                        : 'New Folder'}
                </p>
                {dialog.op !== 'trash' && (
                  <input
                    aria-label="Name"
                    required
                    value={dialog.value}
                    className="w-full rounded border border-gh-border bg-gh-canvas px-2 py-1 outline-gh-accent"
                    onChange={(e) => setDialog({ ...dialog, value: e.target.value })}
                  />
                )}
                {error && (
                  <p role="alert" className="mt-2 text-gh-danger">
                    {error}
                  </p>
                )}
                <div className="mt-4 flex justify-end gap-2">
                  <button type="button" disabled={busy} onClick={closePopup}>
                    Cancel
                  </button>
                  <button
                    disabled={busy || (dialog.op !== 'trash' && !dialog.value.trim())}
                    className="rounded bg-gh-overlay px-3 py-1"
                    type="submit"
                  >
                    {busy ? 'Working…' : dialog.op === 'trash' ? 'Move to Trash' : 'Save'}
                  </button>
                </div>
              </form>
            </div>
          </div>,
          document.body,
        )}
    </section>
  );
}
