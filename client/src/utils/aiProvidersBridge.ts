import type {
  AiProviderDefaults,
  AiProviderId,
  AiProviderSaveInput,
  AiProvidersResult,
  AiProvidersState,
  AiProviderTestInput,
  AiProviderTestResult,
  AiProviderView,
  AiPurpose,
} from '@shared/utils/aiProviders';

/** What the desktop app's preload exposes as `window.electronAPI.aiProviders`. */
export interface AiProvidersBridge {
  list(): Promise<AiProvidersResult<AiProvidersState>>;
  save(
    input: AiProviderSaveInput,
  ): Promise<AiProvidersResult<{ provider: AiProviderView; state: AiProvidersState }>>;
  remove(
    provider: AiProviderId,
  ): Promise<AiProvidersResult<{ removed: boolean; state: AiProvidersState }>>;
  test(input: AiProviderTestInput): Promise<
    AiProvidersResult<{
      modelCount: number;
      models: string[];
      result: AiProviderTestResult;
      provider: AiProviderView;
    }>
  >;
  models(provider: AiProviderId): Promise<AiProvidersResult<{ models: string[] }>>;
  setModels(
    input: { provider: AiProviderId } & Partial<Record<AiPurpose, string | null>>,
  ): Promise<AiProvidersResult<{ provider: AiProviderView }>>;
  setDefaults(
    input: Partial<AiProviderDefaults>,
  ): Promise<AiProvidersResult<{ defaults: AiProviderDefaults }>>;
}

/** The bridge, present only in the desktop app's own local UI. */
export function aiProvidersBridge(): AiProvidersBridge | null {
  if (typeof window === 'undefined') return null;
  return window.electronAPI?.aiProviders ?? null;
}
