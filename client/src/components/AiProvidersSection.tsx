import { useCallback, useEffect, useRef, useState } from 'react';
import { Loader2 } from 'lucide-react';
import {
  AI_PROVIDER_LABELS,
  AI_PURPOSES,
  sameOrigin,
  type AiProviderId,
  type AiProvidersState,
  type AiProviderView,
  type AiPurpose,
} from '@shared/utils/aiProviders';
import { aiProvidersBridge, type AiProvidersBridge } from '../utils/aiProvidersBridge';
import AiUsagePanel from './AiUsagePanel';

const PURPOSE_LABELS: Record<AiPurpose, string> = {
  completion: 'Tab completions',
  edit: 'Inline edit',
};

const KEY_PLACEHOLDERS: Record<AiProviderId, string> = {
  anthropic: 'sk-ant-...',
  openai: 'sk-...',
  gemini: 'Gemini API key',
  custom: 'Optional for local servers',
};

function formatDate(iso: string | null): string {
  if (!iso) return '';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleString();
}

function providerTitle(p: AiProviderView): string {
  return p.id === 'custom' && p.displayName ? p.displayName : AI_PROVIDER_LABELS[p.id];
}

const inputClass =
  'w-full rounded-md border border-gray-700 bg-gray-900 px-2 py-1.5 text-sm text-gray-100 placeholder-gray-500 focus:border-blue-500 focus:outline-none disabled:opacity-50';
const buttonClass =
  'rounded-md border border-gray-700 px-3 py-1.5 text-sm text-gray-200 hover:bg-gray-800 disabled:opacity-50';

function ModelField({
  provider,
  purpose,
  value,
  models,
  disabled,
  onFocus,
  onCommit,
}: {
  provider: AiProviderId;
  purpose: AiPurpose;
  value: string | null;
  models: string[] | null;
  disabled: boolean;
  onFocus: () => void;
  onCommit: (model: string | null) => void;
}) {
  const [draft, setDraft] = useState(value ?? '');
  useEffect(() => setDraft(value ?? ''), [value]);
  const listId = `ai-models-${provider}`;
  const commit = () => {
    const next = draft.trim() || null;
    if (next !== (value ?? null)) onCommit(next);
  };
  return (
    <label className="block text-xs text-gray-400">
      {PURPOSE_LABELS[purpose]} model
      <input
        className={`${inputClass} mt-1`}
        list={listId}
        value={draft}
        disabled={disabled}
        placeholder={models && models.length === 0 ? 'Type a model name' : 'Pick or type a model'}
        data-testid={`ai-model-${provider}-${purpose}`}
        onFocus={onFocus}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === 'Enter') commit();
        }}
      />
    </label>
  );
}

function ProviderRow({
  bridge,
  provider,
  available,
  onState,
  onProvider,
}: {
  bridge: AiProvidersBridge;
  provider: AiProviderView;
  available: boolean;
  onState: (state: AiProvidersState) => void;
  onProvider: (provider: AiProviderView) => void;
}) {
  const id = provider.id;
  const [key, setKey] = useState('');
  const [baseUrl, setBaseUrl] = useState(provider.baseUrl ?? '');
  const [displayName, setDisplayName] = useState(provider.displayName ?? '');
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [testMessage, setTestMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [models, setModels] = useState<string[] | null>(null);

  // The model list belongs to one saved configuration. A save or delete
  // changes savedAt, which drops the list and ignores any request already
  // in flight for the old one.
  const generation = useRef(0);
  useEffect(() => {
    generation.current += 1;
    setModels(null);
  }, [provider.savedAt, provider.baseUrl, provider.configured]);

  useEffect(() => setBaseUrl(provider.baseUrl ?? ''), [provider.baseUrl]);
  useEffect(() => setDisplayName(provider.displayName ?? ''), [provider.displayName]);

  const draft = () => ({
    provider: id,
    ...(key.trim() ? { key: key.trim() } : {}),
    ...(id === 'custom' ? { baseUrl: baseUrl.trim() } : {}),
  });

  async function save() {
    setBusy('save');
    setError(null);
    setTestMessage(null);
    try {
      const res = await bridge.save({
        ...draft(),
        ...(id === 'custom' ? { displayName: displayName.trim() } : {}),
      });
      if (!res.ok) {
        setError(res.error);
        return;
      }
      setKey('');
      onState(res.state);
    } finally {
      setBusy(null);
    }
  }

  async function test() {
    setBusy('test');
    setError(null);
    setTestMessage(null);
    const started = generation.current;
    try {
      const res = await bridge.test(draft());
      if (started !== generation.current) return;
      if (!res.ok) {
        setTestMessage({ ok: false, text: res.error });
        return;
      }
      setModels(res.models);
      setTestMessage({ ok: true, text: res.result.message });
      if (provider.configured) onProvider(res.provider);
    } finally {
      setBusy(null);
    }
  }

  async function remove() {
    if (!window.confirm(`Delete the saved ${AI_PROVIDER_LABELS[id]} key from this computer?`)) {
      return;
    }
    setBusy('delete');
    setError(null);
    setTestMessage(null);
    try {
      const res = await bridge.remove(id);
      if (!res.ok) {
        setError(res.error);
        return;
      }
      setModels(null);
      onState(res.state);
    } finally {
      setBusy(null);
    }
  }

  async function loadModels() {
    if (models !== null || !provider.configured) return;
    const started = generation.current;
    setModels([]);
    const res = await bridge.models(id);
    if (started === generation.current) setModels(res.ok ? res.models : []);
  }

  async function commitModel(purpose: AiPurpose, model: string | null) {
    setError(null);
    const res = await bridge.setModels({ provider: id, [purpose]: model });
    if (!res.ok) setError(res.error);
    else onProvider(res.provider);
  }

  const shownResult =
    testMessage ??
    (provider.lastTest ? { ok: provider.lastTest.ok, text: provider.lastTest.message } : null);

  return (
    <div
      className="space-y-3 rounded-lg border border-gray-800 bg-gray-900/40 p-3"
      data-testid={`ai-provider-${id}`}
    >
      <div className="flex items-start justify-between gap-3">
        <div>
          <div className="text-sm font-medium text-gray-100">{providerTitle(provider)}</div>
          <div className="text-xs text-gray-400" data-testid={`ai-provider-${id}-key`}>
            {provider.keyPrefix
              ? `Saved key ${provider.keyPrefix}... (saved ${formatDate(provider.savedAt)})`
              : provider.configured
                ? `Saved without a key (saved ${formatDate(provider.savedAt)})`
                : 'No key saved'}
          </div>
        </div>
      </div>

      {id === 'custom' && (
        <div className="grid gap-2 sm:grid-cols-2">
          <label className="block text-xs text-gray-400">
            Base URL
            <input
              className={`${inputClass} mt-1`}
              value={baseUrl}
              placeholder="https://api.example.com/v1"
              disabled={!available}
              data-testid="ai-provider-custom-url"
              onChange={(e) => setBaseUrl(e.target.value)}
            />
          </label>
          <label className="block text-xs text-gray-400">
            Name (optional)
            <input
              className={`${inputClass} mt-1`}
              value={displayName}
              placeholder="My model server"
              disabled={!available}
              onChange={(e) => setDisplayName(e.target.value)}
            />
          </label>
        </div>
      )}

      {id === 'custom' &&
        provider.keyPrefix &&
        baseUrl.trim() &&
        !sameOrigin(baseUrl.trim(), provider.baseUrl) && (
          <p className="text-xs text-amber-300" data-testid="ai-provider-custom-origin-note">
            The saved key is not used for a different server. Enter the key for this server, or
            leave it empty if it needs none.
          </p>
        )}

      <div className="flex flex-wrap items-end gap-2">
        <label className="block min-w-[14rem] flex-1 text-xs text-gray-400">
          {provider.keyPrefix ? 'Replace API key' : 'API key'}
          <input
            type="password"
            autoComplete="off"
            spellCheck={false}
            className={`${inputClass} mt-1`}
            value={key}
            placeholder={KEY_PLACEHOLDERS[id]}
            disabled={!available}
            data-testid={`ai-provider-${id}-input`}
            onChange={(e) => setKey(e.target.value)}
          />
        </label>
        <button
          type="button"
          className={buttonClass}
          disabled={!available || busy !== null}
          onClick={() => void save()}
        >
          {busy === 'save' ? 'Saving...' : 'Save'}
        </button>
        <button
          type="button"
          className={buttonClass}
          disabled={busy !== null || (!provider.configured && !key.trim() && id !== 'custom')}
          onClick={() => void test()}
        >
          {busy === 'test' ? 'Testing...' : 'Test'}
        </button>
        {provider.configured && (
          <button
            type="button"
            className={`${buttonClass} text-red-300`}
            disabled={busy !== null}
            onClick={() => void remove()}
          >
            Delete
          </button>
        )}
      </div>

      {shownResult && (
        <p
          className={`text-xs ${shownResult.ok ? 'text-emerald-300' : 'text-amber-300'}`}
          data-testid={`ai-provider-${id}-test`}
        >
          {shownResult.text}
        </p>
      )}
      {error && (
        <p role="alert" className="text-xs text-red-300">
          {error}
        </p>
      )}

      {provider.configured && (
        <div className="grid gap-2 sm:grid-cols-2">
          {AI_PURPOSES.map((purpose) => (
            <ModelField
              key={purpose}
              provider={id}
              purpose={purpose}
              value={provider.models[purpose]}
              models={models}
              disabled={busy !== null}
              onFocus={() => void loadModels()}
              onCommit={(model) => void commitModel(purpose, model)}
            />
          ))}
          <datalist id={`ai-models-${id}`}>
            {(models ?? []).map((m) => (
              <option key={m} value={m} />
            ))}
          </datalist>
        </div>
      )}
    </div>
  );
}

export default function AiProvidersSection() {
  const bridge = aiProvidersBridge();
  const [state, setState] = useState<AiProvidersState | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!bridge) return;
    const res = await bridge.list();
    if (res.ok) {
      setState(res);
      setError(null);
    } else {
      setError(res.error);
    }
  }, [bridge]);

  useEffect(() => {
    void load();
  }, [load]);

  if (!bridge) {
    return (
      <p className="text-sm text-gray-500" data-testid="ai-providers-unavailable">
        AI providers are set up in the Agent Hub desktop app.
      </p>
    );
  }

  async function setDefault(purpose: AiPurpose, provider: AiProviderId | null) {
    if (!bridge) return;
    const res = await bridge.setDefaults({ [purpose]: provider });
    if (!res.ok) setError(res.error);
    else setState((prev) => (prev ? { ...prev, defaults: res.defaults } : prev));
  }

  const configured = state?.providers.filter((p) => p.configured) ?? [];

  return (
    <div className="space-y-4" data-testid="ai-providers">
      <div>
        <h3 className="text-lg font-semibold">AI providers</h3>
        <p className="text-sm text-gray-400">
          API keys for Tab completions and inline edit in the Code mode editor. Keys stay on this
          computer, encrypted in its keychain, and requests go straight from this computer to the
          provider. They are never sent to an Agent Hub server.
        </p>
        <p className="mt-1 text-sm text-gray-400" data-testid="ai-providers-privacy">
          When Tab completions or inline edit are on, code from the open file is sent to the
          provider chosen for that feature.
        </p>
      </div>

      {error && (
        <div
          role="alert"
          className="rounded-lg border border-red-800 bg-red-950/40 px-3 py-2 text-sm text-red-300"
        >
          {error}
        </div>
      )}

      {state === null && !error && (
        <div className="flex items-center gap-2 text-sm text-gray-400">
          <Loader2 size={14} className="animate-spin" /> Loading AI providers...
        </div>
      )}

      {state && !state.available && (
        <div
          role="status"
          className="rounded-lg border border-amber-800 bg-amber-950/30 px-3 py-2 text-sm text-amber-200"
          data-testid="ai-providers-storage-unavailable"
        >
          {state.unavailableReason ??
            'This computer has no secure credential storage, so keys cannot be saved.'}
        </div>
      )}

      {state && (
        <>
          <div className="grid gap-3 rounded-lg border border-gray-800 p-3 sm:grid-cols-2">
            {AI_PURPOSES.map((purpose) => {
              const chosen = state.providers.find((p) => p.id === state.defaults[purpose]);
              return (
                <label key={purpose} className="block text-xs text-gray-400">
                  {PURPOSE_LABELS[purpose]} use
                  <select
                    className={`${inputClass} mt-1`}
                    value={state.defaults[purpose] ?? ''}
                    disabled={configured.length === 0}
                    data-testid={`ai-default-${purpose}`}
                    onChange={(e) =>
                      void setDefault(purpose, (e.target.value || null) as AiProviderId | null)
                    }
                  >
                    <option value="">None</option>
                    {configured.map((p) => (
                      <option key={p.id} value={p.id}>
                        {providerTitle(p)}
                      </option>
                    ))}
                  </select>
                  <span className="mt-1 block text-gray-500">
                    {chosen
                      ? chosen.models[purpose]
                        ? `Model: ${chosen.models[purpose]}`
                        : 'Pick a model for this provider below.'
                      : 'Off until a provider is chosen.'}
                  </span>
                </label>
              );
            })}
          </div>

          {state.providers.map((p) => (
            <ProviderRow
              key={p.id}
              bridge={bridge}
              provider={p}
              available={state.available}
              onState={setState}
              onProvider={(next) =>
                setState((prev) =>
                  prev
                    ? {
                        ...prev,
                        providers: prev.providers.map((x) => (x.id === next.id ? next : x)),
                      }
                    : prev,
                )
              }
            />
          ))}

          <AiUsagePanel
            bridge={bridge}
            providerNames={Object.fromEntries(state.providers.map((p) => [p.id, providerTitle(p)]))}
          />
        </>
      )}
    </div>
  );
}
