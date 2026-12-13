import { useState, type FormEvent } from 'react';
import { HUB_CHANNEL_LIMITS, MAIN_HUB_CHANNEL_NAME } from '@shared/utils/hub';
import type { HubChannel } from '../../utils/hubChannels';

/** New channel (channel null) or rename / edit focus of an existing one. */
export default function ChannelEditDialog({
  channel,
  onCancel,
  onSave,
}: {
  channel: HubChannel | null;
  onCancel: () => void;
  onSave: (input: { name: string; focus: string | null }) => Promise<void>;
}) {
  const [name, setName] = useState(channel?.name ?? '');
  const [focus, setFocus] = useState(channel?.focus ?? '');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const isMain = !!channel?.isMain;
  const trimmedName = name.trim();
  const reserved =
    !isMain && trimmedName.toLocaleLowerCase() === MAIN_HUB_CHANNEL_NAME.toLocaleLowerCase();
  const canSave = !saving && (isMain || (trimmedName.length > 0 && !reserved));

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!canSave) return;
    setSaving(true);
    setError(null);
    try {
      await onSave({
        name: isMain ? MAIN_HUB_CHANNEL_NAME : trimmedName,
        focus: focus.trim() || null,
      });
    } catch (err: any) {
      setError(err?.message || 'Could not save the channel');
      setSaving(false);
    }
  };

  const title = !channel
    ? 'New channel'
    : isMain
      ? `Edit ${MAIN_HUB_CHANNEL_NAME}`
      : 'Rename channel';

  return (
    <div
      className="fixed inset-0 z-[60] flex items-center justify-center bg-black/60 p-4"
      role="dialog"
      aria-modal="true"
      aria-label={title}
      onKeyDown={(event) => {
        if (event.key === 'Escape') onCancel();
      }}
    >
      <form
        onSubmit={submit}
        className="w-full max-w-sm rounded-xl border border-gray-700 bg-gray-900 p-4 text-gray-100 shadow-xl"
        data-testid="channel-edit-dialog"
      >
        <h2 className="mb-3 text-[15px] font-semibold">{title}</h2>
        {!isMain && (
          <label className="mb-3 block text-[12px] text-gray-400">
            Name
            <input
              autoFocus
              value={name}
              maxLength={HUB_CHANNEL_LIMITS.name}
              onChange={(event) => setName(event.target.value)}
              placeholder="e.g. Releases"
              data-testid="channel-name-input"
              className="mt-1 block w-full rounded-md border border-gray-700 bg-gray-950 px-2 py-1.5 text-[14px] text-gray-100 outline-none focus:border-sky-600"
            />
          </label>
        )}
        <label className="block text-[12px] text-gray-400">
          Focus (optional)
          <textarea
            autoFocus={isMain}
            value={focus}
            maxLength={HUB_CHANNEL_LIMITS.focus}
            onChange={(event) => setFocus(event.target.value)}
            rows={3}
            placeholder="What this channel is for. The assistant keeps it in mind here."
            data-testid="channel-focus-input"
            className="mt-1 block w-full resize-none rounded-md border border-gray-700 bg-gray-950 px-2 py-1.5 text-[14px] text-gray-100 outline-none focus:border-sky-600"
          />
        </label>
        {reserved && (
          <p className="mt-2 text-[12px] text-amber-300">
            {MAIN_HUB_CHANNEL_NAME} is your main channel&apos;s name. Pick another.
          </p>
        )}
        {error && <p className="mt-2 text-[12px] text-red-300">{error}</p>}
        <div className="mt-4 flex justify-end gap-2">
          <button
            type="button"
            onClick={onCancel}
            className="rounded-md px-3 py-1.5 text-[13px] text-gray-300 hover:bg-gray-800"
          >
            Cancel
          </button>
          <button
            type="submit"
            disabled={!canSave}
            data-testid="channel-save"
            className="rounded-md bg-sky-600 px-3 py-1.5 text-[13px] font-medium text-white hover:bg-sky-500 disabled:opacity-50"
          >
            {saving ? 'Saving…' : channel ? 'Save' : 'Create'}
          </button>
        </div>
      </form>
    </div>
  );
}
