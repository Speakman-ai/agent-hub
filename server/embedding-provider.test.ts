import { describe, it, expect } from 'vitest';
import { resolveEmbeddingProvider } from './embedding-provider.js';

describe('resolveEmbeddingProvider', () => {
  const noEnv = {} as NodeJS.ProcessEnv;

  it('auto picks Gemini when a key is configured in config', () => {
    expect(resolveEmbeddingProvider({ embeddingProvider: 'auto', geminiApiKey: 'k' }, noEnv)).toBe(
      'gemini',
    );
  });

  it('auto picks Gemini when the key only comes from GEMINI_API_KEY', () => {
    expect(
      resolveEmbeddingProvider({ embeddingProvider: 'auto', geminiApiKey: null }, {
        GEMINI_API_KEY: 'k',
      } as NodeJS.ProcessEnv),
    ).toBe('gemini');
  });

  it('auto falls back to the local model without a key', () => {
    expect(resolveEmbeddingProvider({ embeddingProvider: 'auto', geminiApiKey: null }, noEnv)).toBe(
      'local',
    );
    expect(resolveEmbeddingProvider({}, noEnv)).toBe('local');
  });

  it('local wins over a configured Gemini key', () => {
    expect(resolveEmbeddingProvider({ embeddingProvider: 'local', geminiApiKey: 'k' }, noEnv)).toBe(
      'local',
    );
  });

  it('gemini without a key turns embeddings off instead of switching to local', () => {
    expect(
      resolveEmbeddingProvider({ embeddingProvider: 'gemini', geminiApiKey: null }, noEnv),
    ).toBe('off');
    expect(
      resolveEmbeddingProvider({ embeddingProvider: 'gemini', geminiApiKey: 'k' }, noEnv),
    ).toBe('gemini');
  });

  it('off disables embeddings even with a key', () => {
    expect(resolveEmbeddingProvider({ embeddingProvider: 'off', geminiApiKey: 'k' }, noEnv)).toBe(
      'off',
    );
  });

  it('treats unknown values and casing as auto', () => {
    expect(resolveEmbeddingProvider({ embeddingProvider: ' LOCAL ' }, noEnv)).toBe('local');
    expect(resolveEmbeddingProvider({ embeddingProvider: 'bogus' }, noEnv)).toBe('local');
  });
});
