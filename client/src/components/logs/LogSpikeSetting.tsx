/** When a known log issue counts as spiking, on the Sources tab of the Logs page. */
import { useEffect, useState } from 'react';
import {
  LOG_SPIKE_FACTOR,
  LOG_SPIKE_THRESHOLD,
  LOG_SPIKE_WINDOW_MINUTES,
  parseSpikeThreshold,
} from '@shared/utils/logIssueSignal';
import { api } from '../../utils/api';

interface LogSpikeSettingProps {
  projectId: string;
  showToast?: (message: string, kind?: string) => void;
}

export default function LogSpikeSetting({
  projectId,
  showToast,
}: LogSpikeSettingProps): React.ReactElement | null {
  const [stored, setStored] = useState<number | null>(null);
  const [text, setText] = useState('');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let current = true;
    api
      .getLogSettings(projectId)
      .then(({ spikeThreshold }) => {
        if (!current) return;
        setStored(spikeThreshold);
        setText(String(spikeThreshold));
      })
      .catch(() => {});
    return () => {
      current = false;
    };
  }, [projectId]);

  if (stored === null) return null;
  const value = parseSpikeThreshold(text);

  const save = async () => {
    if (value === null) return;
    setSaving(true);
    try {
      await api.updateLogSettings(projectId, { spikeThreshold: value });
      setStored(value);
      showToast?.('Spike threshold saved', 'success');
    } catch (err) {
      showToast?.(err instanceof Error ? err.message : 'Could not save the threshold', 'error');
    } finally {
      setSaving(false);
    }
  };

  return (
    <form
      className="bg-gray-800/40 border border-gray-700 rounded-xl p-4"
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <h4 className="mb-1 text-sm font-semibold text-gray-300">Error spikes</h4>
      <p className="mb-3 text-xs text-gray-500">
        A known issue spikes when it has at least this many errors in {LOG_SPIKE_WINDOW_MINUTES}{' '}
        minutes and {LOG_SPIKE_FACTOR} times as many as usual. A spike goes on the issue&apos;s card
        when log issues file cards.
      </p>
      <div className="flex items-center gap-2 text-xs text-gray-300">
        <label htmlFor="log-spike-threshold">Errors in {LOG_SPIKE_WINDOW_MINUTES} minutes</label>
        <input
          id="log-spike-threshold"
          type="number"
          min={LOG_SPIKE_THRESHOLD.min}
          max={LOG_SPIKE_THRESHOLD.max}
          value={text}
          onChange={(e) => setText(e.target.value)}
          className="w-24 rounded-lg border border-gray-700 bg-gray-900/60 px-3 py-1.5 text-gray-200 focus:border-sky-500 focus:outline-none"
        />
        <button
          type="submit"
          disabled={saving || value === null || value === stored}
          className="rounded-lg bg-sky-600 px-3 py-1.5 font-medium text-white hover:bg-sky-500 disabled:cursor-not-allowed disabled:opacity-50"
        >
          Save
        </button>
      </div>
    </form>
  );
}
