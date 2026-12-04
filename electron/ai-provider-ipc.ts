/**
 * IPC for Settings > AI providers. Only the desktop app's own local UI may
 * call these (never a remote Hub page or a Code mode panel); main checks the
 * sender on every call. No response carries a key: the page gets the masked
 * view from the store and scrubbed error text.
 */
import {
  AI_PURPOSES,
  isAiProviderId,
  type AiProviderErrorKind,
  type AiProviderId,
  type AiPurpose,
} from '../shared/utils/aiProviders.js';
import { KEYSTORE_UNAVAILABLE_MESSAGE, KeystoreUnavailableError } from './key-cipher.js';
import { scrubSecrets, type AiProviderGateway } from './ai-provider-auth.js';
import { AiProviderInputError, type AiProviderStore } from './ai-provider-store.js';
import type { AiUsageStore } from './ai-usage-store.js';

export const AI_PROVIDER_CHANNELS = {
  list: 'ai-providers:list',
  save: 'ai-providers:save',
  remove: 'ai-providers:delete',
  test: 'ai-providers:test',
  models: 'ai-providers:models',
  setModels: 'ai-providers:set-models',
  setDefaults: 'ai-providers:set-defaults',
  usage: 'ai-providers:usage',
  resetUsage: 'ai-providers:reset-usage',
} as const;

export interface IpcSenderEvent {
  sender: { id: number };
  senderFrame?: { origin?: string } | null;
}

export interface IpcMainLike {
  handle(channel: string, listener: (event: IpcSenderEvent, ...args: unknown[]) => unknown): void;
}

const REFUSED = {
  ok: false as const,
  error: 'AI provider settings are only available in the desktop app.',
  errorKind: 'invalid_input' as AiProviderErrorKind,
};

function fail(errorKind: AiProviderErrorKind, error: string) {
  return { ok: false as const, error, errorKind };
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
}

function providerArg(value: unknown): AiProviderId {
  if (!isAiProviderId(value)) throw new AiProviderInputError('Unknown provider.');
  return value;
}

/** Text of a payload field, or undefined; anything else is rejected. */
function optionalText(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw new AiProviderInputError('Expected text.');
  return value;
}

export function registerAiProviderIpc(opts: {
  ipcMain: IpcMainLike;
  isAllowedSender: (event: IpcSenderEvent) => boolean;
  store: AiProviderStore;
  gateway: AiProviderGateway;
  usage: Pick<AiUsageStore, 'summary' | 'reset'>;
}): void {
  const { ipcMain, isAllowedSender, store, gateway, usage } = opts;

  function handle(
    channel: string,
    run: (payload: unknown) => unknown,
    keyOf: (payload: unknown) => string | null = () => null,
  ) {
    ipcMain.handle(channel, async (event, payload) => {
      let allowed = false;
      try {
        allowed = isAllowedSender(event);
      } catch {
        allowed = false;
      }
      if (!allowed) return REFUSED;
      try {
        return await run(payload);
      } catch (err) {
        if (err instanceof KeystoreUnavailableError) {
          return fail('storage_unavailable', KEYSTORE_UNAVAILABLE_MESSAGE);
        }
        if (err instanceof AiProviderInputError) return fail('invalid_input', err.message);
        const message = err instanceof Error ? err.message : String(err);
        return fail('provider_error', scrubSecrets(message, keyOf(payload)));
      }
    });
  }

  const typedKey = (payload: unknown) => {
    const key = record(payload).key;
    return typeof key === 'string' && key.trim() ? key.trim() : null;
  };

  handle(AI_PROVIDER_CHANNELS.list, () => ({ ok: true, ...store.state() }));

  handle(
    AI_PROVIDER_CHANNELS.save,
    (payload) => {
      const p = record(payload);
      const provider = store.save({
        provider: providerArg(p.provider),
        key: optionalText(p.key),
        baseUrl: optionalText(p.baseUrl),
        displayName: optionalText(p.displayName),
      });
      return { ok: true, provider, state: store.state() };
    },
    typedKey,
  );

  handle(AI_PROVIDER_CHANNELS.remove, (payload) => {
    const removed = store.remove(providerArg(record(payload).provider));
    return { ok: true, removed, state: store.state() };
  });

  handle(
    AI_PROVIDER_CHANNELS.test,
    (payload) => {
      const p = record(payload);
      return gateway.test({
        provider: providerArg(p.provider),
        key: optionalText(p.key),
        baseUrl: optionalText(p.baseUrl),
      });
    },
    typedKey,
  );

  handle(AI_PROVIDER_CHANNELS.models, (payload) =>
    gateway.listModels(providerArg(record(payload).provider)),
  );

  handle(AI_PROVIDER_CHANNELS.setModels, (payload) => {
    const p = record(payload);
    const id = providerArg(p.provider);
    const models: Partial<Record<AiPurpose, unknown>> = {};
    for (const purpose of AI_PURPOSES) if (purpose in p) models[purpose] = p[purpose];
    const provider = store.setModels(id, models);
    if (!provider) return fail('invalid_input', 'Save that provider first.');
    return { ok: true, provider };
  });

  handle(AI_PROVIDER_CHANNELS.setDefaults, (payload) => {
    const p = record(payload);
    const defaults: Partial<Record<AiPurpose, AiProviderId | null>> = {};
    for (const purpose of AI_PURPOSES) {
      if (!(purpose in p)) continue;
      defaults[purpose] = p[purpose] === null ? null : providerArg(p[purpose]);
    }
    return { ok: true, defaults: store.setDefaults(defaults) };
  });

  handle(AI_PROVIDER_CHANNELS.usage, () => ({ ok: true, usage: usage.summary() }));

  handle(AI_PROVIDER_CHANNELS.resetUsage, (payload) => {
    const provider = record(payload).provider;
    usage.reset(provider === undefined || provider === null ? undefined : providerArg(provider));
    return { ok: true, usage: usage.summary() };
  });
}
