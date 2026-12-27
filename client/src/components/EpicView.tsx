import ProjectIcon from './ProjectIcon';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowLeft, LayoutGrid, List, MessagesSquare, Plus, Search, Trash2 } from 'lucide-react';
import { api } from '../utils/api';
import {
  autonomousFormFromRow,
  epicFormToCreateBody,
  epicFormToUpdateBody,
  EPIC_STATE_LABELS,
  phaseFormToUpdateBody,
} from '../utils/epics';
import {
  applyEpicListFilters,
  collectDistinctEpicLabels,
  createDefaultEpicListFilters,
  type EpicListFilters,
} from '../utils/epicListFilters';
import { labelsFieldFromInput } from '../utils/epics';
import { maybePromptAssignLeadToEpicCards } from '../utils/epicLeadUserCards';
import EpicDetailsPanel, { EMPTY_EPIC_FORM } from './EpicDetailsPanel';
import FeatureBranchPanel from './FeatureBranchPanel';
import EpicPullsSection from './EpicPullsSection';
import EpicRunTargetSection from './EpicRunTargetSection';
import EpicCreateDialog from './epic-scope/EpicCreateDialog';
import EpicManageListView from './epic-scope/EpicManageListView';
import EpicBoardView from './epic-scope/EpicBoardView';
import {
  readEpicListViewMode,
  writeEpicListViewMode,
  type EpicListViewMode,
} from '../utils/epicListViewMode';
import EpicLeadUserField from './EpicLeadUserField';
import KanbanUserFilterChips from './KanbanUserFilterChips';
import EpicScopeWorkbench from './epic-scope/EpicScopeWorkbench';
import { useEpicTicketStart } from '../hooks/useEpicTicketStart';
import { specProgress, ticketsForEpic } from '../utils/epicScopeStats';
import type { AssignableUser } from '../utils/kanbanUserFilter';
import KanbanCardDetailModal from './kanban/KanbanCardDetailModal';
import LinkedTodosPanel from './kanban/LinkedTodosPanel';
import LinkedQaPlansPanel from './kanban/LinkedQaPlansPanel';
import { useProjectQaPlans } from '../hooks/useProjectQaPlans';
import { useKanbanCardDetail } from '../hooks/useKanbanCardDetail';

function SectionCard({ title, description, children, action }: any) {
  return (
    <section className="rounded-xl border border-white/[0.08] bg-white/[0.02] overflow-hidden">
      <div className="flex items-start justify-between gap-3 px-5 py-4 border-b border-white/[0.06]">
        <div className="min-w-0">
          <h2 className="text-sm font-semibold text-gray-100">{title}</h2>
          {description ? <p className="text-xs text-gray-500 mt-0.5">{description}</p> : null}
        </div>
        {action}
      </div>
      <div className="px-5 py-5">{children}</div>
    </section>
  );
}

/**
 * Dedicated epic management screen.
 */
export default function EpicView({
  projectId,
  epicId,
  project,
  refreshKey,
  agents = [],
  onBackToBoard,
  onOpenEpic,
  onOpenEpicsList,
  onNavigateToSession,
  onOpenPull,
  onOpenQaPlan,
}: any) {
  const qaPlans = useProjectQaPlans(projectId);
  const [columns, setColumns] = useState<any[]>([]);
  const [cards, setCards] = useState<any[]>([]);
  const [epics, setEpics] = useState<any[]>([]);
  const [cardTemplates, setCardTemplates] = useState<any[]>([]);
  const [phases, setPhases] = useState<any[]>([]);
  const [specItems, setSpecItems] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<any>(null);
  const [modelConfig, setModelConfig] = useState<any>(null);

  const [detailsForm, setDetailsForm] = useState({ ...EMPTY_EPIC_FORM });
  const [branchForm, setBranchForm] = useState({ name: '', pr_base_branch: '' });
  const [epicSaveState, setEpicSaveState] = useState<'idle' | 'saving' | 'saved' | 'error'>('idle');
  const [deletingEpic, setDeletingEpic] = useState(false);
  const detailsFormRef = useRef({ ...EMPTY_EPIC_FORM });
  const branchFormRef = useRef({ name: '', pr_base_branch: '' });
  const savedEpicRef = useRef<any>(null);
  const savedLeadByEpicRef = useRef<Record<string, string | null>>({});
  const epicSaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const epicSaveQueueRef = useRef(Promise.resolve());
  const epicSavePendingRef = useRef(false);
  const epicSaveBusyRef = useRef(false);
  const epicSaveRevisionRef = useRef(0);
  const activeEpicIdRef = useRef<string | null>(null);
  const epicSavedStatusTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [creatingEpic, setCreatingEpic] = useState(false);
  const [scopingEpic, setScopingEpic] = useState(false);
  const [newEpicForm, setNewEpicForm] = useState({ ...EMPTY_EPIC_FORM });
  const [createDialogOpen, setCreateDialogOpen] = useState(false);
  const [createDialogIntent, setCreateDialogIntent] = useState<'create' | 'scope'>('create');
  const [pendingScopeEpicId, setPendingScopeEpicId] = useState<string | null>(null);
  const [createError, setCreateError] = useState<string | null>(null);
  const [listFilters, setListFilters] = useState<EpicListFilters>(() =>
    createDefaultEpicListFilters(),
  );
  const [deletingEpicId, setDeletingEpicId] = useState<string | null>(null);
  const [assignableUsers, setAssignableUsers] = useState<AssignableUser[]>([]);
  const [viewMode, setViewMode] = useState<EpicListViewMode>(() => readEpicListViewMode());

  const changeViewMode = useCallback((mode: EpicListViewMode) => {
    setViewMode(mode);
    writeEpicListViewMode(mode);
  }, []);

  const [addingTicketPhaseId, setAddingTicketPhaseId] = useState<string | null>(null);
  const [creatingPhase, setCreatingPhase] = useState(false);
  const [phaseSavingId, setPhaseSavingId] = useState<any>(null);
  const [phaseForms, setPhaseForms] = useState<Record<string, any>>({});
  const phaseFormsRef = useRef<Record<string, any>>({});
  const phaseSaveQueuesRef = useRef<Record<string, Promise<void>>>({});
  const [specSavingId, setSpecSavingId] = useState<any>(null);
  const [phaseRunError, setPhaseRunError] = useState<string | null>(null);
  const [pausingPlanning, setPausingPlanning] = useState(false);
  const [phaseStoppingId, setPhaseStoppingId] = useState<string | null>(null);
  const [assigningTicketId, setAssigningTicketId] = useState<string | null>(null);

  const epic = epicId ? epics.find((e: any) => e.id === epicId) : null;

  // The full board can be many megabytes and every kanban_update event asks for
  // it again. Each project has at most one fetch in flight; requests that arrive
  // while it runs (including navigating away and back) collapse into a single
  // trailing fetch on that entry, so board events cannot stack overlapping
  // downloads until they all time out.
  type BoardFetch = { promise: Promise<any[] | undefined>; rerun: boolean };
  const boardFetchesRef = useRef<Map<string, BoardFetch>>(new Map());
  // Every request gets an increasing number. A response is applied only if it is
  // for the project on screen and newer than the last one applied, so a late
  // reply can never overwrite fresher data.
  const requestSeqRef = useRef(0);
  const appliedSeqRef = useRef(0);
  const currentProjectIdRef = useRef(projectId);
  currentProjectIdRef.current = projectId;
  const loadedProjectIdRef = useRef<string | null>(null);

  const fetchBoard = useCallback(async () => {
    if (!projectId) return undefined;
    const fetches = boardFetchesRef.current;
    const pending = fetches.get(projectId);
    if (pending) {
      pending.rerun = true;
      return pending.promise;
    }

    const loadOnce = async (): Promise<any[] | undefined> => {
      const seq = ++requestSeqRef.current;
      const isCurrent = () =>
        currentProjectIdRef.current === projectId && seq > appliedSeqRef.current;
      try {
        const data = await api.getBoard(projectId, { limit: 'all' });
        if (!isCurrent()) return undefined;
        appliedSeqRef.current = seq;
        setColumns(data.columns || []);
        setCards(data.cards || []);
        setEpics(data.epics || []);
        setCardTemplates(data.cardTemplates || []);
        setPhases(data.phases || []);
        setSpecItems(data.specItems || []);
        setAssignableUsers(data.assignableUsers || []);
        setError(null);
        loadedProjectIdRef.current = projectId;
        setLoading(false);
        return data.cards || [];
      } catch (err: any) {
        if (!isCurrent()) return undefined;
        // A failed background refresh keeps the page that is already showing;
        // only a failed first load has nothing to show but the error.
        if (loadedProjectIdRef.current === projectId) {
          console.warn('Epic board refresh failed:', err?.message || err);
        } else {
          setError(err.message);
        }
        setLoading(false);
        return undefined;
      }
    };

    const entry: BoardFetch = { rerun: false, promise: Promise.resolve(undefined) };
    entry.promise = (async () => {
      let result: any[] | undefined;
      do {
        entry.rerun = false;
        result = await loadOnce();
      } while (entry.rerun && currentProjectIdRef.current === projectId);
      return result;
    })().finally(() => {
      if (fetches.get(projectId) === entry) fetches.delete(projectId);
    });
    fetches.set(projectId, entry);
    return entry.promise;
  }, [projectId]);

  const ticketStart = useEpicTicketStart({
    projectId,
    onChanged: fetchBoard,
    onError: setPhaseRunError,
    onNavigateToSession,
  });

  const cardDetail = useKanbanCardDetail({
    projectId,
    agents,
    epics,
    cards,
    columns,
    modelConfig,
    cardTemplates,
    onRefresh: fetchBoard,
    onNavigateToSession,
  });

  useEffect(() => {
    if (typeof api.getModelConfig !== 'function') return;
    api
      .getModelConfig()
      .then(setModelConfig)
      .catch(() => setModelConfig(null));
  }, []);

  useEffect(() => {
    setLoading(true);
    fetchBoard();
  }, [fetchBoard, projectId]);

  const epicRowId = epic?.id;
  const epicRowName = epic?.name;
  const epicRowDescription = epic?.description;
  const epicRowLabels = epic?.labels;
  const epicRowAssignedUserId = epic?.assigned_user_id;
  const epicRowColor = epic?.color;
  const epicRowPrBaseBranch = epic?.pr_base_branch;

  const isFirstRefresh = useRef(true);
  useEffect(() => {
    if (isFirstRefresh.current) {
      isFirstRefresh.current = false;
      return;
    }
    if (!projectId) return;
    fetchBoard();
  }, [refreshKey, projectId, fetchBoard]);

  useEffect(() => {
    if (!epicRowId) {
      const emptyDetails = { ...EMPTY_EPIC_FORM };
      const emptyBranch = { name: '', pr_base_branch: '' };
      detailsFormRef.current = emptyDetails;
      branchFormRef.current = emptyBranch;
      savedEpicRef.current = null;
      activeEpicIdRef.current = null;
      setDetailsForm(emptyDetails);
      setBranchForm(emptyBranch);
      return;
    }
    const epicChanged = activeEpicIdRef.current !== epicRowId;
    if (epicChanged) {
      // Switching epics tears down the debounce timer. Persist the outgoing
      // epic's pending edit first (using its still-current snapshots) so an
      // edit made inside the 500ms window is not silently dropped. Skip the
      // lead-assignment prompt here — surfacing a modal mid-navigation is
      // jarring; the field value is still saved.
      const outgoingEpicId = activeEpicIdRef.current;
      if (outgoingEpicId && epicSavePendingRef.current) {
        if (epicSaveTimerRef.current) {
          clearTimeout(epicSaveTimerRef.current);
          epicSaveTimerRef.current = null;
        }
        enqueueEpicSaveRef.current(
          outgoingEpicId,
          detailsFormRef.current,
          branchFormRef.current,
          savedEpicRef.current || { name: detailsFormRef.current.name },
          { promptLead: false },
        );
      }
      activeEpicIdRef.current = epicRowId;
      epicSaveRevisionRef.current += 1;
      epicSavePendingRef.current = false;
      epicSaveBusyRef.current = false;
      if (epicSaveTimerRef.current) clearTimeout(epicSaveTimerRef.current);
      epicSaveTimerRef.current = null;
      setEpicSaveState('idle');
    }
    // A kanban_update is broadcast for our own write. Do not let the resulting
    // board refresh replace a newer local keystroke while its debounced save is
    // still pending.
    if (!epicChanged && (epicSavePendingRef.current || epicSaveBusyRef.current)) return;
    savedEpicRef.current = epic;
    savedLeadByEpicRef.current[epicRowId] = epicRowAssignedUserId || null;
    const nextDetails = {
      name: epicRowName,
      description: epicRowDescription || '',
      labels: labelsFieldFromInput(epicRowLabels),
      assigned_user_id: epicRowAssignedUserId || '',
      color: epicRowColor || EMPTY_EPIC_FORM.color,
    };
    const nextBranch = {
      name: epicRowName,
      pr_base_branch: epicRowPrBaseBranch || '',
    };
    detailsFormRef.current = nextDetails;
    branchFormRef.current = nextBranch;
    setDetailsForm(nextDetails);
    setBranchForm(nextBranch);
  }, [
    epicRowId,
    epicRowName,
    epicRowDescription,
    epicRowLabels,
    epicRowAssignedUserId,
    epicRowColor,
    epicRowPrBaseBranch,
    epic,
  ]);

  const defaultColumnId = useMemo(() => {
    const backlog = columns.find((c: any) => c.name.toLowerCase() === 'backlog');
    const todo = columns.find((c: any) => c.name.toLowerCase() === 'to do');
    return backlog?.id || todo?.id || columns[0]?.id || null;
  }, [columns]);

  const epicTickets = useMemo(() => {
    if (!epicId) return [];
    return ticketsForEpic(cards, epicId, columns).sort((a: any, b: any) => {
      const colA = columns.find((c: any) => c.id === a.column_id);
      const colB = columns.find((c: any) => c.id === b.column_id);
      const posA = colA?.position ?? 0;
      const posB = colB?.position ?? 0;
      if (posA !== posB) return posA - posB;
      return (a.position ?? 0) - (b.position ?? 0);
    });
  }, [cards, columns, epicId]);

  const epicPhases = useMemo(() => {
    if (!epicId) return [];
    return phases
      .filter((p: any) => p.epic_id === epicId)
      .sort((a: any, b: any) => a.position - b.position);
  }, [phases, epicId]);

  useEffect(() => {
    if (!epicPhases.length) {
      phaseFormsRef.current = {};
      setPhaseForms({});
      return;
    }
    setPhaseForms((prev: any) => {
      const next = { ...prev };
      for (const phase of epicPhases) {
        if (!next[phase.id]) next[phase.id] = autonomousFormFromRow(phase);
      }
      phaseFormsRef.current = next;
      return next;
    });
  }, [epicPhases]);

  const filteredEpics = useMemo(
    () => applyEpicListFilters(epics, listFilters, cards, columns),
    [epics, listFilters, cards, columns],
  );

  // The board groups epics by lifecycle state across its own columns, so the
  // state dropdown is redundant there — force `state: 'all'` so every column
  // has something to show regardless of the list view's default filter.
  const boardEpics = useMemo(
    () => applyEpicListFilters(epics, { ...listFilters, state: 'all' }, cards, columns),
    [epics, listFilters, cards, columns],
  );

  const availableEpicLabels = useMemo(() => collectDistinctEpicLabels(epics), [epics]);

  const toggleEpicListLabel = (label: string) => {
    setListFilters((prev) => {
      const next = new Set(prev.selectedLabels);
      if (next.has(label)) next.delete(label);
      else next.add(label);
      return { ...prev, selectedLabels: next };
    });
  };

  const toggleEpicListUser = (userId: string) => {
    setListFilters((prev) => {
      const next = new Set(prev.selectedUserIds);
      if (next.has(userId)) next.delete(userId);
      else next.add(userId);
      return { ...prev, selectedUserIds: next };
    });
  };

  const closeCreateDialog = () => {
    if (creatingEpic || scopingEpic) return;
    setCreateDialogOpen(false);
    setCreateDialogIntent('create');
    setCreateError(null);
    setPendingScopeEpicId(null);
    setNewEpicForm({ ...EMPTY_EPIC_FORM });
  };

  const openCreateDialog = (intent: 'create' | 'scope' = 'create') => {
    setNewEpicForm({ ...EMPTY_EPIC_FORM });
    setCreateError(null);
    setCreateDialogIntent(intent);
    setPendingScopeEpicId(null);
    setCreateDialogOpen(true);
  };

  const handleCreateEpic = async () => {
    if (pendingScopeEpicId) {
      const epicId = pendingScopeEpicId;
      setPendingScopeEpicId(null);
      setNewEpicForm({ ...EMPTY_EPIC_FORM });
      setCreateDialogOpen(false);
      setCreateError(null);
      onOpenEpic(epicId);
      return;
    }
    if (!newEpicForm.name.trim() || creatingEpic || scopingEpic) return;
    setCreatingEpic(true);
    setCreateError(null);
    try {
      const created = await api.createEpic(projectId, epicFormToCreateBody(newEpicForm));
      setNewEpicForm({ ...EMPTY_EPIC_FORM });
      setCreateDialogOpen(false);
      await fetchBoard();
      if (created?.id) onOpenEpic(created.id);
    } catch (err: any) {
      console.error('Failed to create epic:', err);
      setCreateError(err?.message || 'Failed to create epic');
    } finally {
      setCreatingEpic(false);
    }
  };

  // Persist a specific epic from captured snapshots. Kept independent of the
  // live `epic`/refs so teardown paths (epic switch, unmount) can flush the
  // *outgoing* edit even after the visible refs have advanced to a new epic.
  const enqueueEpicSave = useCallback(
    (
      targetEpicId: string,
      detailsSnapshot: any,
      branchSnapshot: any,
      savedEpic: any,
      options: { promptLead?: boolean } = {},
    ) => {
      const { promptLead = true } = options;
      const revision = epicSaveRevisionRef.current;
      const nextLeadUserId = detailsSnapshot.assigned_user_id || null;
      const payload = epicFormToUpdateBody({
        ...detailsSnapshot,
        // A temporarily empty name is a valid editing state but not a valid
        // server value. Other settings should still autosave while the name
        // field waits for a valid value.
        name: detailsSnapshot.name.trim() || savedEpic.name,
        ...autonomousFormFromRow(savedEpic),
        pr_base_branch: branchSnapshot.pr_base_branch,
      });

      epicSavePendingRef.current = false;
      epicSaveBusyRef.current = true;
      setEpicSaveState('saving');
      if (epicSavedStatusTimerRef.current) clearTimeout(epicSavedStatusTimerRef.current);
      epicSaveQueueRef.current = epicSaveQueueRef.current
        .catch(() => undefined)
        .then(async () => {
          const previousLeadUserId = savedLeadByEpicRef.current[targetEpicId] ?? null;
          const updated = await api.updateEpic(projectId, targetEpicId, payload);
          savedLeadByEpicRef.current[targetEpicId] = nextLeadUserId;
          if (activeEpicIdRef.current === targetEpicId) {
            savedEpicRef.current = { ...savedEpicRef.current, ...updated };
          }
          if (promptLead && previousLeadUserId !== nextLeadUserId) {
            await maybePromptAssignLeadToEpicCards({
              projectId,
              epicId: targetEpicId,
              previousUserId: previousLeadUserId,
              nextUserId: nextLeadUserId,
              cardCount: cards.filter((card: any) => card.epic_id === targetEpicId).length,
              assignableUsers,
            });
          }
          if (revision === epicSaveRevisionRef.current && !epicSavePendingRef.current) {
            epicSaveBusyRef.current = false;
            setEpics((rows) =>
              rows.map((row) => (row.id === targetEpicId ? { ...row, ...updated } : row)),
            );
            setEpicSaveState('saved');
            epicSavedStatusTimerRef.current = setTimeout(() => setEpicSaveState('idle'), 1600);
          }
        })
        .catch((err: any) => {
          console.error('Failed to autosave epic:', err);
          if (revision === epicSaveRevisionRef.current && !epicSavePendingRef.current) {
            epicSaveBusyRef.current = false;
            setEpicSaveState('error');
          }
        });
    },
    [assignableUsers, cards, projectId],
  );

  const flushEpicSave = useCallback(() => {
    if (epicSaveTimerRef.current) {
      clearTimeout(epicSaveTimerRef.current);
      epicSaveTimerRef.current = null;
    }
    if (!epic || !epicSavePendingRef.current) return;
    enqueueEpicSave(
      epic.id,
      detailsFormRef.current,
      branchFormRef.current,
      savedEpicRef.current || epic,
    );
  }, [enqueueEpicSave, epic]);

  // Latest flush / enqueue, callable from teardown effects (unmount, epic
  // switch) without adding them to those effects' dependency arrays — which
  // would re-run the effects, and prematurely flush, on every keystroke.
  const flushEpicSaveRef = useRef(flushEpicSave);
  flushEpicSaveRef.current = flushEpicSave;
  const enqueueEpicSaveRef = useRef(enqueueEpicSave);
  enqueueEpicSaveRef.current = enqueueEpicSave;

  const scheduleEpicSave = useCallback(
    (immediate = false) => {
      if (!epic) return;
      epicSavePendingRef.current = true;
      epicSaveRevisionRef.current += 1;
      if (epicSaveTimerRef.current) clearTimeout(epicSaveTimerRef.current);
      if (immediate) {
        // The form refs were written synchronously by the change handler, so
        // the snapshot is already current.
        flushEpicSave();
      } else {
        epicSaveTimerRef.current = setTimeout(flushEpicSave, 500);
      }
    },
    [epic, flushEpicSave],
  );

  const handleDetailsChange = (patch: any, options: { immediate?: boolean } = {}) => {
    const next = { ...detailsFormRef.current, ...patch };
    detailsFormRef.current = next;
    branchFormRef.current = { ...branchFormRef.current, name: next.name };
    setDetailsForm(next);
    setBranchForm((current) => ({ ...current, name: next.name }));
    scheduleEpicSave(!!options.immediate);
  };

  const handleBranchChange = (patch: any, options: { immediate?: boolean } = {}) => {
    const next = { ...branchFormRef.current, ...patch };
    branchFormRef.current = next;
    setBranchForm(next);
    scheduleEpicSave(!!options.immediate);
  };

  useEffect(
    () => () => {
      // Unmounting (e.g. navigating away) within the debounce window must not
      // drop a pending edit — there is no explicit Save button to recover it.
      flushEpicSaveRef.current();
      if (epicSaveTimerRef.current) clearTimeout(epicSaveTimerRef.current);
      if (epicSavedStatusTimerRef.current) clearTimeout(epicSavedStatusTimerRef.current);
    },
    [],
  );

  const handleDeleteEpic = async () => {
    if (!epic || deletingEpic) return;
    if (!window.confirm(`Delete epic "${epic.name}"? Cards will be unlinked.`)) return;
    setDeletingEpic(true);
    try {
      await api.deleteEpic(projectId, epic.id);
      onOpenEpicsList();
      await fetchBoard();
    } catch (err: any) {
      console.error('Failed to delete epic:', err);
    } finally {
      setDeletingEpic(false);
    }
  };

  const handleDeleteEpicFromList = async (target: any) => {
    if (!target?.id || deletingEpicId) return;
    if (!window.confirm(`Delete epic "${target.name}"? Cards will be unlinked.`)) return;
    setDeletingEpicId(target.id);
    try {
      await api.deleteEpic(projectId, target.id);
      await fetchBoard();
    } catch (err: any) {
      console.error('Failed to delete epic:', err);
    } finally {
      setDeletingEpicId(null);
    }
  };

  const handleAddPhaseByName = async (name: string) => {
    if (!epicId || !name.trim() || creatingPhase) return;
    setCreatingPhase(true);
    try {
      // No model stamp: the phase runs each agent's effective engine/model.
      await api.createPhase(projectId, { epicId, name: name.trim() });
      await fetchBoard();
    } catch (err: any) {
      console.error('Failed to create phase:', err);
    } finally {
      setCreatingPhase(false);
    }
  };

  const handleAddTicketToPhase = async (phaseId: string, title: string) => {
    if (!epicId || !title.trim() || !defaultColumnId || addingTicketPhaseId) return;
    setAddingTicketPhaseId(phaseId);
    try {
      await api.createCard(projectId, {
        title: title.trim(),
        priority: 'medium',
        columnId: defaultColumnId,
        epicId,
        phaseId,
        createdBy: 'user',
      });
      await fetchBoard();
    } catch (err: any) {
      console.error('Failed to create ticket:', err);
    } finally {
      setAddingTicketPhaseId(null);
    }
  };

  const handleAssignTicketToPhase = async (ticketId: string, phaseId: string) => {
    if (!phaseId || assigningTicketId) return;
    setAssigningTicketId(ticketId);
    setPhaseRunError(null);
    try {
      await api.updateCard(projectId, ticketId, { phaseId });
      await fetchBoard();
    } catch (err: any) {
      console.error('Failed to assign ticket to phase:', err);
      setPhaseRunError(err?.message || 'Failed to assign ticket to phase');
    } finally {
      setAssigningTicketId(null);
    }
  };

  const handleRunPhase = async (phaseId: string) => {
    const phase = epicPhases.find((p: any) => p.id === phaseId);
    const form = phaseForms[phaseId];
    if (!phase || !form?.autonomous) return;
    setPhaseRunError(null);
    try {
      await api.updatePhase(
        projectId,
        phaseId,
        phaseFormToUpdateBody({ ...form, name: phase.name }),
      );
      await api.runPhase(projectId, phaseId);
      await fetchBoard();
    } catch (err: any) {
      console.error('Failed to run phase:', err);
      setPhaseRunError(err?.message || 'Failed to run phase');
    }
  };

  const handlePausePlanning = async () => {
    if (!epic?.id || pausingPlanning) return;
    setPhaseRunError(null);
    setPausingPlanning(true);
    try {
      await api.pauseEpicForPlanning(projectId, epic.id);
      await fetchBoard();
    } catch (err: any) {
      console.error('Failed to pause epic:', err);
      setPhaseRunError(err?.message || 'Failed to pause epic');
    } finally {
      setPausingPlanning(false);
    }
  };

  const handleStopPhase = async (phaseId: string) => {
    if (phaseStoppingId) return;
    setPhaseRunError(null);
    setPhaseStoppingId(phaseId);
    try {
      await api.stopPhase(projectId, phaseId);
      await fetchBoard();
    } catch (err: any) {
      console.error('Failed to stop phase:', err);
      setPhaseRunError(err?.message || 'Failed to stop phase');
    } finally {
      setPhaseStoppingId(null);
    }
  };

  const handleReorderPhases = async (phaseIds: string[]) => {
    if (!epic?.id) return;
    setPhaseRunError(null);
    try {
      await api.reorderPhases(projectId, epic.id, { phaseIds });
      await fetchBoard();
    } catch (err: any) {
      console.error('Failed to reorder phases:', err);
      setPhaseRunError(err?.message || 'Failed to reorder phases');
    }
  };

  const handleAutoSortPhases = async () => {
    if (!epic?.id) return;
    setPhaseRunError(null);
    try {
      await api.reorderPhases(projectId, epic.id, { sortByDependencies: true });
      await fetchBoard();
    } catch (err: any) {
      console.error('Failed to auto-sort phases:', err);
      setPhaseRunError(
        err?.message === 'cycle'
          ? 'Cannot auto-order: phases have a circular blocker dependency.'
          : err?.message || 'Failed to auto-order phases',
      );
    }
  };

  const handlePhaseFormChange = (phaseId: string, patch: any) => {
    // Build the next form synchronously from the current render's state so the
    // persist payload below is always the FULL merged form, never the bare
    // patch. (Reading `merged` out of the functional updater closure was racy:
    // React may defer the updater, so the API write could have fired with only
    // `{ autonomous }` and reset description/interval/concurrency/model/send-it
    // to defaults.)
    const merged = { ...(phaseFormsRef.current[phaseId] || phaseForms[phaseId] || {}), ...patch };
    phaseFormsRef.current[phaseId] = merged;
    setPhaseForms((prev: any) => ({
      ...prev,
      [phaseId]: { ...(prev[phaseId] || {}), ...patch },
    }));
    const phase = epicPhases.find((p: any) => p.id === phaseId);
    if (phase) {
      setPhaseRunError(null);
      const previousSave = phaseSaveQueuesRef.current[phaseId] || Promise.resolve();
      const queuedSave = previousSave
        .catch(() => undefined)
        .then(async () => {
          await api.updatePhase(
            projectId,
            phaseId,
            phaseFormToUpdateBody({ ...merged, name: phase.name }),
          );
          await fetchBoard();
        })
        .catch((err: any) => {
          console.error('Failed to persist phase settings:', err);
          setPhaseRunError(err?.message || 'Failed to update phase settings');
        });
      phaseSaveQueuesRef.current[phaseId] = queuedSave;
    }
  };

  const epicSpecStats = useMemo(() => {
    if (!epicId) return null;
    return specProgress(specItems.filter((s: any) => s.epic_id === epicId));
  }, [specItems, epicId]);

  const handleSavePhaseAutonomous = async (phase: any, form: any) => {
    if (phaseSavingId) return;
    setPhaseSavingId(phase.id);
    try {
      await api.updatePhase(
        projectId,
        phase.id,
        phaseFormToUpdateBody({ ...form, name: phase.name }),
      );
      await fetchBoard();
    } catch (err: any) {
      console.error('Failed to save phase:', err);
    } finally {
      setPhaseSavingId(null);
    }
  };

  const handleAddSpecItem = async ({ tag, title }: { tag: string; title: string }) => {
    if (!epicId || specSavingId) return;
    setSpecSavingId('new');
    try {
      await api.createSpecItem(projectId, { epicId, tag, title });
      await fetchBoard();
    } catch (err: any) {
      console.error('Failed to create spec item:', err);
    } finally {
      setSpecSavingId(null);
    }
  };

  const handleUpdateSpecItem = async (specItemId: string, patch: any) => {
    if (specSavingId) return;
    setSpecSavingId(specItemId);
    try {
      await api.updateSpecItem(projectId, specItemId, patch);
      await fetchBoard();
    } catch (err: any) {
      console.error('Failed to update spec item:', err);
    } finally {
      setSpecSavingId(null);
    }
  };

  const handleCreateAndScopeEpic = async () => {
    if ((!pendingScopeEpicId && !newEpicForm.name.trim()) || creatingEpic || scopingEpic) return;
    // Hold BOTH busy flags across the whole create→scope sequence so a second
    // click can't slip in during the scoping leg and create a duplicate epic
    // or a duplicate scoping session.
    setCreatingEpic(true);
    setScopingEpic(true);
    setCreateError(null);
    let epicId = pendingScopeEpicId;
    try {
      if (!epicId) {
        const created = await api.createEpic(projectId, epicFormToCreateBody(newEpicForm));
        if (!created?.id) return;
        epicId = created.id;
        setPendingScopeEpicId(epicId);
        await fetchBoard();
      }
      const result = await api.scopeEpic(projectId, epicId);
      setPendingScopeEpicId(null);
      setNewEpicForm({ ...EMPTY_EPIC_FORM });
      setCreateDialogOpen(false);
      if (onNavigateToSession && result?.sessionId && result?.agentId) {
        onNavigateToSession(result.agentId, result.sessionId);
      } else {
        onOpenEpic(epicId);
      }
    } catch (err: any) {
      console.error('Failed to create and scope epic:', err);
      setCreateError(err?.message || 'Failed to create and scope epic');
      setCreateDialogOpen(true);
    } finally {
      setCreatingEpic(false);
      setScopingEpic(false);
    }
  };

  const handleScopeEpic = async () => {
    if (!epic || scopingEpic) return;
    setScopingEpic(true);
    try {
      const result = await api.scopeEpic(projectId, epic.id);
      if (onNavigateToSession && result?.sessionId && result?.agentId) {
        onNavigateToSession(result.agentId, result.sessionId);
      }
    } catch (err: any) {
      console.error('Failed to start scoping session:', err);
    } finally {
      setScopingEpic(false);
    }
  };

  const handleDecideForMe = async (specItemId: string) => {
    if (specSavingId) return;
    setSpecSavingId(specItemId);
    try {
      const result = await api.decideSpecForMe(projectId, specItemId);
      await fetchBoard();
      if (onNavigateToSession && result?.sessionId && result?.agentId) {
        onNavigateToSession(result.agentId, result.sessionId);
      }
    } catch (err: any) {
      console.error('Failed to start decide-for-me:', err);
    } finally {
      setSpecSavingId(null);
    }
  };

  if (loading) {
    return (
      <div className="code-pane-state flex-1 flex flex-col items-center justify-center gap-3 bg-gray-950 text-gray-500">
        <div className="code-pane-spinner h-8 w-8 rounded-full border-2 border-gray-700 border-t-indigo-500 animate-spin" />
        <p className="text-sm">Loading epics…</p>
      </div>
    );
  }

  if (error) {
    return (
      <div className="flex-1 flex items-center justify-center bg-gray-950 text-gray-400">
        <div className="code-pane-state text-center max-w-sm px-6" data-state="error">
          <p className="mb-1 text-base font-medium text-gray-200">Failed to load epics</p>
          <p className="text-sm text-gray-500">{error}</p>
        </div>
      </div>
    );
  }

  if (epicId && !epic) {
    return (
      <div className="code-pane-state flex-1 flex flex-col items-center justify-center gap-4 bg-gray-950 text-gray-400">
        <p>Epic not found.</p>
        <button
          type="button"
          onClick={onOpenEpicsList}
          className="px-4 py-2 text-sm text-gray-200 bg-white/[0.06] hover:bg-white/[0.1] rounded-lg"
        >
          Back to epics
        </button>
      </div>
    );
  }

  return (
    <div className="flex-1 flex flex-col bg-gray-950 min-h-0">
      <div className="flex items-center justify-between gap-3 px-5 py-3.5 border-b border-white/[0.06] bg-gray-950/90 backdrop-blur-sm">
        <div className="flex items-center gap-2 min-w-0">
          <button
            type="button"
            onClick={epicId ? onOpenEpicsList : onBackToBoard}
            className="flex items-center gap-1.5 h-9 px-2.5 rounded-lg text-xs font-medium text-gray-400 hover:text-gray-200 hover:bg-white/[0.06] transition-colors"
          >
            <ArrowLeft size={14} />
            {epicId ? 'All epics' : 'Board'}
          </button>
          {project && (
            <ProjectIcon project={project} className="w-2 h-2 rounded-full ring-2 ring-white/10" />
          )}
          <div className="min-w-0">
            <h1 className="text-base font-semibold text-gray-100 truncate">
              {epicId ? epic.name : 'Epics'}
            </h1>
            <p className="text-xs text-gray-500 truncate">
              {epicId
                ? epicSpecStats && epicSpecStats.total > 0
                  ? `${epicSpecStats.chosen}/${epicSpecStats.total} spec locked · ${epicTickets.length} ticket${epicTickets.length !== 1 ? 's' : ''}`
                  : `${epicTickets.length} ticket${epicTickets.length !== 1 ? 's' : ''} · ${epicPhases.length} phase${epicPhases.length !== 1 ? 's' : ''}`
                : `${epics.length} epic${epics.length !== 1 ? 's' : ''} · ${project?.name || 'Project'}`}
            </p>
          </div>
        </div>
        {epicId && epic ? (
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={handleScopeEpic}
              disabled={scopingEpic}
              data-testid="epic-scope-button"
              title="Open Epic mode for this epic in a new session, with planning on"
              className="inline-flex items-center gap-1.5 text-xs font-medium text-cyan-300 bg-cyan-500/10 hover:bg-cyan-500/20 disabled:opacity-50 px-2.5 py-1.5 rounded-lg transition-colors"
            >
              <MessagesSquare size={13} />
              {scopingEpic ? 'Opening…' : 'Epic mode'}
            </button>
            <span
              className="w-3 h-3 rounded-full ring-1 ring-white/10"
              style={{ backgroundColor: epic.color }}
            />
          </div>
        ) : null}
      </div>

      <div className="flex-1 overflow-y-auto">
        <div className={`mx-auto p-5 ${epicId ? 'max-w-[1400px]' : 'max-w-6xl'}`}>
          {!epicId ? (
            <div className="space-y-5">
              <div
                className="sticky top-0 z-10 -mx-5 px-5 py-3 border-b border-white/[0.06] bg-gray-950/95 backdrop-blur-sm space-y-3"
                data-testid="epic-list-toolbar"
              >
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() => openCreateDialog('create')}
                    disabled={creatingEpic || scopingEpic}
                    data-testid="epic-list-create-button"
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium bg-white/[0.06] hover:bg-white/[0.10] disabled:opacity-40 text-gray-200 rounded-lg transition-colors"
                  >
                    <Plus size={13} />
                    Create epic
                  </button>
                  <button
                    type="button"
                    onClick={() => openCreateDialog('scope')}
                    disabled={creatingEpic || scopingEpic}
                    data-testid="epic-list-create-scope-button"
                    title="Create the epic and open Epic mode with planning on"
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium bg-indigo-600 hover:bg-indigo-500 disabled:bg-indigo-600/40 text-white rounded-lg transition-colors"
                  >
                    <MessagesSquare size={13} />
                    Create in Epic mode
                  </button>

                  <div
                    className="ml-auto inline-flex items-center gap-0.5 rounded-lg border border-white/[0.08] bg-white/[0.04] p-0.5"
                    role="group"
                    aria-label="Epics view"
                    data-testid="epic-view-toggle"
                  >
                    <button
                      type="button"
                      onClick={() => changeViewMode('list')}
                      aria-pressed={viewMode === 'list'}
                      data-testid="epic-view-toggle-list"
                      className={`inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium rounded-md transition-colors ${
                        viewMode === 'list'
                          ? 'bg-white/[0.10] text-gray-100'
                          : 'text-gray-400 hover:text-gray-200'
                      }`}
                    >
                      <List size={13} />
                      List
                    </button>
                    <button
                      type="button"
                      onClick={() => changeViewMode('board')}
                      aria-pressed={viewMode === 'board'}
                      data-testid="epic-view-toggle-board"
                      className={`inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium rounded-md transition-colors ${
                        viewMode === 'board'
                          ? 'bg-white/[0.10] text-gray-100'
                          : 'text-gray-400 hover:text-gray-200'
                      }`}
                    >
                      <LayoutGrid size={13} />
                      Board
                    </button>
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <label className="relative min-w-[180px] flex-1 max-w-sm">
                    <Search
                      size={14}
                      className="absolute left-2.5 top-1/2 -translate-y-1/2 text-gray-500"
                    />
                    <input
                      type="search"
                      value={listFilters.search}
                      onChange={(event) =>
                        setListFilters((prev) => ({ ...prev, search: event.target.value }))
                      }
                      placeholder="Search epics…"
                      data-testid="epic-list-search"
                      className="w-full rounded-lg border border-white/[0.08] bg-white/[0.04] py-2 pl-8 pr-3 text-sm text-gray-100 placeholder-gray-500 focus:outline-none focus:ring-1 focus:ring-indigo-500/40"
                    />
                  </label>
                  <select
                    value={listFilters.scope}
                    onChange={(event) =>
                      setListFilters((prev) => ({
                        ...prev,
                        scope: event.target.value as EpicListFilters['scope'],
                      }))
                    }
                    data-testid="epic-list-filter-scope"
                    className="rounded-lg border border-white/[0.08] bg-white/[0.04] px-2.5 py-2 text-xs text-gray-200 focus:outline-none focus:ring-1 focus:ring-indigo-500/40"
                  >
                    <option value="all">All epics</option>
                    <option value="with-tickets">With tickets</option>
                    <option value="empty">Empty</option>
                  </select>
                  {viewMode === 'list' ? (
                    <select
                      value={listFilters.state}
                      onChange={(event) =>
                        setListFilters((prev) => ({
                          ...prev,
                          state: event.target.value as EpicListFilters['state'],
                        }))
                      }
                      data-testid="epic-list-filter-state"
                      className="rounded-lg border border-white/[0.08] bg-white/[0.04] px-2.5 py-2 text-xs text-gray-200 focus:outline-none focus:ring-1 focus:ring-indigo-500/40"
                    >
                      <option value="all">All states</option>
                      <option value="not_started">{EPIC_STATE_LABELS.not_started}</option>
                      <option value="in_progress">{EPIC_STATE_LABELS.in_progress}</option>
                      <option value="done">{EPIC_STATE_LABELS.done}</option>
                    </select>
                  ) : null}
                </div>

                {availableEpicLabels.length > 0 ? (
                  <div
                    className="flex flex-wrap items-center gap-2"
                    data-testid="epic-list-label-filters"
                  >
                    {availableEpicLabels.map((label) => {
                      const active = listFilters.selectedLabels.has(label);
                      return (
                        <button
                          key={label}
                          type="button"
                          onClick={() => toggleEpicListLabel(label)}
                          data-testid={`epic-list-label-${label}`}
                          className={`rounded-full border px-2.5 py-1 text-[11px] font-medium transition-colors ${
                            active
                              ? 'border-indigo-500/40 bg-indigo-500/15 text-indigo-200'
                              : 'border-white/[0.08] bg-white/[0.04] text-gray-400 hover:text-gray-200 hover:bg-white/[0.06]'
                          }`}
                        >
                          {label}
                        </button>
                      );
                    })}
                    {listFilters.selectedLabels.size > 0 ? (
                      <button
                        type="button"
                        onClick={() =>
                          setListFilters((prev) => ({ ...prev, selectedLabels: new Set() }))
                        }
                        data-testid="epic-list-clear-labels"
                        className="text-[11px] text-gray-500 hover:text-gray-300 px-1"
                      >
                        Clear labels
                      </button>
                    ) : null}
                  </div>
                ) : null}

                <KanbanUserFilterChips
                  users={assignableUsers}
                  selectedUserIds={listFilters.selectedUserIds}
                  onToggle={toggleEpicListUser}
                  onClear={() =>
                    setListFilters((prev) => ({ ...prev, selectedUserIds: new Set() }))
                  }
                  testIdPrefix="epic-list-user-filter"
                />
              </div>

              {viewMode === 'board' ? (
                <EpicBoardView
                  epics={boardEpics}
                  phases={phases}
                  cards={cards}
                  columns={columns}
                  assignableUsers={assignableUsers}
                  onOpenEpic={onOpenEpic}
                  onDeleteEpic={handleDeleteEpicFromList}
                  deleteBusyEpicId={deletingEpicId}
                  emptyMessage={
                    epics.length === 0 ? 'No epics yet.' : 'No epics match these filters.'
                  }
                />
              ) : (
                <EpicManageListView
                  epics={filteredEpics}
                  phases={phases}
                  cards={cards}
                  columns={columns}
                  assignableUsers={assignableUsers}
                  onOpenEpic={onOpenEpic}
                  onDeleteEpic={handleDeleteEpicFromList}
                  deleteBusyEpicId={deletingEpicId}
                  emptyMessage={
                    epics.length === 0 ? 'No epics yet.' : 'No epics match these filters.'
                  }
                />
              )}

              <EpicCreateDialog
                open={createDialogOpen}
                onClose={closeCreateDialog}
                form={newEpicForm}
                onChange={(patch: any) => setNewEpicForm((f: any) => ({ ...f, ...patch }))}
                users={assignableUsers}
                busy={creatingEpic || scopingEpic}
                error={createError}
                intent={createDialogIntent}
                onCreate={handleCreateEpic}
                onCreateAndScope={handleCreateAndScopeEpic}
              />
            </div>
          ) : (
            <div className="space-y-6">
              {phaseRunError && (
                <div className="rounded-lg border border-red-500/30 bg-red-500/10 px-4 py-3 text-sm text-red-300">
                  {phaseRunError}
                </div>
              )}
              <div
                className={`flex h-5 max-w-6xl items-center justify-end text-[11px] ${
                  epicSaveState === 'error' ? 'text-red-400' : 'text-gray-500'
                }`}
                data-testid="epic-autosave-status"
                aria-live="polite"
              >
                {epicSaveState === 'saving'
                  ? 'Saving changes…'
                  : epicSaveState === 'saved'
                    ? 'Saved'
                    : epicSaveState === 'error'
                      ? 'Could not save changes. Edit a field to retry.'
                      : 'Changes save automatically'}
              </div>
              <div className="grid max-w-6xl gap-5 lg:grid-cols-2" data-testid="feature-controls">
                <SectionCard
                  title="Feature branch"
                  description="Control where ticket pull requests merge before the epic ships."
                >
                  <FeatureBranchPanel
                    form={branchForm}
                    onChange={handleBranchChange}
                    onBlur={flushEpicSave}
                  />
                </SectionCard>

                <SectionCard
                  title="Epic details"
                  description="Name, description, ownership, and color."
                  action={
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={handleDeleteEpic}
                        disabled={deletingEpic || epicSaveState === 'saving'}
                        data-testid="epic-delete-button"
                        className="inline-flex items-center gap-1 rounded-lg px-2.5 py-1.5 text-xs font-medium text-red-400 transition-colors hover:bg-red-500/10 disabled:opacity-50"
                      >
                        <Trash2 size={12} />
                        {deletingEpic ? 'Deleting…' : 'Delete'}
                      </button>
                    </div>
                  }
                >
                  <EpicDetailsPanel
                    form={detailsForm}
                    onChange={handleDetailsChange}
                    onBlur={flushEpicSave}
                  />
                  {assignableUsers.length > 0 ? (
                    <div className="mt-5">
                      <EpicLeadUserField
                        users={assignableUsers}
                        value={detailsForm.assigned_user_id || ''}
                        onChange={(assigned_user_id) =>
                          handleDetailsChange({ assigned_user_id }, { immediate: true })
                        }
                      />
                    </div>
                  ) : null}
                </SectionCard>
              </div>

              <EpicRunTargetSection projectId={projectId} epicId={epicId} epic={epic} />

              <EpicPullsSection projectId={projectId} epicId={epicId} onOpenPull={onOpenPull} />

              <EpicScopeWorkbench
                variant="page"
                epic={epic}
                epics={epics}
                phases={phases}
                tickets={epicTickets}
                allCards={cards}
                columns={columns}
                specItems={specItems}
                projectName={project?.name}
                phaseForms={phaseForms}
                modelConfig={modelConfig}
                onPhaseFormChange={handlePhaseFormChange}
                onSavePhase={handleSavePhaseAutonomous}
                autoSavePhaseSettings
                phaseSavingId={phaseSavingId}
                onAddTicket={handleAddTicketToPhase}
                addingTicketPhaseId={addingTicketPhaseId}
                onAddPhase={handleAddPhaseByName}
                creatingPhase={creatingPhase}
                onRunPhase={handleRunPhase}
                onStopPhase={handleStopPhase}
                onReorderPhases={handleReorderPhases}
                onAutoSortPhases={handleAutoSortPhases}
                phaseStoppingId={phaseStoppingId}
                assigningTicketId={assigningTicketId}
                onAssignTicket={handleAssignTicketToPhase}
                onOpenEpic={onOpenEpic}
                onAddSpecItem={handleAddSpecItem}
                onUpdateSpecItem={handleUpdateSpecItem}
                onDecideForMe={handleDecideForMe}
                specSavingId={specSavingId}
                onOpenCard={cardDetail.openDetail}
                onStartTicket={ticketStart.startTicket}
                startingTicketId={ticketStart.startingTicketId}
                onOpenTicketSession={ticketStart.openTicketSession}
                onPausePlanning={handlePausePlanning}
                pausingPlanning={pausingPlanning}
                onOpenManager={
                  onNavigateToSession && epic?.manager_session_id && epic?.manager_agent_id
                    ? () => onNavigateToSession(epic.manager_agent_id, epic.manager_session_id)
                    : undefined
                }
              />

              {/* Reverse (bidirectional) display: the caller's own personal
                  todos linked to this epic. Renders nothing when there are
                  none, so it only surfaces when the viewer has linked a todo. */}
              <LinkedTodosPanel targetType="epic" entity={epic} projectId={projectId} />
              <LinkedQaPlansPanel
                plans={epic ? qaPlans.byEpic.get(epic.id) : undefined}
                onOpenPlan={onOpenQaPlan}
              />
            </div>
          )}
        </div>
      </div>

      <KanbanCardDetailModal
        detail={cardDetail}
        agents={agents}
        qaPlans={qaPlans}
        onOpenQaPlan={onOpenQaPlan}
      />
    </div>
  );
}
