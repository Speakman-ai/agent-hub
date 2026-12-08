import { useEffect, useRef, useState } from 'react';
import { Cloud, Laptop, WifiOff } from 'lucide-react';
import { runTargetMachineOptionLabel } from '@shared/utils/epicRunTarget';
import { subscribeDesktopRunnerStatus } from '@shared/utils/desktopRunSession';
import { api } from '../utils/api';

const CLOUD = 'cloud';
const OTHER_PERSON = '__other_person__';

/**
 * Where the epic's worker sessions run: Cloud (the default) or one of the
 * signed-in person's desktop machines. A project with no Hub reads This
 * computer and offers no choice. Only the person who started the epic
 * can pick a machine. Hidden for people with no machine and a cloud epic.
 * `onChanged` runs after a saved change, so views that cache the target (the
 * chat's forward cards) can reload it. `compact` fits the session's epic pane.
 */
export default function EpicRunTargetSection({
  projectId,
  epicId,
  epic,
  onChanged,
  compact = false,
}: any) {
  // Each piece of state names the epic it belongs to, so after switching
  // epics nothing from the previous one renders or drives the picker.
  const [loaded, setLoaded] = useState<{ key: string; view: any } | null>(null);
  const [savingKey, setSavingKey] = useState<string | null>(null);
  const [failure, setFailure] = useState<{ key: string; message: string } | null>(null);
  // Bumped when one of the person's machines connects or disconnects, so the
  // machine choices follow the desktop app without a remount.
  const [runnerTick, setRunnerTick] = useState(0);
  const storedMachine = epic?.run_target_machine_id ?? null;
  const storedWait = epic?.run_target_wait ?? null;
  // Cloud and another person's machine both arrive with no machine id.
  const storedOtherPerson = !!epic?.run_target_other_person;

  // Only the newest refresh may apply; a save that lands bumps this so a
  // refresh still in flight cannot overwrite the saved target.
  const refreshGen = useRef(0);
  const currentKey = `${projectId}/${epicId}`;
  // The epic on screen now, read by a save when its response lands.
  const epicKey = useRef(currentKey);
  epicKey.current = currentKey;

  useEffect(() => subscribeDesktopRunnerStatus(() => setRunnerTick((n) => n + 1)), []);

  useEffect(() => {
    const gen = ++refreshGen.current;
    if (!projectId || !epicId || typeof api.getEpicRunTarget !== 'function') return undefined;
    const key = `${projectId}/${epicId}`;
    api
      .getEpicRunTarget(projectId, epicId)
      .then((data: any) => {
        if (gen === refreshGen.current) setLoaded({ key, view: data });
      })
      .catch(() => {
        if (gen === refreshGen.current) setLoaded(null);
      });
    return undefined;
  }, [projectId, epicId, storedMachine, storedWait, storedOtherPerson, runnerTick]);

  const view = loaded?.key === currentKey ? loaded.view : null;
  const saving = savingKey === currentKey;
  const error = failure?.key === currentKey ? failure.message : null;
  if (!view) return null;
  const machines: any[] = Array.isArray(view.machines) ? view.machines : [];
  const target = view.target ?? { kind: CLOUD };
  if (target.kind === 'local') {
    return (
      <section
        className={`rounded-xl border border-white/[0.08] bg-white/[0.02] ${
          compact ? 'mb-3 px-3 py-2.5' : 'px-5 py-4'
        }`}
        data-testid="epic-run-target"
      >
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 className="flex items-center gap-1.5 text-sm font-semibold text-gray-100">
            <Laptop size={14} />
            Workers run on
          </h2>
          <span className="text-xs text-gray-200" data-testid="epic-run-target-local">
            This computer
          </span>
        </div>
      </section>
    );
  }
  if (target.kind !== 'desktop' && machines.length === 0) return null;
  // Another person's machine comes without an id; it can only be shown.
  const value = target.kind === 'desktop' ? target.machineId || OTHER_PERSON : CLOUD;
  const targetIsListed = machines.some((m) => m.machineId === value);

  const choose = async (next: string) => {
    if (next === value) return;
    const key = currentKey;
    setSavingKey(key);
    setFailure(null);
    try {
      const updated = await api.setEpicRunTarget(
        projectId,
        epicId,
        next === CLOUD ? { kind: 'cloud' } : { kind: 'desktop', machineId: next },
      );
      if (key !== epicKey.current) return;
      refreshGen.current++;
      setLoaded({ key, view: updated });
      onChanged?.(updated);
    } catch (err: any) {
      setFailure({ key, message: err?.message || 'Could not change where workers run.' });
    } finally {
      setSavingKey((k) => (k === key ? null : k));
    }
  };

  return (
    <section
      className={`rounded-xl border border-white/[0.08] bg-white/[0.02] ${
        compact ? 'mb-3 px-3 py-2.5' : 'px-5 py-4'
      }`}
      data-testid="epic-run-target"
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <h2 className="flex items-center gap-1.5 text-sm font-semibold text-gray-100">
            {target.kind === 'desktop' ? <Laptop size={14} /> : <Cloud size={14} />}
            Workers run on
          </h2>
          <p className="text-xs text-gray-500 mt-0.5">
            Applies to cards started from now on. Running workers stay where they are.
          </p>
        </div>
        <select
          aria-label="Workers run on"
          data-testid="epic-run-target-select"
          value={value}
          disabled={saving}
          onChange={(e) => void choose(e.target.value)}
          className="rounded-md border border-white/10 bg-gray-900 px-2 py-1 text-xs text-gray-100"
        >
          <option value={CLOUD}>Cloud</option>
          {target.kind === 'desktop' && !targetIsListed ? (
            <option value={value}>{target.machineName || target.machineId}</option>
          ) : null}
          {machines.map((m) => (
            <option key={m.machineId} value={m.machineId} disabled={!view.canSetMachine}>
              {runTargetMachineOptionLabel(m)}
            </option>
          ))}
        </select>
      </div>
      {!view.canSetMachine && machines.length > 0 ? (
        <p className="text-[11px] text-gray-500 mt-2">
          Only the person who started this epic can run its workers on their machine.
        </p>
      ) : null}
      {view.wait ? (
        <p
          className="mt-2 flex items-center gap-1.5 text-[11px] text-amber-300"
          data-testid="epic-run-target-wait"
        >
          <WifiOff size={12} />
          {view.wait}
        </p>
      ) : null}
      {error ? <p className="mt-2 text-[11px] text-red-300">{error}</p> : null}
    </section>
  );
}
