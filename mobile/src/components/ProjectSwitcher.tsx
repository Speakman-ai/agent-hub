import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Modal,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import { api } from '../utils/api';
import { getApiBaseUrl } from '../utils/config';
import { colors } from '../theme/colors';
import {
  EMPTY_PROJECT_GROUPS,
  UNGROUPED_LABEL,
  groupProjectsByLabel,
  moveProjectInSection,
  hubHost,
  normalizeProjectGroups,
  renameGroupRequests,
  createProjectGroupsWriter,
  type ProjectGroupsRequest,
  type ProjectGroupsWire,
} from '@shared/utils/projectSwitcher';

export interface MobileSwitcherProject {
  id: string;
  name: string;
}

export type MobileGroupEdit = {
  projectId: string;
  kind: 'set' | 'rename';
  from: string | null;
  value: string;
};

export interface ProjectSwitcherContentProps {
  projects: MobileSwitcherProject[];
  groups: ProjectGroupsWire;
  query: string;
  onQueryChange: (q: string) => void;
  activeProjectId: string | null;
  hubLabel: string;
  edit: MobileGroupEdit | null;
  onSelect: (projectId: string) => void;
  onStartEdit: (edit: MobileGroupEdit) => void;
  onEditChange: (value: string) => void;
  onSaveEdit: () => void;
  onClearGroup: (projectId: string) => void;
  onAddProject?: () => void;
  /** Saves a new project order (every project id); adds up / down to each row. */
  onReorder?: (projectIds: string[]) => void;
}

/** The switcher list: search, the person's groups with Ungrouped last, row actions. */
export function ProjectSwitcherContent({
  projects,
  groups,
  query,
  onQueryChange,
  activeProjectId,
  hubLabel,
  edit,
  onSelect,
  onStartEdit,
  onEditChange,
  onSaveEdit,
  onClearGroup,
  onAddProject,
  onReorder,
}: ProjectSwitcherContentProps) {
  const sections = groupProjectsByLabel(projects, groups, query);
  const hasLabels = sections.some((s) => s.label !== null);
  // Reorder against the unfiltered sections so a search cannot hide a neighbour.
  const reorderTo = (projectId: string, direction: -1 | 1) => {
    if (!onReorder) return null;
    const section = groupProjectsByLabel(projects, groups).find((s) =>
      s.projects.some((p) => p.id === projectId),
    );
    return moveProjectInSection(
      projects.map((p) => p.id),
      section?.projects.map((p) => p.id) ?? [],
      projectId,
      direction,
    );
  };
  return (
    <View style={styles.sheet}>
      <TextInput
        testID="project-switcher-search"
        value={query}
        onChangeText={onQueryChange}
        placeholder="Search projects"
        placeholderTextColor={colors.gray500}
        style={styles.search}
        autoCorrect={false}
        autoCapitalize="none"
      />
      <ScrollView style={styles.list} keyboardShouldPersistTaps="handled">
        {projects.length === 0 ? (
          <Text testID="project-switcher-empty" style={styles.empty}>
            No projects yet.
          </Text>
        ) : sections.length === 0 ? (
          <Text testID="project-switcher-no-match" style={styles.empty}>
            No projects match.
          </Text>
        ) : (
          sections.map((section) => (
            <View
              key={section.label ?? '__ungrouped__'}
              testID={`project-switcher-group-${section.label ?? 'ungrouped'}`}
            >
              {hasLabels && (
                <Text style={styles.groupHeader}>{section.label ?? UNGROUPED_LABEL}</Text>
              )}
              {section.projects.map((project) => {
                const label = groups.projects[project.id] ?? null;
                const editing = edit?.projectId === project.id ? edit : null;
                const active = project.id === activeProjectId;
                return (
                  <View key={project.id} testID={`project-switcher-row-${project.id}`}>
                    <View style={styles.row}>
                      <TouchableOpacity
                        testID={`project-switcher-option-${project.id}`}
                        style={[styles.rowMain, active && styles.rowActive]}
                        onPress={() => onSelect(project.id)}
                        accessibilityRole="button"
                        accessibilityState={{ selected: active }}
                      >
                        <Text style={styles.rowName} numberOfLines={1}>
                          {project.name}
                        </Text>
                        <Text style={styles.rowPlace} numberOfLines={1}>
                          {hubLabel}
                        </Text>
                      </TouchableOpacity>
                      {([-1, 1] as const).map((direction) => {
                        const next = reorderTo(project.id, direction);
                        if (!next || !onReorder) return null;
                        const word = direction < 0 ? 'up' : 'down';
                        return (
                          <TouchableOpacity
                            key={word}
                            testID={`project-switcher-move-${word}-${project.id}`}
                            style={styles.rowAction}
                            accessibilityRole="button"
                            accessibilityLabel={`Move ${project.name} ${word}`}
                            onPress={() => onReorder(next)}
                          >
                            <Text style={styles.rowActionText}>
                              {direction < 0 ? '\u2191' : '\u2193'}
                            </Text>
                          </TouchableOpacity>
                        );
                      })}
                      <TouchableOpacity
                        testID={`project-switcher-set-group-${project.id}`}
                        style={styles.rowAction}
                        accessibilityLabel={`Group for ${project.name}`}
                        onPress={() =>
                          onStartEdit({
                            projectId: project.id,
                            kind: 'set',
                            from: label,
                            value: label ?? '',
                          })
                        }
                      >
                        <Text style={styles.rowActionText}>{label ? 'Move' : 'Group'}</Text>
                      </TouchableOpacity>
                    </View>
                    {editing && (
                      <View style={styles.editRow}>
                        <TextInput
                          testID="project-switcher-group-input"
                          value={editing.value}
                          onChangeText={onEditChange}
                          placeholder="Group name"
                          placeholderTextColor={colors.gray500}
                          style={styles.editInput}
                          autoFocus
                          onSubmitEditing={onSaveEdit}
                        />
                        <TouchableOpacity
                          testID="project-switcher-group-save"
                          style={styles.saveButton}
                          onPress={onSaveEdit}
                        >
                          <Text style={styles.saveText}>Save</Text>
                        </TouchableOpacity>
                        {editing.from && editing.kind === 'set' && (
                          <>
                            <TouchableOpacity
                              testID="project-switcher-rename-group"
                              style={styles.secondaryButton}
                              onPress={() =>
                                onStartEdit({
                                  projectId: project.id,
                                  kind: 'rename',
                                  from: editing.from,
                                  value: editing.from ?? '',
                                })
                              }
                            >
                              <Text style={styles.secondaryText}>Rename group</Text>
                            </TouchableOpacity>
                            <TouchableOpacity
                              testID="project-switcher-clear-group"
                              style={styles.secondaryButton}
                              onPress={() => onClearGroup(project.id)}
                            >
                              <Text style={styles.secondaryText}>Remove</Text>
                            </TouchableOpacity>
                          </>
                        )}
                      </View>
                    )}
                  </View>
                );
              })}
            </View>
          ))
        )}
      </ScrollView>
      {onAddProject && (
        <TouchableOpacity testID="project-switcher-add" style={styles.add} onPress={onAddProject}>
          <Text style={styles.addText}>+ Add project</Text>
        </TouchableOpacity>
      )}
    </View>
  );
}

/**
 * Drawer project switcher: same grouping and search as web and desktop.
 * Choosing a project only reports it; the drawer switches in place.
 */
export default function ProjectSwitcher({
  projects,
  activeProjectId,
  onSelect,
  onAddProject,
  onReorder,
}: {
  projects: MobileSwitcherProject[];
  activeProjectId: string | null;
  onSelect: (projectId: string) => void;
  onAddProject?: () => void;
  onReorder?: (projectIds: string[]) => void;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [groups, setGroups] = useState<ProjectGroupsWire>(EMPTY_PROJECT_GROUPS);
  const [edit, setEdit] = useState<MobileGroupEdit | null>(null);
  const [error, setError] = useState<string | null>(null);
  const requestRef = useRef(0);
  const hubLabel = hubHost(getApiBaseUrl()) || 'Hub';

  // One queue for every group edit (see createProjectGroupsWriter).
  const groupsRef = useRef<ProjectGroupsWire>(EMPTY_PROJECT_GROUPS);
  const writerRef = useRef<ReturnType<typeof createProjectGroupsWriter> | null>(null);
  if (!writerRef.current) {
    writerRef.current = createProjectGroupsWriter({
      put: (body) => api.putMyProjectGroups(body),
      getGroups: () => groupsRef.current,
      reload: () => api.getMyProjectGroups(),
      onSaved: (next) => {
        groupsRef.current = next;
        setGroups(next);
      },
      onError: (err) => setError(err instanceof Error ? err.message : 'Could not save the group'),
    });
  }
  const writer = writerRef.current;

  const loadGroups = useCallback(async () => {
    const ticket = ++requestRef.current;
    const writes = writer.version();
    try {
      const next = normalizeProjectGroups(await api.getMyProjectGroups());
      // A read that overlapped an edit may predate it; the edit's answer wins.
      if (ticket !== requestRef.current || writer.pending() || writer.version() !== writes) return;
      groupsRef.current = next;
      setGroups(next);
    } catch {
      // Without labels every project shows as Ungrouped.
    }
  }, [writer]);

  useEffect(() => {
    if (open) void loadGroups();
  }, [open, loadGroups]);

  const close = () => {
    setOpen(false);
    setQuery('');
    setEdit(null);
    setError(null);
  };

  const apply = (build: (current: ProjectGroupsWire) => ProjectGroupsRequest[]) => {
    setError(null);
    return writer.run(build);
  };

  const saveEdit = () => {
    if (!edit) return;
    const value = edit.value.trim();
    setEdit(null);
    const { projectId, from } = edit;
    if (edit.kind === 'set') {
      if (value) void apply(() => [{ projectId, label: value }]);
    } else if (from) {
      void apply((current) => renameGroupRequests(current, from, value));
    }
  };

  const active = useMemo(
    () => projects.find((p) => p.id === activeProjectId) ?? null,
    [projects, activeProjectId],
  );

  return (
    <>
      <TouchableOpacity
        testID="drawer-project-switcher"
        style={styles.trigger}
        onPress={() => setOpen(true)}
        accessibilityRole="button"
        accessibilityLabel="Switch project"
      >
        <Text style={styles.triggerName} numberOfLines={1}>
          {active ? active.name : 'Choose a project'}
        </Text>
        <Text style={styles.triggerPlace} numberOfLines={1}>
          {hubLabel}
        </Text>
      </TouchableOpacity>
      <Modal visible={open} transparent animationType="fade" onRequestClose={close}>
        <TouchableOpacity style={styles.backdrop} activeOpacity={1} onPress={close}>
          <TouchableOpacity activeOpacity={1} onPress={() => undefined}>
            {error ? <Text style={styles.error}>{error}</Text> : null}
            <ProjectSwitcherContent
              projects={projects}
              groups={groups}
              query={query}
              onQueryChange={setQuery}
              activeProjectId={activeProjectId}
              hubLabel={hubLabel}
              edit={edit}
              onSelect={(id) => {
                close();
                onSelect(id);
              }}
              onReorder={onReorder}
              onStartEdit={setEdit}
              onEditChange={(value) => setEdit((e) => (e ? { ...e, value } : e))}
              onSaveEdit={saveEdit}
              onClearGroup={(projectId) => {
                setEdit(null);
                void apply(() => [{ projectId, label: null }]);
              }}
              onAddProject={
                onAddProject
                  ? () => {
                      close();
                      onAddProject();
                    }
                  : undefined
              }
            />
          </TouchableOpacity>
        </TouchableOpacity>
      </Modal>
    </>
  );
}

const styles = StyleSheet.create({
  trigger: {
    marginHorizontal: 12,
    marginBottom: 8,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: colors.gray700,
    backgroundColor: colors.gray800,
  },
  triggerName: { color: colors.white, fontSize: 15, fontWeight: '600' },
  triggerPlace: { color: colors.gray500, fontSize: 11, marginTop: 2 },
  backdrop: {
    flex: 1,
    backgroundColor: colors.black60,
    justifyContent: 'center',
    padding: 16,
  },
  sheet: {
    backgroundColor: colors.gray900,
    borderRadius: 14,
    borderWidth: 1,
    borderColor: colors.gray700,
    maxHeight: 520,
    overflow: 'hidden',
  },
  search: {
    color: colors.white,
    fontSize: 14,
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderBottomWidth: 1,
    borderBottomColor: colors.gray700,
  },
  list: { flexGrow: 0 },
  empty: { color: colors.gray400, fontSize: 13, padding: 14 },
  groupHeader: {
    color: colors.gray500,
    fontSize: 11,
    fontWeight: '600',
    textTransform: 'uppercase',
    paddingHorizontal: 14,
    paddingTop: 10,
    paddingBottom: 4,
  },
  row: { flexDirection: 'row', alignItems: 'center' },
  rowMain: { flex: 1, paddingHorizontal: 14, paddingVertical: 8 },
  rowActive: { backgroundColor: colors.gray800 },
  rowName: { color: colors.gray200, fontSize: 14 },
  rowPlace: { color: colors.gray500, fontSize: 11, marginTop: 1 },
  rowAction: { paddingHorizontal: 12, paddingVertical: 8 },
  rowActionText: { color: colors.blue400, fontSize: 12 },
  editRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 14,
    paddingBottom: 8,
  },
  editInput: {
    flex: 1,
    minWidth: 120,
    color: colors.white,
    borderWidth: 1,
    borderColor: colors.gray600,
    borderRadius: 8,
    paddingHorizontal: 8,
    paddingVertical: 6,
    fontSize: 13,
  },
  saveButton: {
    backgroundColor: colors.blue600,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  saveText: { color: colors.white, fontSize: 12 },
  secondaryButton: {
    borderWidth: 1,
    borderColor: colors.gray600,
    borderRadius: 8,
    paddingHorizontal: 8,
    paddingVertical: 5,
  },
  secondaryText: { color: colors.gray300, fontSize: 12 },
  add: { borderTopWidth: 1, borderTopColor: colors.gray700, padding: 12 },
  addText: { color: colors.gray300, fontSize: 13 },
  error: { color: colors.red400, fontSize: 12, marginBottom: 6 },
});
