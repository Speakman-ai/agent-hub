import { pickableEpics } from '@shared/utils/epicPicker';
import React, { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { StyleSheet, Text, TextInput, TouchableOpacity, View } from 'react-native';
import { api } from '../utils/api';
import { colors } from '../theme/colors';
import {
  setBoardFilters,
  useBoardFilterOptions,
  useBoardFilters,
  EMPTY_BOARD_FILTERS,
} from '../utils/boardFilters';
import { NO_EPIC_FILTER_ID } from '../utils/epics';
import { sessionChangesParams } from './ProjectViewTabs';

function Section({
  id,
  title,
  open,
  onToggle,
  badge,
  children,
}: {
  id: string;
  title: string;
  open: boolean;
  onToggle(): void;
  badge?: string;
  children: ReactNode;
}) {
  return (
    <View testID={`drawer-section-${id}`}>
      <TouchableOpacity
        testID={`drawer-section-${id}-toggle`}
        style={styles.sectionHeader}
        onPress={onToggle}
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
      >
        <Text style={styles.label}>
          {open ? '▾' : '▸'} {title}
        </Text>
        {badge ? <Text style={styles.badge}>{badge}</Text> : null}
      </TouchableOpacity>
      {open ? children : null}
    </View>
  );
}

function Row({
  testID,
  label,
  active,
  onPress,
  color,
  detail,
  mono,
}: {
  testID: string;
  label: string;
  active?: boolean;
  onPress(): void;
  color?: string;
  detail?: string;
  mono?: boolean;
}) {
  return (
    <TouchableOpacity
      testID={testID}
      style={[styles.row, active && styles.rowActive]}
      onPress={onPress}
      accessibilityState={{ selected: !!active }}
    >
      {color ? <View style={[styles.dot, { backgroundColor: color }]} /> : null}
      <Text style={[styles.rowText, mono && styles.mono]} numberOfLines={1}>
        {label}
      </Text>
      {detail ? <Text style={styles.detail}>{detail}</Text> : null}
    </TouchableOpacity>
  );
}

const toggleIn = (list: string[], value: string) =>
  list.includes(value) ? list.filter((v) => v !== value) : [...list, value];

/**
 * Board tab: the same filters as the web board panel (search, epics, labels,
 * people). They live in the board filter store, so the board screen and this
 * panel always show one selection.
 */
export function DrawerBoardPanel({ navigation, project }: { navigation: any; project: any }) {
  const projectId: string | null = project?.id ?? null;
  const filters = useBoardFilters(projectId);
  const options = useBoardFilterOptions(projectId);
  const [epics, setEpics] = useState<any[]>([]);
  useEffect(() => {
    if (!projectId) return undefined;
    let cancelled = false;
    Promise.resolve(api.getEpics(projectId))
      .then((rows: any) => {
        if (!cancelled) setEpics(Array.isArray(rows) ? rows : (rows?.epics ?? []));
      })
      .catch(() => {
        if (!cancelled) setEpics([]);
      });
    return () => {
      cancelled = true;
    };
  }, [projectId]);
  if (!project || !projectId) return null;
  const update = (patch: Parameters<typeof setBoardFilters>[1]) =>
    setBoardFilters(projectId, patch);
  const pickEpic = (epicId: string | null) => {
    update({ epicId });
    navigation.navigate('Kanban', { projectId, project });
    navigation.closeDrawer();
  };
  const filtered =
    filters.query.trim() ||
    filters.epicId ||
    filters.labels.length > 0 ||
    filters.userIds.length > 0;
  return (
    <View style={styles.panel} testID="drawer-board-panel">
      <Text style={styles.title} numberOfLines={1}>
        {project.name}
      </Text>
      <TextInput
        testID="drawer-board-search"
        style={styles.search}
        placeholder="Search cards"
        placeholderTextColor={colors.gray500}
        value={filters.query}
        onChangeText={(query: string) => update({ query })}
        autoCorrect={false}
      />
      {filtered ? (
        <Row
          testID="drawer-board-clear"
          label="Clear filters"
          onPress={() => update({ ...EMPTY_BOARD_FILTERS })}
        />
      ) : null}
      <Text style={styles.label}>EPICS</Text>
      <Row
        testID="drawer-board-epic-all"
        label="All cards"
        active={!filters.epicId}
        onPress={() => pickEpic(null)}
      />
      <Row
        testID="drawer-board-epic-none"
        label="No epic"
        active={filters.epicId === NO_EPIC_FILTER_ID}
        onPress={() => pickEpic(NO_EPIC_FILTER_ID)}
      />
      {pickableEpics(epics, filters.epicId).map((epic: any) => (
        <Row
          key={epic.id}
          testID={`drawer-board-epic-${epic.id}`}
          label={epic.title || epic.name || 'Epic'}
          color={epic.color}
          active={filters.epicId === epic.id}
          onPress={() => pickEpic(epic.id)}
        />
      ))}
      <Row
        testID="drawer-board-epics"
        label="Manage epics"
        onPress={() => {
          navigation.navigate('Epics', { projectId, project });
          navigation.closeDrawer();
        }}
      />
      {options.labels.length > 0 && <Text style={styles.label}>LABELS</Text>}
      {options.labels.map((label) => (
        <Row
          key={label}
          testID={`drawer-board-label-${label}`}
          label={label}
          active={filters.labels.includes(label)}
          onPress={() => update({ labels: toggleIn(filters.labels, label) })}
        />
      ))}
      {options.users.length > 0 && <Text style={styles.label}>PEOPLE</Text>}
      {options.users.map((user) => (
        <Row
          key={user.id}
          testID={`drawer-board-user-${user.id}`}
          label={user.username}
          active={filters.userIds.includes(user.id)}
          onPress={() => update({ userIds: toggleIn(filters.userIds, user.id) })}
        />
      ))}
    </View>
  );
}

const STATUS_LETTER: Record<string, string> = {
  added: 'A',
  modified: 'M',
  deleted: 'D',
  renamed: 'R',
  copied: 'C',
  'type-changed': 'T',
};

/** Runs `load` whenever `key` changes; an empty key or null load means nothing to load. */
function useLoad<T>(
  load: (() => Promise<T>) | null,
  key: string,
): { data: T | null; error: string } {
  const [state, setState] = useState<{ data: T | null; error: string }>({ data: null, error: '' });
  const loadRef = useRef(load);
  loadRef.current = load;
  useEffect(() => {
    const run = loadRef.current;
    if (!run || !key) return undefined;
    let cancelled = false;
    setState({ data: null, error: '' });
    run().then(
      (data) => {
        if (!cancelled) setState({ data, error: '' });
      },
      (err: any) => {
        if (!cancelled) setState({ data: null, error: err?.message || String(err) });
      },
    );
    return () => {
      cancelled = true;
    };
  }, [key]);
  return state;
}

function CommitRow({
  sessionId,
  commit,
  onOpen,
}: {
  sessionId: string;
  commit: any;
  onOpen(sha: string, path: string): void;
}) {
  const [open, setOpen] = useState(false);
  const files = useLoad<any>(
    open ? () => api.getSessionCommitFiles(sessionId, commit.sha) : null,
    open ? `${sessionId}:${commit.sha}` : '',
  );
  return (
    <View>
      <Row
        testID={`drawer-code-commit-${commit.sha}`}
        label={`${open ? '▾' : '▸'} ${commit.shortSha || String(commit.sha).slice(0, 7)} ${commit.subject || ''}`}
        onPress={() => setOpen((v) => !v)}
      />
      {open && (
        <View style={styles.nested}>
          {files.error ? <Text style={styles.hint}>{files.error}</Text> : null}
          {(files.data?.files ?? []).map((file: any) => (
            <Row
              key={file.path}
              testID={`drawer-code-commit-file-${file.path}`}
              label={file.path}
              mono
              detail={STATUS_LETTER[file.status] || ''}
              onPress={() => onOpen(commit.sha, file.path)}
            />
          ))}
        </View>
      )}
    </View>
  );
}

function FolderRows({
  sessionId,
  path,
  depth,
  onOpen,
}: {
  sessionId: string;
  path: string;
  depth: number;
  onOpen(path: string): void;
}) {
  const folder = useLoad<any>(() => api.getSessionFolder(sessionId, path), `${sessionId}:${path}`);
  const [openDirs, setOpenDirs] = useState<Record<string, boolean>>({});
  if (folder.error) return <Text style={styles.hint}>{folder.error}</Text>;
  if (!folder.data) return <Text style={styles.hint}>Loading…</Text>;
  return (
    <View style={depth > 0 ? styles.nested : undefined}>
      {(folder.data.entries ?? []).map((entry: any) => (
        <View key={entry.path}>
          <Row
            testID={`drawer-code-file-${entry.path}`}
            label={
              entry.directory ? `${openDirs[entry.path] ? '▾' : '▸'} ${entry.name}` : entry.name
            }
            mono={!entry.directory}
            onPress={() =>
              entry.directory
                ? setOpenDirs((prev) => ({ ...prev, [entry.path]: !prev[entry.path] }))
                : onOpen(entry.path)
            }
          />
          {entry.directory && openDirs[entry.path] ? (
            <FolderRows sessionId={sessionId} path={entry.path} depth={depth + 1} onOpen={onOpen} />
          ) : null}
        </View>
      ))}
    </View>
  );
}

/**
 * Code tab: the session's Changes, Commits and All files, as on the web. A
 * change opens on the Code screen; a commit's file or any other file opens on
 * its own screen. No session yet: say where to pick one.
 */
export function DrawerCodePanel({
  navigation,
  project,
  session,
}: {
  navigation: any;
  project: any;
  session: { id: string; name?: string | null } | null;
}) {
  const [sections, setSections] = useState({ changes: true, commits: true, files: false });
  const sessionId = session?.id ?? '';
  const changes = useLoad<any>(
    sessionId ? () => api.getSessionChanges(sessionId) : null,
    sessionId,
  );
  const workingTree = changes.data?.diffBase === 'working-tree';
  const commits = useLoad<any>(
    sessionId && sections.commits && changes.data && !workingTree
      ? () => api.getSessionCommits(sessionId)
      : null,
    sessionId && sections.commits && changes.data && !workingTree ? sessionId : '',
  );
  const go = useCallback(
    (screen: string, params: Record<string, unknown>) => {
      navigation.navigate(screen, params);
      navigation.closeDrawer();
    },
    [navigation],
  );
  if (!session) {
    return (
      <View style={styles.panel} testID="drawer-code-pick">
        <Text style={styles.label}>CODE</Text>
        <Text style={styles.hint}>Pick a session on the Code screen to see its changes.</Text>
      </View>
    );
  }
  const base = sessionChangesParams(session, project);
  const openFile = (path: string, commitSha?: string) =>
    go('SessionFile', {
      sessionId,
      path,
      projectId: project?.id ?? null,
      sessionName: session.name || '',
      ...(commitSha ? { commitSha } : {}),
    });
  const toggle = (id: keyof typeof sections) => setSections((s) => ({ ...s, [id]: !s[id] }));
  const files: any[] = changes.data?.files ?? [];
  return (
    <View style={styles.panel} testID="drawer-code-panel">
      <Text style={styles.title} numberOfLines={1}>
        {session.name || 'Session'}
      </Text>
      <Row
        testID="drawer-code-switch"
        label="Pick another session"
        onPress={() => go('SessionChanges', { projectId: project?.id ?? null })}
      />
      <Section
        id="changes"
        title="CHANGES"
        open={sections.changes}
        onToggle={() => toggle('changes')}
        badge={files.length ? String(files.length) : undefined}
      >
        {changes.error ? <Text style={styles.hint}>{changes.error}</Text> : null}
        {changes.data && files.length === 0 ? (
          <Text style={styles.hint}>No changes yet.</Text>
        ) : null}
        {files.map((file: any) => (
          <Row
            key={file.path}
            testID={`drawer-code-change-${file.path}`}
            label={file.path}
            mono
            detail={`${STATUS_LETTER[file.status] || ''} +${file.additions ?? 0} −${file.deletions ?? 0}`}
            onPress={() => go('SessionChanges', { ...base, focusPath: file.path })}
          />
        ))}
      </Section>
      {!workingTree && (
        <Section
          id="commits"
          title="COMMITS"
          open={sections.commits}
          onToggle={() => toggle('commits')}
          badge={commits.data?.commits?.length ? String(commits.data.commits.length) : undefined}
        >
          {commits.error ? <Text style={styles.hint}>{commits.error}</Text> : null}
          {(commits.data?.commits ?? []).map((commit: any) => (
            <CommitRow
              key={commit.sha}
              sessionId={sessionId}
              commit={commit}
              onOpen={(sha, path) => openFile(path, sha)}
            />
          ))}
        </Section>
      )}
      <Section id="files" title="ALL FILES" open={sections.files} onToggle={() => toggle('files')}>
        <FolderRows sessionId={sessionId} path="" depth={0} onOpen={(path) => openFile(path)} />
      </Section>
    </View>
  );
}

const styles = StyleSheet.create({
  panel: { paddingVertical: 8 },
  label: {
    fontSize: 10,
    fontWeight: '600',
    color: colors.gray500,
    letterSpacing: 1,
    marginTop: 8,
    marginBottom: 8,
    paddingHorizontal: 8,
  },
  sectionHeader: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  badge: { fontSize: 11, color: colors.gray500, paddingHorizontal: 8 },
  title: { fontSize: 14, color: colors.white, paddingHorizontal: 8, marginBottom: 8 },
  hint: { fontSize: 13, color: colors.gray400, paddingHorizontal: 8, paddingVertical: 4 },
  search: {
    marginHorizontal: 8,
    marginBottom: 4,
    paddingHorizontal: 10,
    paddingVertical: 8,
    borderRadius: 8,
    backgroundColor: colors.gray800,
    color: colors.white,
    fontSize: 14,
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderRadius: 8,
  },
  rowActive: { backgroundColor: colors.gray800 },
  rowText: { flex: 1, fontSize: 14, color: colors.gray300 },
  mono: { fontSize: 12 },
  detail: { fontSize: 11, color: colors.gray500 },
  dot: { width: 8, height: 8, borderRadius: 4 },
  nested: { paddingLeft: 12 },
});
