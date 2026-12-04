/**
 * Bring-your-own-key AI providers for the desktop app's editor features.
 * Shared by Electron main (which stores keys and calls providers) and the
 * desktop app's Settings page (which only ever sees the masked view below).
 */
export const AI_PROVIDER_IDS = ['anthropic', 'openai', 'gemini', 'custom'] as const;
export type AiProviderId = (typeof AI_PROVIDER_IDS)[number];

export const AI_PURPOSES = ['completion', 'edit'] as const;
export type AiPurpose = (typeof AI_PURPOSES)[number];

export const AI_PROVIDER_LABELS: Record<AiProviderId, string> = {
  anthropic: 'Anthropic',
  openai: 'OpenAI',
  gemini: 'Google Gemini',
  custom: 'OpenAI-compatible endpoint',
};

export function isAiProviderId(value: unknown): value is AiProviderId {
  return AI_PROVIDER_IDS.includes(value as AiProviderId);
}

export function isAiPurpose(value: unknown): value is AiPurpose {
  return AI_PURPOSES.includes(value as AiPurpose);
}

export type AiProviderErrorKind =
  | 'bad_key'
  | 'no_access'
  | 'rate_limited'
  | 'not_found'
  | 'network'
  | 'provider_error'
  | 'invalid_input'
  | 'storage_unavailable'
  /** The rest only come from the model gateway, never from Test. */
  | 'no_provider'
  | 'context_too_long'
  | 'timeout';

export interface AiProviderTestResult {
  ok: boolean;
  at: string;
  /** Plain-words outcome shown next to the Test button. */
  message: string;
  modelCount: number | null;
  errorKind: AiProviderErrorKind | null;
}

export interface AiProviderModels {
  completion: string | null;
  edit: string | null;
}

/** What the page may see about one provider. Never carries the key. */
export interface AiProviderView {
  id: AiProviderId;
  configured: boolean;
  /** First characters of the saved key, for recognising it. */
  keyPrefix: string | null;
  savedAt: string | null;
  /** Custom endpoint only. */
  baseUrl: string | null;
  displayName: string | null;
  lastTest: AiProviderTestResult | null;
  models: AiProviderModels;
}

export type AiProviderDefaults = Record<AiPurpose, AiProviderId | null>;

export interface AiProvidersState {
  /** False when the OS gives no secure storage; saving is refused. */
  available: boolean;
  unavailableReason: string | null;
  providers: AiProviderView[];
  defaults: AiProviderDefaults;
}

export type AiProvidersResult<T> =
  | ({ ok: true } & T)
  | { ok: false; error: string; errorKind: AiProviderErrorKind };

export interface AiProviderSaveInput {
  provider: AiProviderId;
  /** Omit to keep the saved key (custom endpoint edits). */
  key?: string;
  baseUrl?: string;
  displayName?: string;
}

/** Test with the saved key, or with a key and URL typed but not saved yet. */
export interface AiProviderTestInput {
  provider: AiProviderId;
  key?: string;
  baseUrl?: string;
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  if (LOOPBACK_HOSTS.has(host)) return true;
  if (host.endsWith('.localhost')) return true;
  return /^127(\.\d{1,3}){3}$/.test(host);
}

export type CustomBaseUrlCheck = { ok: true; url: string } | { ok: false; error: string };

/**
 * A custom OpenAI-compatible base URL: https, or plain http only for a
 * server on this computer (Ollama, LM Studio); never credentials, a query or
 * a fragment. Returns the URL without a trailing slash.
 */
export function validateCustomBaseUrl(raw: unknown): CustomBaseUrlCheck {
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (!text) return { ok: false, error: 'Enter the endpoint base URL.' };
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return { ok: false, error: 'That is not a valid URL.' };
  }
  if (url.username || url.password) {
    return { ok: false, error: 'Remove the user name and password from the URL.' };
  }
  if (url.search || url.hash) {
    return { ok: false, error: 'The base URL cannot have a query or fragment.' };
  }
  if (url.protocol === 'http:') {
    if (!isLoopbackHost(url.hostname)) {
      return {
        ok: false,
        error: 'Use https. Plain http is allowed only for a server on this computer.',
      };
    }
  } else if (url.protocol !== 'https:') {
    return { ok: false, error: 'Use an https URL.' };
  }
  return { ok: true, url: url.toString().replace(/\/+$/, '') };
}

/** True when both URLs parse and share scheme, host and port. A saved key is bound to its origin. */
export function sameOrigin(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch {
    return false;
  }
}

/** Requests and tokens the model gateway counted. No prompt or answer text is kept. */
export interface AiUsageTotals {
  requests: number;
  inputTokens: number;
  outputTokens: number;
  /** Part of inputTokens the provider served from its prompt cache. */
  cachedInputTokens: number;
  errors: number;
}

export interface AiUsageBreakdown {
  model: string;
  purpose: AiPurpose;
  today: AiUsageTotals;
  last30Days: AiUsageTotals;
}

export interface AiProviderUsage {
  provider: AiProviderId;
  today: AiUsageTotals;
  last30Days: AiUsageTotals;
  /** Per model and purpose, busiest first. */
  breakdown: AiUsageBreakdown[];
}

export interface AiUsageSummary {
  /** Local date of today's bucket, YYYY-MM-DD. */
  today: string;
  /** Only providers with any use in the last 30 days. */
  providers: AiProviderUsage[];
}
