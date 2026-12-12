import { useEffect, useRef, useState, type ReactNode } from 'react';
import {
  ChevronDown,
  ChevronRight,
  Folder,
  GitBranch,
  GitCommitHorizontal,
  RefreshCw,
} from 'lucide-react';
import type { CodeViewApi, CodeViewSessionRef } from './codeViewModel';
import FilesTree from './FilesTree';
import { filesKey } from './filesTreeModel';
import {
  changeCounts,
  changesBaseLabel,
  diffRequestFor,
  groupChangesByFolder,
  selectionKey,
  STATUS_LABEL,
  STATUS_LETTER,
  type ChangeFile,
  type ChangeSelection,
  type ChangesSummary,
  type CommitFiles,
  type SessionCommit,
} from './changesTreeModel';
import { useSessionChanges } from './useSessionChanges';

const STATUS_COLOR: Record<string, string> = {
  A: 'text-gh-success',
  C: 'text-gh-success',
  D: 'text-gh-danger',
  M: 'text-gh-attention',
  R: 'text-gh-accent',
  T: 'text-gh-attention',
};

/** How long file-watch events are gathered before the change list reloads. */
export const LIVE_REFRESH_MS = 500;

/**
 * How often the change list reloads while the window is visible. The Files
 * watch only sees folders that were listed and only path or status changes,
 * so another edit to an already changed file, or a new file in an untracked
 * folder, reaches the list this way.
 */
export const CHANGES_POLL_MS = 5_000;

type SectionId = 'changes' | 'commits' | 'files';
const SECTIONS_KEY = 'code-view:changes-sections';
const DEFAULT_SECTIONS: Record<SectionId, boolean> = { changes: true, commits: true, files: false };

function readSections(): Record<SectionId, boolean> {
  try {
    const raw = JSON.parse(localStorage.getItem(SECTIONS_KEY) ?? 'null') as unknown;
    if (raw && typeof raw === 'object') {
      const r = raw as Record<string, unknown>;
      const pick = (id: SectionId) => (typeof r[id] === 'boolean' ? (r[id] as boolean) : null);
      return {
        changes: pick('changes') ?? DEFAULT_SECTIONS.changes,
        commits: pick('commits') ?? DEFAULT_SECTIONS.commits,
        files: pick('files') ?? DEFAULT_SECTIONS.files,
      };
    }
  } catch {
    /* storage unavailable or malformed */
  }
  return DEFAULT_SECTIONS;
}

function FileRow({
  file,
  depth,
  label,
  selected,
  onClick,
}: {
  file: ChangeFile;
  depth: number;
  label: string;
  selected: boolean;
  onClick(): void;
}) {
  const letter = STATUS_LETTER[file.status];
  return (
    <button
      type="button"
      data-change-path={file.path}
      aria-current={selected || undefined}
      title={file.oldPath ? `${file.oldPath} → ${file.path}` : file.path}
      className={`flex h-6 w-full items-center gap-1.5 pr-2 text-left ${selected ? 'bg-gh-overlay' : 'hover:bg-gh-overlay/50'}`}
      style={{ paddingLeft: 8 + depth * 14 }}
      onClick={onClick}
    >
      <span
        className={`min-w-0 flex-1 truncate ${file.status === 'deleted' ? 'line-through opacity-70' : ''}`}
      >
        {label}
      </span>
      {!file.binary && (file.additions > 0 || file.deletions > 0) && (
        <span className="shrink-0 text-[10px] tabular-nums text-gh-muted">
          <span className="text-gh-success">+{file.additions}</span>{' '}
          <span className="text-gh-danger">−{file.deletions}</span>
        </span>
      )}
      <span
        className={`w-3 shrink-0 text-center font-semibold ${STATUS_COLOR[letter]}`}
        aria-label={STATUS_LABEL[file.status]}
      >
        {letter}
      </span>
    </button>
  );
}

function CountChips({ files }: { files: readonly ChangeFile[] }) {
  const counts = changeCounts(files);
  return (
    <span className="flex shrink-0 gap-1 text-[10px] tabular-nums">
      {counts.added > 0 && <span className="text-gh-success">{counts.added}A</span>}
      {counts.modified > 0 && <span className="text-gh-attention">{counts.modified}M</span>}
      {counts.deleted > 0 && <span className="text-gh-danger">{counts.deleted}D</span>}
    </span>
  );
}

/**
 * Files changed vs the session base, grouped by folder. Presentational: the
 * caller owns loading and decides what a selection opens.
 */
export function ChangesTree({
  summary,
  loading,
  error,
  selected,
  onSelect,
}: {
  summary: ChangesSummary | null;
  loading: boolean;
  error: string | null;
  selected: string;
  onSelect(selection: ChangeSelection): void;
}) {
  const [collapsed, setCollapsed] = useState(() => new Set<string>());
  if (error) {
    return (
      <p role="alert" className="px-2 py-1 text-gh-danger">
        Could not load changes: {error}
      </p>
    );
  }
  if (!summary) {
    return <p className="px-2 py-1 text-gh-muted">{loading ? 'Loading changes…' : ''}</p>;
  }
  if (summary.notGitRepo) {
    return <p className="px-2 py-1 text-gh-muted">This folder is not a git repository.</p>;
  }
  if (summary.files.length === 0) {
    return <p className="px-2 py-1 text-gh-muted">No changes yet.</p>;
  }
  return (
    <div role="list" aria-label="Changed files">
      {groupChangesByFolder(summary.files).map((folder) => {
        const open = !collapsed.has(folder.path);
        const toggle = () =>
          setCollapsed((old) => {
            const next = new Set(old);
            if (open) next.add(folder.path);
            else next.delete(folder.path);
            return next;
          });
        return (
          <div role="listitem" key={folder.path || '.'} data-change-folder={folder.path}>
            {folder.path && (
              <button
                type="button"
                aria-expanded={open}
                title={folder.path}
                className="flex h-6 w-full items-center gap-1 px-2 text-left text-gh-muted hover:bg-gh-overlay/50"
                onClick={toggle}
              >
                {open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                <Folder size={12} className="shrink-0" />
                <span className="min-w-0 flex-1 truncate">{folder.path}</span>
                <CountChips files={folder.files} />
              </button>
            )}
            {open &&
              folder.files.map((file) => {
                const selection: ChangeSelection = {
                  kind: 'change',
                  path: file.path,
                  ...(file.oldPath ? { oldPath: file.oldPath } : {}),
                  status: file.status,
                };
                return (
                  <FileRow
                    key={file.path}
                    file={file}
                    depth={folder.path ? 1 : 0}
                    label={file.name}
                    selected={selected === selectionKey(selection)}
                    onClick={() => onSelect(selection)}
                  />
                );
              })}
          </div>
        );
      })}
      {summary.truncated && (
        <p className="px-2 py-1 text-gh-muted">Only the first {summary.files.length} are listed.</p>
      )}
    </div>
  );
}

/** The session's commits; expanding one lists its files, a file selects that commit's diff. */
export function CommitsList({
  commits,
  error,
  truncated,
  loadCommit,
  selected,
  onSelect,
}: {
  commits: readonly SessionCommit[];
  error: string | null;
  truncated: boolean;
  loadCommit(sha: string): Promise<CommitFiles>;
  selected: string;
  onSelect(selection: ChangeSelection): void;
}) {
  const [open, setOpen] = useState<string | null>(null);
  const [detail, setDetail] = useState<{ sha: string; files?: CommitFiles; error?: string } | null>(
    null,
  );
  const alive = useRef(true);
  // Set on every setup: StrictMode runs setup, cleanup, setup on mount.
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  if (error) {
    return (
      <p role="alert" className="px-2 py-1 text-gh-danger">
        Could not load commits: {error}
      </p>
    );
  }
  if (commits.length === 0) return <p className="px-2 py-1 text-gh-muted">No commits yet.</p>;
  const toggle = (sha: string) => {
    if (open === sha) {
      setOpen(null);
      return;
    }
    setOpen(sha);
    setDetail({ sha });
    loadCommit(sha).then(
      (files) => {
        if (alive.current) setDetail((d) => (d?.sha === sha ? { sha, files } : d));
      },
      (err: unknown) => {
        if (alive.current)
          setDetail((d) =>
            d?.sha === sha ? { sha, error: err instanceof Error ? err.message : String(err) } : d,
          );
      },
    );
  };
  return (
    <div role="list" aria-label="Commits">
      {commits.map((commit) => {
        const expanded = open === commit.sha;
        const files = expanded && detail?.sha === commit.sha ? detail : null;
        return (
          <div role="listitem" key={commit.sha} data-commit={commit.sha}>
            <button
              type="button"
              aria-expanded={expanded}
              title={`${commit.shortSha} ${commit.subject}\n${commit.author}`}
              className="flex h-6 w-full items-center gap-1 px-2 text-left hover:bg-gh-overlay/50"
              onClick={() => toggle(commit.sha)}
            >
              {expanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
              <GitCommitHorizontal size={12} className="shrink-0 text-gh-muted" />
              <span className="min-w-0 flex-1 truncate">{commit.subject || commit.shortSha}</span>
              <span className="shrink-0 font-mono text-[10px] text-gh-muted">
                {commit.shortSha}
              </span>
            </button>
            {files?.error && (
              <p role="alert" className="py-1 pl-8 pr-2 text-gh-danger">
                {files.error}
              </p>
            )}
            {files && !files.files && !files.error && (
              <p className="py-1 pl-8 pr-2 text-gh-muted">Loading…</p>
            )}
            {files?.files?.files.map((file) => {
              const selection: ChangeSelection = {
                kind: 'commit',
                sha: commit.sha,
                parentSha: files.files!.parentSha,
                path: file.path,
                ...(file.oldPath ? { oldPath: file.oldPath } : {}),
                status: file.status,
              };
              return (
                <FileRow
                  key={file.path}
                  file={file}
                  depth={1}
                  label={file.path}
                  selected={selected === selectionKey(selection)}
                  onClick={() => onSelect(selection)}
                />
              );
            })}
          </div>
        );
      })}
      {truncated && <p className="px-2 py-1 text-gh-muted">Older commits are not listed.</p>}
    </div>
  );
}

function Section({
  id,
  title,
  open,
  onToggle,
  badge,
  children,
}: {
  id: SectionId;
  title: string;
  open: boolean;
  onToggle(): void;
  badge?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div
      data-section={id}
      data-tour={`code-${id}`}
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
      {/* Kept mounted while collapsed: All files owns the folder watch that keeps Changes live. */}
      <div hidden={!open} className="min-h-0 flex-1 overflow-auto text-xs">
        {children}
      </div>
    </div>
  );
}

interface Props {
  api: CodeViewApi;
  session: CodeViewSessionRef;
  /** Bumped by the page when the session's code changes (`code_changed`, turn end). */
  reloadToken?: number;
  /** The session's target branch; a change reloads against the new base. */
  baseHint?: string | null;
  /** Reload interval while visible; tests shorten it. */
  pollMs?: number;
}

/**
 * The Code view's left rail: Changes (default), Commits, then All files.
 * Keyed by session so nothing of a previous session's lists or requests
 * carries over.
 */
export default function ChangesSidebar(props: Props) {
  return <SessionChangesSidebar key={filesKey(props.session)} {...props} />;
}

function SessionChangesSidebar({
  api,
  session,
  reloadToken = 0,
  baseHint = null,
  pollMs = CHANGES_POLL_MS,
}: Props) {
  const changes = useSessionChanges({ sessionId: session.sessionId, reloadToken, baseHint });
  const { refresh } = changes;
  const [sections, setSections] = useState(readSections);
  const [actionError, setActionError] = useState('');
  const key = filesKey(session);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const off = api.onFilesChanged?.((ref) => {
      if (filesKey(ref) !== key) return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        refresh();
      }, LIVE_REFRESH_MS);
    });
    return () => {
      if (timer) clearTimeout(timer);
      off?.();
    };
  }, [api, key, refresh]);

  const loading = useRef(changes.loading);
  loading.current = changes.loading;
  useEffect(() => {
    const timer = setInterval(() => {
      // A tick never restarts a load still in flight, so a slow server still answers.
      if (document.visibilityState !== 'hidden' && !loading.current) refresh();
    }, pollMs);
    return () => clearInterval(timer);
  }, [pollMs, refresh]);

  const toggle = (id: SectionId) =>
    setSections((old) => {
      const next = { ...old, [id]: !old[id] };
      try {
        localStorage.setItem(SECTIONS_KEY, JSON.stringify(next));
      } catch {
        /* storage unavailable */
      }
      return next;
    });

  const open = async (selection: ChangeSelection) => {
    changes.select(selection);
    setActionError('');
    const request = diffRequestFor(selection, changes.summary);
    try {
      const result = request
        ? await api.files?.({ ...session, ...request })
        : selection.status !== 'deleted'
          ? await api.openFile?.({ ...session, path: selection.path, preview: true })
          : null;
      if (result && !result.ok) setActionError(result.error);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    }
  };

  const base = changesBaseLabel(changes.summary);
  const selected = selectionKey(changes.selection);
  const files = changes.summary?.files ?? [];
  return (
    <section
      className="flex min-h-0 flex-1 flex-col bg-gh-subtle text-gh-fg"
      aria-label="Session changes"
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
        <button
          type="button"
          title="Refresh changes"
          aria-label="Refresh changes"
          className="rounded p-1 hover:bg-gh-overlay"
          onClick={changes.refresh}
        >
          <RefreshCw size={12} className={changes.loading ? 'animate-spin' : ''} />
        </button>
      </div>
      {actionError && (
        <p role="alert" className="px-2 py-1 text-xs text-gh-danger">
          {actionError}
        </p>
      )}
      <Section
        id="changes"
        title="Changes"
        open={sections.changes}
        onToggle={() => toggle('changes')}
        badge={files.length > 0 && <CountChips files={files} />}
      >
        <ChangesTree
          summary={changes.summary}
          loading={changes.loading}
          error={changes.error}
          selected={selected}
          onSelect={(s) => void open(s)}
        />
      </Section>
      {changes.summary?.diffBase !== 'working-tree' && (
        <Section
          id="commits"
          title="Commits"
          open={sections.commits}
          onToggle={() => toggle('commits')}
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
            onSelect={(s) => void open(s)}
          />
        </Section>
      )}
      <Section id="files" title="All files" open={sections.files} onToggle={() => toggle('files')}>
        <div className="flex h-full min-h-0 flex-col">
          <FilesTree api={api} session={session} />
        </div>
      </Section>
    </section>
  );
}
