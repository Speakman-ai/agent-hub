import { useCallback, useEffect, useRef, useState } from 'react';
import type { FinalizeAutomationLevel } from '../utils/sessionLabels.js';
import { errorDetail } from '../utils/signalErrors.js';
import {
  parseSignalLimit,
  shipsByItself,
  signalEpicOptions,
  signalLimitRange,
  signalRefusalMessage,
  type SignalLimitKey,
  type SignalSettingField,
  type SignalSettingsPatch,
} from '../utils/signalSettingsForm.js';
import {
  SIGNAL_SETTING_KEYS,
  signalSettings,
  type SignalOwnerList,
  type SignalSettings,
  type SignalSource,
  type SignalSourceSettings,
} from '../utils/signals.js';
import type { SignalsSubscribe } from './useSignalList.js';

/** The calls both clients' `api` objects have. Must keep its identity between renders. */
export interface SignalSettingsApi {
  getProject: (projectId: string) => Promise<unknown>;
  updateProject: (projectId: string, data: Record<string, unknown>) => Promise<unknown>;
  getSignalOwners: (projectId: string) => Promise<SignalOwnerList>;
  getEpics: (projectId: string) => Promise<unknown>;
}

interface ProjectWithSignals {
  id: string;
  signals?: SignalSettings | null;
}

const settingsOf = (project: unknown) => signalSettings(project as ProjectWithSignals | null);

/** A choice that waits until the person confirms that its work ships by itself. */
export interface PendingShipChoice {
  source: SignalSource;
  level: FinalizeAutomationLevel;
  field: SignalSettingField;
  patch: Partial<SignalSourceSettings>;
}

/**
 * The Production signals settings of a project and the changes a person can make
 * to them. Mount it once per project (`key`). Every change is saved at once and
 * the state is what the Hub answered, so a refused one leaves the old value.
 */
export function useSignalSettings(
  project: ProjectWithSignals,
  opts: {
    api: SignalSettingsApi;
    subscribe: SignalsSubscribe;
    /** Gets the project the Hub answered with. */
    onSaved?: (project: unknown) => unknown;
  },
) {
  const { api, subscribe } = opts;
  const projectId = project.id;
  const [settings, setSettings] = useState(() => settingsOf(project));
  /** Null until the first answer. */
  const [owners, setOwners] = useState<SignalOwnerList | null>(null);
  const [epicAnswer, setEpicAnswer] = useState<unknown>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [error, setError] = useState<{ field: SignalSettingField; message: string } | null>(null);
  const [saving, setSaving] = useState(false);
  const [pending, setPending] = useState<PendingShipChoice | null>(null);
  const waiting = useRef(0);
  const queue = useRef(Promise.resolve());
  const onSaved = useRef(opts.onSaved);
  onSaved.current = opts.onSaved;
  // A read that a save or a later read overtook is older than what is shown.
  const reads = useRef(0);

  const reload = useCallback(async () => {
    const mine = ++reads.current;
    try {
      const [fresh, list] = await Promise.all([
        api.getProject(projectId),
        api.getSignalOwners(projectId),
      ]);
      if (mine !== reads.current) return;
      setSettings(settingsOf(fresh));
      setOwners(list);
      setLoadError(null);
    } catch (err) {
      if (mine === reads.current) {
        setLoadError(errorDetail(err, 'The settings could not be loaded.'));
      }
    }
  }, [api, projectId]);

  useEffect(() => {
    void reload();
    const unsubscribe = subscribe(projectId, () => {
      // The answer to a save is newer than a read that starts now, and is followed by one.
      if (waiting.current === 0) void reload();
    });
    return () => {
      reads.current++;
      unsubscribe();
    };
  }, [projectId, reload, subscribe]);

  useEffect(() => {
    let current = true;
    api.getEpics(projectId).then(
      (answer) => {
        if (current) setEpicAnswer(answer);
      },
      () => {},
    );
    return () => {
      current = false;
    };
  }, [api, projectId]);

  /** Changes are sent one after another: each answer is the state for the next. */
  const save = (field: SignalSettingField, patch: SignalSettingsPatch): void => {
    waiting.current++;
    setSaving(true);
    setError(null);
    setPending(null);
    queue.current = queue.current.then(async () => {
      reads.current++;
      try {
        const saved = await api.updateProject(projectId, { signals: patch });
        setSettings(settingsOf(saved));
        onSaved.current?.(saved);
      } catch (err) {
        setError({ field, message: signalRefusalMessage(field, err) });
      }
      if (--waiting.current > 0) return;
      setSaving(false);
      // Also after a refusal: then something changed that this screen did not know.
      await reload();
    });
  };

  const saveSource = (
    source: SignalSource,
    field: SignalSettingField,
    patch: Partial<SignalSourceSettings>,
  ) => save(field, { sources: { [SIGNAL_SETTING_KEYS[source]]: patch } });

  /** Saves, or asks first when from then on work of this source ships by itself. */
  const saveOrAsk = (choice: PendingShipChoice) => {
    setError(null);
    if (shipsByItself(choice.level)) setPending(choice);
    else saveSource(choice.source, choice.field, choice.patch);
  };

  return {
    settings,
    owners,
    epics: signalEpicOptions(epicAnswer, settings.epicId),
    loadError,
    error,
    saving,
    pending,
    reload,
    setOwner: (userId: string | null) => save('owner', { sessionOwnerUserId: userId }),
    setLimit: (key: SignalLimitKey, value: number) => save(key, { [key]: value }),
    setEpic: (epicId: string | null) => save('epicId', { epicId }),
    setFileCards: (source: SignalSource, on: boolean) =>
      saveSource(source, `${SIGNAL_SETTING_KEYS[source]}.fileCards`, { fileCards: on }),
    setSessions: (source: SignalSource, on: boolean) => {
      const field = `${SIGNAL_SETTING_KEYS[source]}.autoCreateSessions` as const;
      const patch = { autoCreateSessions: on };
      const level = settings.sources[SIGNAL_SETTING_KEYS[source]].buildLevel;
      if (on) saveOrAsk({ source, level, field, patch });
      else saveSource(source, field, patch);
    },
    setBuildLevel: (source: SignalSource, level: FinalizeAutomationLevel) =>
      saveOrAsk({
        ...{ source, level, field: `${SIGNAL_SETTING_KEYS[source]}.buildLevel` as const },
        patch: { buildLevel: level },
      }),
    confirmPending: () => {
      if (pending) saveSource(pending.source, pending.field, pending.patch);
    },
    cancelPending: () => setPending(null),
  };
}

export type SignalSettingsForm = ReturnType<typeof useSignalSettings>;

/** What is typed for a limit, saved by `commit`. A refused value gives way to the stored one. */
export function useSignalLimitDraft(limit: SignalLimitKey, form: SignalSettingsForm) {
  const stored = form.settings[limit];
  const refusal = form.error?.field === limit ? form.error : null;
  const [text, setText] = useState(String(stored));
  const [invalid, setInvalid] = useState(false);
  useEffect(() => setText(String(stored)), [stored]);
  useEffect(() => {
    if (refusal) setText(String(stored));
  }, [refusal, stored]);

  const commit = () => {
    const value = parseSignalLimit(limit, text);
    setInvalid(value === null);
    if (value !== null && value !== stored) form.setLimit(limit, value);
  };
  return { text, setText, commit, problem: invalid ? signalLimitRange(limit) : null };
}
