import ProjectIcon from '../ProjectIcon';
import React, { useEffect, useMemo, useState, useCallback } from 'react';
import {
  View,
  Text,
  TextInput,
  TouchableOpacity,
  StyleSheet,
  Alert,
  ActivityIndicator,
} from 'react-native';
import { api } from '../../utils/api';
import { BROWSER_TOOLS_HINT, browserToolsOn } from '@shared/utils/browserTools';
import { colors } from '../../theme/colors';
import ContextFilePanel from '../ContextFilePanel';
import {
  groupAgentsByProject,
  resolveNewAgentForm,
  validateNewAgentForm,
  buildCreateAgentPayload,
  buildUpdateAgentPayload,
  settingsEngineChoices,
  settingsModelsForEngine,
  settingsDefaultModelForEngine,
  PER_USER_DEFAULT_MODEL,
  settingsSelectedModelChip,
  settingsResolveModelChip,
  settingsEffectiveEngine,
  settingsEngineHint,
  settingsModelOverrideIsStale,
  isAutonomyLocked,
  isAutonomyLockedOn,
  agentAcceptsAutonomousTickets,
} from '../../utils/settingsAgents';
const EMPTY_NEW_FORM: Record<string, any> = {
  id: '',
  name: '',
  projectId: '',
  engine: 'claude-code',
  model: '',
  systemPrompt: '',
  isDev: false,
};
function ChipRow({ options, selected, onSelect, labelFor = (o: any) => o }: any) {
  return (
    <View style={styles.chipRow}>
      {options.map((opt: any) => {
        const active = selected === opt;
        return (
          <TouchableOpacity
            key={String(opt)}
            style={[styles.chip, active && styles.chipActive]}
            onPress={() => onSelect(opt)}
          >
            <Text style={[styles.chipText, active && styles.chipTextActive]} numberOfLines={1}>
              {labelFor(opt)}
            </Text>
          </TouchableOpacity>
        );
      })}
    </View>
  );
}
function DevToggle({ value, onChange, locked = false, lockedOn = false, fallbackOn = false }: any) {
  // Display follows the explicit edit value; when unset (undefined) fall back
  // to the agent's effective eligibility so a pre-flag agent shows its real
  // routing state instead of a misleading OFF. The stored value stays
  // undefined until the user actually toggles, so an unrelated Save never
  // silently rewrites isDev (matches the web form).
  const on = locked ? lockedOn : value !== undefined ? !!value : fallbackOn;
  return (
    <>
      <Text style={styles.fieldLabel}>Dev (accepts autonomous tickets)</Text>
      <TouchableOpacity
        style={[styles.chip, on && styles.chipActive, locked && { opacity: 0.6 }]}
        onPress={() => !locked && onChange(!on)}
        disabled={locked}
      >
        <Text style={[styles.chipText, on && styles.chipTextActive]}>{on ? 'ON' : 'OFF'}</Text>
      </TouchableOpacity>
      <Text style={styles.helpText}>
        {lockedOn
          ? 'Default Dev agent — always on and cannot be changed.'
          : locked
            ? 'Out-of-band role — never receives autonomous tickets.'
            : 'When ON, the kanban board can auto-assign autonomous tickets to this agent.'}
      </Text>
    </>
  );
}
function ComputerToolToggle({ value, onChange }: any) {
  const on = value === true;
  return (
    <>
      <Text style={styles.fieldLabel}>Computer tool (session default)</Text>
      <TouchableOpacity
        testID="agent-computer-tool-toggle"
        style={[styles.chip, on && styles.chipActive]}
        onPress={() => onChange(!on)}
      >
        <Text style={[styles.chipText, on && styles.chipTextActive]}>{on ? 'ON' : 'OFF'}</Text>
      </TouchableOpacity>
      <Text style={styles.helpText}>
        Default for this agent&apos;s sessions: when ON, sessions can drive its own Linux desktop
        (screenshots, mouse, keyboard and shell commands). Each session can still switch it on or
        off from the chat header. Off by default.
      </Text>
    </>
  );
}
function BrowserToolsToggle({ on, onChange }: { on: boolean; onChange: (next: boolean) => void }) {
  return (
    <>
      <Text style={styles.fieldLabel}>Browser tools</Text>
      <TouchableOpacity
        testID="agent-browser-tools-toggle"
        accessibilityRole="switch"
        accessibilityLabel="Browser tools"
        accessibilityState={{ checked: on }}
        style={[styles.chip, on && styles.chipActive]}
        onPress={() => onChange(!on)}
      >
        <Text style={[styles.chipText, on && styles.chipTextActive]}>{on ? 'ON' : 'OFF'}</Text>
      </TouchableOpacity>
      <Text style={styles.helpText}>{BROWSER_TOOLS_HINT}</Text>
    </>
  );
}
function EnginePicker({ modelConfig, engine, onEngine, label = 'Engine' }: any) {
  const engines = settingsEngineChoices(modelConfig);
  if (engines.length === 0) return null;
  return (
    <>
      <Text style={styles.fieldLabel}>{label}</Text>
      <ChipRow options={engines} selected={engine} onSelect={onEngine} />
    </>
  );
}
function PerUserEngineModelPickers({
  modelConfig,
  sharedEngine,
  engineOverride,
  modelOverride,
  onEngineOverride,
  onModelOverride,
  overrideSaving,
}: any) {
  const effectiveEngine = settingsEffectiveEngine(engineOverride, sharedEngine);
  const engines = settingsEngineChoices(modelConfig);
  const models = settingsModelsForEngine(modelConfig, effectiveEngine);
  const defaultModel = settingsDefaultModelForEngine(modelConfig, effectiveEngine);
  const selectedModelChip = settingsSelectedModelChip(modelOverride, models);
  return (
    <>
      {engines.length > 0 && (
        <>
          <Text style={styles.fieldLabel}>Engine</Text>
          <ChipRow options={engines} selected={effectiveEngine} onSelect={onEngineOverride} />
          {!engineOverride && (
            <Text style={styles.perUserHint} testID="per-user-engine-hint">
              {settingsEngineHint(engineOverride, sharedEngine)}
            </Text>
          )}
        </>
      )}
      {models.length > 0 && (
        <>
          <Text style={styles.fieldLabel}>
            Model
            {overrideSaving ? ' · saving…' : ''}
          </Text>
          <ChipRow
            options={[PER_USER_DEFAULT_MODEL, ...models]}
            selected={selectedModelChip}
            onSelect={(chip: any) => onModelOverride(settingsResolveModelChip(chip))}
            labelFor={(m: any) =>
              m === PER_USER_DEFAULT_MODEL
                ? `Default (${defaultModel || 'engine default'})`
                : m.replace(/^claude-/, '').replace(/^gpt-/, '')
            }
          />
        </>
      )}
      <Text style={styles.perUserHint}>Only changes your sessions.</Text>
    </>
  );
}
function BulkEngineModelPickers({ modelConfig, engine, model, onEngine, onModel }: any) {
  const engines = settingsEngineChoices(modelConfig);
  const models = settingsModelsForEngine(modelConfig, engine);
  const defaultModel = settingsDefaultModelForEngine(modelConfig, engine);
  return (
    <>
      {engines.length > 0 && (
        <>
          <Text style={styles.fieldLabel}>Engine (all agents, only for me)</Text>
          <ChipRow options={engines} selected={engine} onSelect={onEngine} />
        </>
      )}
      {models.length > 0 && (
        <>
          <Text style={styles.fieldLabel}>
            Model (only for me){defaultModel ? ` — default: ${defaultModel}` : ''}
          </Text>
          <ChipRow
            options={models}
            selected={model || defaultModel}
            onSelect={onModel}
            labelFor={(m: any) => m.replace(/^claude-/, '').replace(/^gpt-/, '')}
          />
        </>
      )}
    </>
  );
}
export default function AgentsSection({ projectId: filterProjectId, hideBulk = false }: any = {}) {
  const [agents, setAgents] = useState<any[]>([]);
  const [projects, setProjects] = useState<any[]>([]);
  const [modelConfig, setModelConfig] = useState<any>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<any>(null);
  const [expanded, setExpanded] = useState<any>(null);
  const [editForm, setEditForm] = useState<any>({});
  const [saving, setSaving] = useState(false);
  const [showNew, setShowNew] = useState(false);
  const [creating, setCreating] = useState(false);
  const [newForm, setNewForm] = useState(EMPTY_NEW_FORM);
  const [bulkEngine, setBulkEngine] = useState('claude-code');
  const [bulkModel, setBulkModel] = useState('');
  const [bulkSaving, setBulkSaving] = useState(false);
  const [modelOverrides, setModelOverrides] = useState<any>({});
  const [engineOverrides, setEngineOverrides] = useState<any>({});
  const [overrideSaving, setOverrideSaving] = useState<any>({});
  // `null` until the current context agent's AGENTS.md has loaded — this gates
  // the editor so a stale value (e.g. the previous project's content lingering
  // after the filter switches) can never be saved through the new agent id.
  const [agentsMd, setAgentsMd] = useState<string | null>(null);
  const [agentsMdLoading, setAgentsMdLoading] = useState(false);
  const [agentsMdError, setAgentsMdError] = useState(false);
  const [agentsMdReload, setAgentsMdReload] = useState(0);
  const [identityByAgent, setIdentityByAgent] = useState<Record<string, string | null>>({});
  const [identityLoading, setIdentityLoading] = useState<Record<string, boolean>>({});
  const [identityError, setIdentityError] = useState<Record<string, boolean>>({});
  const [identityReload, setIdentityReload] = useState<Record<string, number>>({});
  const loadOverrides = useCallback(async () => {
    try {
      const [modelBody, engineBody] = await Promise.all([
        api.getMyAgentModelOverrides(),
        api.getMyAgentEngineOverrides(),
      ]);
      setModelOverrides(
        modelBody?.agentModelOverrides && typeof modelBody.agentModelOverrides === 'object'
          ? modelBody.agentModelOverrides
          : {},
      );
      const raw =
        engineBody?.agentEngineOverrides && typeof engineBody.agentEngineOverrides === 'object'
          ? engineBody.agentEngineOverrides
          : {};
      const flat: Record<string, any> = {};
      for (const [id, entry] of Object.entries(raw)) {
        const row = entry as any;
        if (row && typeof row.engine === 'string') flat[id] = row.engine;
      }
      setEngineOverrides(flat);
    } catch {
      /* non-fatal */
    }
  }, []);
  const load = useCallback(async () => {
    setLoadError(null);
    try {
      const [agentList, projectList] = await Promise.all([api.getAgents(), api.getProjects()]);
      setAgents(Array.isArray(agentList) ? agentList : []);
      setProjects(Array.isArray(projectList) ? projectList : []);
    } catch (err: any) {
      setLoadError(err?.message || 'Failed to load agents.');
    } finally {
      setLoading(false);
    }
  }, []);
  useEffect(() => {
    load();
    api
      .getModelConfig()
      .then(setModelConfig)
      .catch(() => {});
    loadOverrides();
  }, [load, loadOverrides]);
  const groups = useMemo<any>(() => {
    const all = groupAgentsByProject(agents, projects);
    if (!filterProjectId) return all;
    return all
      .filter((g: any) => g.projectId === filterProjectId)
      .map((g: any) => ({
        ...g,
        agents: g.agents.filter((a: any) => a.role !== 'reviewer'),
      }));
  }, [agents, projects, filterProjectId]);
  const contextAgentId = filterProjectId ? groups[0]?.agents?.[0]?.id || '' : '';

  useEffect(() => {
    // Clear stale content synchronously so the panel gates on load rather than
    // rendering the previous agent's AGENTS.md as editable.
    setAgentsMd(null);
    setAgentsMdError(false);
    if (!contextAgentId) {
      setAgentsMdLoading(false);
      return;
    }
    let cancelled = false;
    setAgentsMdLoading(true);
    api
      .getContext(contextAgentId)
      .then((data: any) => {
        if (cancelled) return;
        setAgentsMd(typeof data?.['AGENTS.md'] === 'string' ? data['AGENTS.md'] : '');
        setAgentsMdLoading(false);
      })
      .catch(() => {
        if (cancelled) return;
        setAgentsMdError(true);
        setAgentsMdLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [contextAgentId, agentsMdReload]);

  useEffect(() => {
    if (!expanded) return;
    const agentId = expanded;
    setIdentityByAgent((prev) => ({ ...prev, [agentId]: null }));
    setIdentityError((prev) => ({ ...prev, [agentId]: false }));
    setIdentityLoading((prev) => ({ ...prev, [agentId]: true }));
    let cancelled = false;
    api
      .getContext(agentId)
      .then((data: any) => {
        if (cancelled) return;
        setIdentityByAgent((prev) => ({
          ...prev,
          [agentId]: typeof data?.['IDENTITY.md'] === 'string' ? data['IDENTITY.md'] : '',
        }));
        setIdentityLoading((prev) => ({ ...prev, [agentId]: false }));
      })
      .catch(() => {
        if (cancelled) return;
        setIdentityError((prev) => ({ ...prev, [agentId]: true }));
        setIdentityLoading((prev) => ({ ...prev, [agentId]: false }));
      });
    return () => {
      cancelled = true;
    };
  }, [expanded, identityReload]);
  const handleExpand = (agent: any) => {
    if (expanded === agent.id) {
      setExpanded(null);
      return;
    }
    setExpanded(agent.id);
    setEditForm({
      name: agent.name || '',
      engine: agent.engine || 'claude-code',
      systemPrompt: agent.systemPrompt || '',
      // Seed from the STORED field (may be undefined), not effective
      // eligibility, so saving an unrelated edit never silently persists a
      // value the user didn't set. The toggle's display falls back to
      // effective eligibility via DevToggle's `fallbackOn`.
      isDev: agent.isDev,
      browserToolsEnabled: agent.browserToolsEnabled,
      computerToolEnabled: agent.computerToolEnabled === true,
    });
  };
  const saveModelOverride = async (agentId: any, model: any) => {
    setModelOverrides((prev: any) => {
      const next = { ...prev };
      if (model) next[agentId] = model;
      else delete (next as any)[agentId];
      return next;
    });
    setOverrideSaving((prev: any) => ({ ...prev, [agentId]: true }));
    try {
      const body = model
        ? await api.putMyAgentModelOverride(agentId, { model })
        : await api.deleteMyAgentModelOverride(agentId);
      if (body?.agentModelOverrides && typeof body.agentModelOverrides === 'object') {
        setModelOverrides(body.agentModelOverrides);
      }
    } catch (err: any) {
      await loadOverrides();
      Alert.alert('Save failed', err?.message || 'Could not save model.');
    } finally {
      setOverrideSaving((prev: any) => ({ ...prev, [agentId]: false }));
    }
  };
  const saveEngineOverride = async (
    agentId: any,
    engine: any,
    sharedEngine: any = 'claude-code',
  ) => {
    // Switching the per-user engine can strand a model override from the old
    // engine: the chip UI falls back to "Default", but the stored override
    // would stay persisted — ready to send an incompatible engine/model pair
    // to the runtime, or to reappear if the user switches back. Decide up
    // front (against the current render's override) whether it needs clearing.
    const effectiveEngine = settingsEffectiveEngine(engine, sharedEngine);
    const mustClearModel = settingsModelOverrideIsStale(
      modelOverrides[agentId] || '',
      effectiveEngine,
      modelConfig,
    );
    setEngineOverrides((prev: any) => {
      const next = { ...prev };
      if (engine) next[agentId] = engine;
      else delete (next as any)[agentId];
      return next;
    });
    setOverrideSaving((prev: any) => ({ ...prev, [agentId]: true }));
    try {
      const body = engine
        ? await api.putMyAgentEngineOverride(agentId, { engine })
        : await api.deleteMyAgentEngineOverride(agentId);
      const raw =
        body?.agentEngineOverrides && typeof body.agentEngineOverrides === 'object'
          ? body.agentEngineOverrides
          : {};
      const flat: Record<string, any> = {};
      for (const [id, entry] of Object.entries(raw)) {
        const row = entry as any;
        if (row && typeof row.engine === 'string') flat[id] = row.engine;
      }
      setEngineOverrides(flat);
      // Reconcile the now-incompatible model override only after the engine
      // change persisted. saveModelOverride('') owns its own state + error
      // handling, so a clear failure surfaces without rolling back the engine.
      if (mustClearModel) {
        await saveModelOverride(agentId, '');
      }
    } catch (err: any) {
      await loadOverrides();
      Alert.alert('Save failed', err?.message || 'Could not save engine.');
    } finally {
      setOverrideSaving((prev: any) => ({ ...prev, [agentId]: false }));
    }
  };
  const handleSave = async (agent: any) => {
    const payload = buildUpdateAgentPayload(agent, editForm);
    if (Object.keys(payload).length === 0) {
      setExpanded(null);
      return;
    }
    setSaving(true);
    try {
      await api.updateAgent(agent.id, payload);
      setExpanded(null);
      await load();
    } catch (err: any) {
      Alert.alert('Save failed', err?.message || 'Could not update agent.');
    } finally {
      setSaving(false);
    }
  };
  const handleDelete = (agent: any) => {
    Alert.alert('Delete Agent', `Delete "${agent.name || agent.id}"? This cannot be undone.`, [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Delete',
        style: 'destructive',
        onPress: async () => {
          try {
            await api.deleteAgent(agent.id);
            setExpanded(null);
            await load();
          } catch (err: any) {
            Alert.alert('Delete failed', err?.message || 'Could not delete agent.');
          }
        },
      },
    ]);
  };
  const handleCreate = async () => {
    // In project-scoped mode the Project picker is hidden, so force the scoped
    // project onto the form before validating/submitting — otherwise the agent
    // would be created from the section's default state under the wrong project.
    const effectiveForm = resolveNewAgentForm(newForm, filterProjectId);
    const error = validateNewAgentForm(effectiveForm);
    if (error) {
      Alert.alert('Invalid agent', error);
      return;
    }
    setCreating(true);
    try {
      await api.createAgent(buildCreateAgentPayload(effectiveForm));
      setShowNew(false);
      setNewForm(EMPTY_NEW_FORM);
      await load();
    } catch (err: any) {
      Alert.alert('Create failed', err?.message || 'Could not create agent.');
    } finally {
      setCreating(false);
    }
  };
  const handleBulkApplyAll = () => {
    if (!modelConfig || agents.length === 0) return;
    const effectiveModel = bulkModel || settingsDefaultModelForEngine(modelConfig, bulkEngine);
    Alert.alert(
      'Switch all agents',
      `Set your personal defaults for every agent to ${bulkEngine} / ${effectiveModel}? This only affects your sessions.`,
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Apply',
          onPress: async () => {
            setBulkSaving(true);
            try {
              await api.bulkSetAllAgentsEngine({ engine: bulkEngine, model: effectiveModel });
              await loadOverrides();
            } catch (err: any) {
              Alert.alert('Bulk update failed', err?.message || 'Could not switch agents.');
            } finally {
              setBulkSaving(false);
            }
          },
        },
      ],
    );
  };
  if (loading) {
    return <ActivityIndicator size="small" color={colors.gray500} style={{ marginVertical: 40 }} />;
  }
  return (
    <View>
      <View style={styles.sectionHeaderRow}>
        <Text style={styles.sectionTitle}>Agents</Text>
        <TouchableOpacity style={styles.headerButton} onPress={() => setShowNew((v: any) => !v)}>
          <Text style={styles.headerButtonText}>{showNew ? 'Cancel' : '+ New Agent'}</Text>
        </TouchableOpacity>
      </View>

      {contextAgentId ? (
        <View style={{ marginBottom: 12 }}>
          <Text style={styles.formHint}>Shared instructions for every agent in this project.</Text>
          <ContextFilePanel
            filename="AGENTS.md"
            content={agentsMd}
            agentId={contextAgentId}
            defaultExpanded
            loading={agentsMdLoading}
            error={agentsMdError}
            onRetry={() => setAgentsMdReload((n) => n + 1)}
            onSaved={(_name: any, next: any) => setAgentsMd(next)}
          />
        </View>
      ) : null}

      {loadError && (
        <View style={styles.errorBox}>
          <Text style={styles.errorBoxText}>{loadError}</Text>
          <TouchableOpacity onPress={load}>
            <Text style={styles.retryText}>Retry</Text>
          </TouchableOpacity>
        </View>
      )}

      {agents.length > 0 && modelConfig && !hideBulk && !filterProjectId && (
        <View style={styles.formCard}>
          <Text style={styles.formTitle}>Switch all agents</Text>
          <Text style={styles.formHint}>
            Bulk engine + model for your sessions only (for example when a subscription ends).
          </Text>
          <BulkEngineModelPickers
            modelConfig={modelConfig}
            engine={bulkEngine}
            model={bulkModel}
            onEngine={(engine: any) => {
              setBulkEngine(engine);
              setBulkModel('');
            }}
            onModel={setBulkModel}
          />
          <TouchableOpacity
            style={[styles.primaryBtn, bulkSaving && { opacity: 0.5 }]}
            onPress={handleBulkApplyAll}
            disabled={bulkSaving}
          >
            <Text style={styles.primaryBtnText}>{bulkSaving ? 'Applying…' : 'Apply to all'}</Text>
          </TouchableOpacity>
        </View>
      )}

      {showNew && (
        <View style={styles.formCard}>
          <Text style={styles.fieldLabel}>Agent ID</Text>
          <TextInput
            value={newForm.id}
            onChangeText={(v: any) => setNewForm({ ...newForm, id: v })}
            placeholder="e.g. my-project-helper"
            placeholderTextColor={colors.gray500}
            style={styles.formInput}
            autoCapitalize="none"
            autoCorrect={false}
          />
          <Text style={styles.fieldLabel}>Name (optional — defaults to ID)</Text>
          <TextInput
            value={newForm.name}
            onChangeText={(v: any) => setNewForm({ ...newForm, name: v })}
            placeholder="Display name"
            placeholderTextColor={colors.gray500}
            style={styles.formInput}
          />
          {!filterProjectId && (
            <>
              <Text style={styles.fieldLabel}>Project</Text>
              <ChipRow
                options={projects.map((p: any) => p.id)}
                selected={newForm.projectId}
                onSelect={(projectId: any) => setNewForm({ ...newForm, projectId })}
                labelFor={(id: any) => projects.find((p: any) => p.id === id)?.name || id}
              />
            </>
          )}
          <EnginePicker
            modelConfig={modelConfig}
            engine={newForm.engine}
            onEngine={(engine: any) => setNewForm({ ...newForm, engine })}
          />
          <Text style={styles.fieldLabel}>System prompt (optional)</Text>
          <TextInput
            value={newForm.systemPrompt}
            onChangeText={(v: any) => setNewForm({ ...newForm, systemPrompt: v })}
            placeholder="System prompt"
            placeholderTextColor={colors.gray500}
            style={[styles.formInput, { minHeight: 80 }]}
            multiline
            textAlignVertical="top"
          />
          <DevToggle
            value={newForm.isDev}
            onChange={(isDev: any) => setNewForm({ ...newForm, isDev })}
          />
          <TouchableOpacity
            style={[styles.primaryBtn, creating && { opacity: 0.5 }]}
            onPress={handleCreate}
            disabled={creating}
          >
            <Text style={styles.primaryBtnText}>{creating ? 'Creating…' : 'Create Agent'}</Text>
          </TouchableOpacity>
        </View>
      )}

      {groups.map((group: any) => (
        <View key={group.projectId || 'other'} style={styles.projectGroup}>
          {!filterProjectId && (
            <View style={styles.projectHeader}>
              <ProjectIcon project={group} style={styles.projectDot} />
              <Text style={styles.projectName}>{group.projectName}</Text>
              <Text style={styles.projectCount}>
                {group.agents.length} agent{group.agents.length === 1 ? '' : 's'}
              </Text>
            </View>
          )}
          {group.agents.length === 0 ? (
            <Text style={styles.emptyText}>No agents in this project</Text>
          ) : (
            group.agents.map((agent: any) => {
              const isExpanded = expanded === agent.id;
              const myModel = modelOverrides[agent.id];
              const myEngine = engineOverrides[agent.id];
              const displayEngine = myEngine || agent.engine || 'claude-code';
              return (
                <View key={agent.id} style={styles.card}>
                  <TouchableOpacity style={styles.cardRow} onPress={() => handleExpand(agent)}>
                    <View
                      style={[styles.dot, { backgroundColor: agent.color || colors.gray500 }]}
                    />
                    <View style={styles.cardInfo}>
                      <View style={styles.row}>
                        <Text style={styles.cardName}>{agent.name || agent.id}</Text>
                        <Text style={styles.mono}>{agent.id}</Text>
                      </View>
                      <Text style={styles.cardMeta}>
                        {displayEngine}
                        {myModel ? ` · ${myModel}` : ''}
                      </Text>
                    </View>
                    <Text style={styles.expandIcon}>{isExpanded ? '▲' : '▼'}</Text>
                  </TouchableOpacity>

                  {isExpanded && (
                    <View style={styles.expandedSection}>
                      <Text style={styles.fieldLabel}>Name</Text>
                      <TextInput
                        value={editForm.name}
                        onChangeText={(v: any) => setEditForm({ ...editForm, name: v })}
                        style={styles.formInput}
                        placeholderTextColor={colors.gray500}
                      />
                      <PerUserEngineModelPickers
                        modelConfig={modelConfig}
                        sharedEngine={agent.engine || 'claude-code'}
                        engineOverride={engineOverrides[agent.id] || ''}
                        modelOverride={modelOverrides[agent.id] || ''}
                        onEngineOverride={(engine: any) =>
                          saveEngineOverride(agent.id, engine, agent.engine || 'claude-code')
                        }
                        onModelOverride={(model: any) => saveModelOverride(agent.id, model)}
                        overrideSaving={!!overrideSaving[agent.id]}
                      />
                      <Text style={styles.fieldLabel}>System prompt</Text>
                      <TextInput
                        value={editForm.systemPrompt}
                        onChangeText={(v: any) => setEditForm({ ...editForm, systemPrompt: v })}
                        style={[styles.formInput, { minHeight: 80 }]}
                        multiline
                        textAlignVertical="top"
                        placeholderTextColor={colors.gray500}
                      />
                      <ContextFilePanel
                        filename="IDENTITY.md"
                        content={identityByAgent[agent.id] ?? null}
                        agentId={agent.id}
                        hint="Who this agent is. Injected into every session."
                        loading={identityLoading[agent.id] ?? false}
                        error={identityError[agent.id] ?? false}
                        onRetry={() =>
                          setIdentityReload((prev) => ({
                            ...prev,
                            [agent.id]: (prev[agent.id] ?? 0) + 1,
                          }))
                        }
                        onSaved={(_name: any, next: any) =>
                          setIdentityByAgent((prev) => ({ ...prev, [agent.id]: next }))
                        }
                      />
                      <DevToggle
                        value={editForm.isDev}
                        onChange={(isDev: any) => setEditForm({ ...editForm, isDev })}
                        locked={isAutonomyLocked(agent)}
                        lockedOn={isAutonomyLockedOn(agent)}
                        fallbackOn={agentAcceptsAutonomousTickets(agent)}
                      />
                      <BrowserToolsToggle
                        on={browserToolsOn(
                          editForm,
                          projects.find((p: any) => p.id === agent.projectId),
                        )}
                        onChange={(browserToolsEnabled) =>
                          setEditForm({ ...editForm, browserToolsEnabled })
                        }
                      />
                      <ComputerToolToggle
                        value={editForm.computerToolEnabled}
                        onChange={(computerToolEnabled: boolean) =>
                          setEditForm({ ...editForm, computerToolEnabled })
                        }
                      />
                      <View style={styles.actionRow}>
                        <TouchableOpacity
                          style={styles.dangerBtn}
                          onPress={() => handleDelete(agent)}
                        >
                          <Text style={styles.dangerBtnText}>Delete</Text>
                        </TouchableOpacity>
                        <TouchableOpacity
                          style={[styles.primaryBtn, saving && { opacity: 0.5 }]}
                          onPress={() => handleSave(agent)}
                          disabled={saving}
                        >
                          <Text style={styles.primaryBtnText}>{saving ? 'Saving…' : 'Save'}</Text>
                        </TouchableOpacity>
                      </View>
                    </View>
                  )}
                </View>
              );
            })
          )}
        </View>
      ))}

      {!loadError && groups.length === 0 && (
        <Text style={styles.emptyText}>No projects configured yet.</Text>
      )}
    </View>
  );
}
const styles = StyleSheet.create({
  sectionTitle: {
    fontSize: 18,
    fontWeight: '600',
    color: colors.white,
    marginBottom: 12,
  },
  sectionHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 12,
  },
  headerButton: {
    backgroundColor: colors.gray700,
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 8,
  },
  headerButtonText: {
    fontSize: 12,
    color: colors.gray300,
  },
  projectGroup: {
    marginBottom: 18,
  },
  projectHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    marginBottom: 8,
  },
  projectDot: {
    width: 10,
    height: 10,
    borderRadius: 3,
  },
  projectName: {
    fontSize: 14,
    fontWeight: '600',
    color: colors.gray200,
    flex: 1,
  },
  projectCount: {
    fontSize: 11,
    color: colors.gray500,
  },
  card: {
    backgroundColor: colors.gray800,
    borderRadius: 12,
    overflow: 'hidden',
    marginBottom: 8,
  },
  cardRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    padding: 14,
  },
  dot: {
    width: 12,
    height: 12,
    borderRadius: 6,
  },
  cardInfo: {
    flex: 1,
    minWidth: 0,
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    flexWrap: 'wrap',
  },
  cardName: {
    fontSize: 14,
    fontWeight: '500',
    color: colors.white,
  },
  mono: {
    fontSize: 11,
    color: colors.gray500,
    fontFamily: 'monospace',
  },
  cardMeta: {
    fontSize: 11,
    color: colors.gray600,
    marginTop: 2,
  },
  expandIcon: {
    fontSize: 12,
    color: colors.gray400,
  },
  expandedSection: {
    borderTopWidth: 1,
    borderTopColor: colors.gray700,
    padding: 14,
  },
  fieldLabel: {
    fontSize: 12,
    color: colors.gray400,
    marginBottom: 4,
    marginTop: 10,
  },
  helpText: {
    fontSize: 11,
    color: colors.gray500,
    marginTop: 4,
  },
  formInput: {
    backgroundColor: colors.gray900,
    borderWidth: 1,
    borderColor: colors.gray700,
    borderRadius: 8,
    paddingHorizontal: 12,
    paddingVertical: 8,
    color: colors.gray100,
    fontSize: 14,
  },
  formCard: {
    backgroundColor: colors.gray800,
    borderRadius: 12,
    padding: 14,
    marginBottom: 12,
  },
  formTitle: {
    fontSize: 14,
    fontWeight: '600',
    color: colors.gray200,
  },
  formHint: {
    fontSize: 11,
    color: colors.gray500,
    marginTop: 2,
  },
  perUserHint: {
    fontSize: 10,
    color: colors.gray500,
    marginTop: 6,
  },
  chipRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 6,
  },
  chip: {
    backgroundColor: colors.gray900,
    borderWidth: 1,
    borderColor: colors.gray700,
    borderRadius: 16,
    paddingHorizontal: 12,
    paddingVertical: 6,
  },
  chipActive: {
    backgroundColor: 'rgba(37, 99, 235, 0.15)',
    borderColor: colors.blue600,
  },
  chipText: {
    fontSize: 12,
    color: colors.gray400,
  },
  chipTextActive: {
    color: colors.blue400,
    fontWeight: '500',
  },
  actionRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    gap: 8,
    marginTop: 14,
  },
  primaryBtn: {
    backgroundColor: colors.blue600,
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: 8,
    alignItems: 'center',
    marginTop: 10,
  },
  primaryBtnText: {
    color: colors.white,
    fontSize: 13,
    fontWeight: '500',
  },
  dangerBtn: {
    backgroundColor: colors.red900_50,
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: 8,
    alignItems: 'center',
    marginTop: 10,
  },
  dangerBtnText: {
    color: colors.red400,
    fontSize: 13,
    fontWeight: '500',
  },
  emptyText: {
    fontSize: 12,
    color: colors.gray600,
    fontStyle: 'italic',
    marginBottom: 8,
  },
  errorBox: {
    backgroundColor: colors.red900_50,
    borderRadius: 8,
    padding: 12,
    marginBottom: 12,
  },
  errorBoxText: {
    color: colors.red400,
    fontSize: 12,
  },
  retryText: {
    color: colors.gray300,
    fontSize: 12,
    marginTop: 6,
    textDecorationLine: 'underline',
  },
});
