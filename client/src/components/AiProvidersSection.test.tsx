import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import AiProvidersSection from './AiProvidersSection';

function view(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    configured: false,
    keyPrefix: null,
    savedAt: null,
    baseUrl: null,
    displayName: null,
    lastTest: null,
    models: { completion: null, edit: null },
    ...overrides,
  };
}

function state(overrides: Record<string, unknown> = {}) {
  return {
    ok: true,
    available: true,
    unavailableReason: null,
    providers: [
      view('anthropic', {
        configured: true,
        keyPrefix: 'sk-ant-api03',
        savedAt: '2026-12-01T00:00:00.000Z',
        models: { completion: 'claude-x', edit: null },
      }),
      view('openai'),
      view('gemini'),
      view('custom'),
    ],
    defaults: { completion: 'anthropic', edit: 'anthropic' },
    ...overrides,
  };
}

let bridge: Record<string, ReturnType<typeof vi.fn>>;

beforeEach(() => {
  bridge = {
    list: vi.fn().mockResolvedValue(state()),
    save: vi.fn(),
    remove: vi.fn(),
    test: vi.fn(),
    models: vi.fn().mockResolvedValue({ ok: true, models: [] }),
    setModels: vi.fn(),
    setDefaults: vi.fn(),
    usage: vi.fn().mockResolvedValue({ ok: true, usage: { today: '2026-12-04', providers: [] } }),
    resetUsage: vi.fn(),
  };
  (window as any).electronAPI = { isElectron: true, aiProviders: bridge };
  vi.spyOn(window, 'confirm').mockReturnValue(true);
});
afterEach(() => {
  cleanup();
  delete (window as any).electronAPI;
});

describe('AiProvidersSection', () => {
  it('says code context goes to the chosen provider and shows usage', async () => {
    render(<AiProvidersSection />);
    expect((await screen.findByTestId('ai-providers-privacy')).textContent).toContain(
      'sent to the provider chosen',
    );
    expect(await screen.findByTestId('ai-usage-empty')).toBeTruthy();
    expect(bridge.usage).toHaveBeenCalled();
  });

  it('shows only the masked prefix of a saved key', async () => {
    render(<AiProvidersSection />);
    const key = await screen.findByTestId('ai-provider-anthropic-key');
    expect(key).toHaveTextContent('Saved key sk-ant-api03...');
    expect(screen.getByTestId('ai-provider-openai-key')).toHaveTextContent('No key saved');
    expect(screen.getByTestId('ai-default-completion')).toHaveValue('anthropic');
  });

  it('saves a typed key and clears the field', async () => {
    const saved = state({
      providers: [
        view('anthropic'),
        view('openai', { configured: true, keyPrefix: 'sk-proj-abcd' }),
        view('gemini'),
        view('custom'),
      ],
    });
    bridge.save.mockResolvedValue({ ok: true, provider: saved.providers[1], state: saved });
    render(<AiProvidersSection />);
    const input = await screen.findByTestId('ai-provider-openai-input');
    fireEvent.change(input, { target: { value: 'sk-proj-abcdefghijklmnop' } });
    fireEvent.click(
      screen.getByTestId('ai-provider-openai').querySelector('button') as HTMLButtonElement,
    );
    await waitFor(() =>
      expect(bridge.save).toHaveBeenCalledWith({
        provider: 'openai',
        key: 'sk-proj-abcdefghijklmnop',
      }),
    );
    await waitFor(() => expect(input).toHaveValue(''));
    expect(screen.getByTestId('ai-provider-openai-key')).toHaveTextContent('sk-proj-abcd...');
  });

  it('says why and disables saving when secure storage is unavailable', async () => {
    bridge.list.mockResolvedValue(
      state({ available: false, unavailableReason: 'No secure credential storage here.' }),
    );
    render(<AiProvidersSection />);
    expect(await screen.findByTestId('ai-providers-storage-unavailable')).toHaveTextContent(
      'No secure credential storage here.',
    );
    expect(screen.getByTestId('ai-provider-openai-input')).toBeDisabled();
    const save = screen.getAllByRole('button', { name: 'Save' });
    for (const b of save) expect(b).toBeDisabled();
  });

  it('shows the Test result in plain words', async () => {
    bridge.test.mockResolvedValue({
      ok: false,
      error: 'The provider rejected the key.',
      errorKind: 'bad_key',
    });
    render(<AiProvidersSection />);
    await screen.findByTestId('ai-provider-anthropic');
    fireEvent.click(screen.getAllByRole('button', { name: 'Test' })[0]);
    expect(await screen.findByTestId('ai-provider-anthropic-test')).toHaveTextContent(
      'The provider rejected the key.',
    );
    expect(bridge.test).toHaveBeenCalledWith({ provider: 'anthropic' });
  });

  it('deletes a saved key', async () => {
    bridge.remove.mockResolvedValue({
      ok: true,
      removed: true,
      state: state({
        providers: [view('anthropic'), view('openai'), view('gemini'), view('custom')],
      }),
    });
    render(<AiProvidersSection />);
    await screen.findByTestId('ai-provider-anthropic');
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(bridge.remove).toHaveBeenCalledWith('anthropic'));
    await waitFor(() =>
      expect(screen.getByTestId('ai-provider-anthropic-key')).toHaveTextContent('No key saved'),
    );
  });

  it('drops the loaded model list when the key is replaced', async () => {
    bridge.models.mockResolvedValueOnce({ ok: true, models: ['old-model'] });
    const replaced = state({
      providers: [
        view('anthropic', {
          configured: true,
          keyPrefix: 'sk-ant-api03',
          savedAt: '2026-12-02T00:00:00.000Z',
        }),
        view('openai'),
        view('gemini'),
        view('custom'),
      ],
    });
    bridge.save.mockResolvedValue({ ok: true, provider: replaced.providers[0], state: replaced });
    render(<AiProvidersSection />);
    fireEvent.focus(await screen.findByTestId('ai-model-anthropic-completion'));
    await waitFor(() =>
      expect(
        document.querySelector('#ai-models-anthropic option[value="old-model"]'),
      ).not.toBeNull(),
    );
    fireEvent.change(screen.getByTestId('ai-provider-anthropic-input'), {
      target: { value: 'sk-ant-api03-replacement0000' },
    });
    fireEvent.click(screen.getAllByRole('button', { name: 'Save' })[0]);
    await waitFor(() => expect(bridge.save).toHaveBeenCalled());
    await waitFor(() =>
      expect(document.querySelector('#ai-models-anthropic option[value="old-model"]')).toBeNull(),
    );
    bridge.models.mockResolvedValueOnce({ ok: true, models: ['new-model'] });
    fireEvent.focus(screen.getByTestId('ai-model-anthropic-completion'));
    await waitFor(() =>
      expect(
        document.querySelector('#ai-models-anthropic option[value="new-model"]'),
      ).not.toBeNull(),
    );
    expect(bridge.models).toHaveBeenCalledTimes(2);
  });

  it('ignores a model list that arrives after the key was replaced', async () => {
    let release!: (v: unknown) => void;
    bridge.models.mockReturnValueOnce(new Promise((r) => (release = r)));
    const replaced = state({
      providers: [
        view('anthropic', {
          configured: true,
          keyPrefix: 'sk-ant-api03',
          savedAt: '2026-12-02T00:00:00.000Z',
        }),
        view('openai'),
        view('gemini'),
        view('custom'),
      ],
    });
    bridge.save.mockResolvedValue({ ok: true, provider: replaced.providers[0], state: replaced });
    render(<AiProvidersSection />);
    fireEvent.focus(await screen.findByTestId('ai-model-anthropic-completion'));
    fireEvent.change(screen.getByTestId('ai-provider-anthropic-input'), {
      target: { value: 'sk-ant-api03-replacement0000' },
    });
    fireEvent.click(screen.getAllByRole('button', { name: 'Save' })[0]);
    await waitFor(() => expect(bridge.save).toHaveBeenCalled());
    await waitFor(() => expect(screen.getByTestId('ai-provider-anthropic-input')).toHaveValue(''));
    release({ ok: true, models: ['stale-model'] });
    await new Promise((r) => setTimeout(r, 10));
    expect(document.querySelector('#ai-models-anthropic option[value="stale-model"]')).toBeNull();
  });

  it('points elsewhere outside the desktop app', () => {
    delete (window as any).electronAPI;
    render(<AiProvidersSection />);
    expect(screen.getByTestId('ai-providers-unavailable')).toBeInTheDocument();
  });
});
