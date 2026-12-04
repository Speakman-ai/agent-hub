import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import ReviewerFallbackSelect from './ReviewerFallbackSelect';

const modelConfig = {
  engineValidModels: {
    'claude-code': ['claude-opus', 'claude-sonnet'],
    'codex-cli': ['gpt-5-codex'],
    'gemini-cli': [],
  },
};

describe('<ReviewerFallbackSelect>', () => {
  it('saves an engine and model as the fallback', async () => {
    const onSave = vi.fn().mockResolvedValue(undefined);
    render(<ReviewerFallbackSelect value={null} modelConfig={modelConfig} onSave={onSave} />);
    const engine = screen.getByTestId('reviewer-fallback-engine') as HTMLSelectElement;
    // Engines without models are not offered.
    expect(Array.from(engine.options).map((o) => o.value)).toEqual([
      '',
      'claude-code',
      'codex-cli',
    ]);
    const save = screen.getByTestId('reviewer-fallback-save') as HTMLButtonElement;
    fireEvent.change(engine, { target: { value: 'codex-cli' } });
    // An engine with no model picked cannot be saved.
    expect(save.disabled).toBe(true);
    fireEvent.change(screen.getByTestId('reviewer-fallback-model'), {
      target: { value: 'gpt-5-codex' },
    });
    fireEvent.click(save);
    await waitFor(() =>
      expect(onSave).toHaveBeenCalledWith({ engine: 'codex-cli', model: 'gpt-5-codex' }),
    );
    expect(await screen.findByText('Saved')).toBeTruthy();
  });

  it('clears the fallback when None is saved', async () => {
    const onSave = vi.fn().mockResolvedValue(undefined);
    render(
      <ReviewerFallbackSelect
        value={{ engine: 'claude-code', model: 'claude-sonnet' }}
        modelConfig={modelConfig}
        onSave={onSave}
      />,
    );
    fireEvent.change(screen.getByTestId('reviewer-fallback-engine'), { target: { value: '' } });
    fireEvent.click(screen.getByTestId('reviewer-fallback-save'));
    await waitFor(() => expect(onSave).toHaveBeenCalledWith(null));
  });

  it('shows the save error', async () => {
    const onSave = vi.fn().mockRejectedValue(new Error('Invalid reviewFallback.engine'));
    render(<ReviewerFallbackSelect value={null} modelConfig={modelConfig} onSave={onSave} />);
    fireEvent.change(screen.getByTestId('reviewer-fallback-engine'), {
      target: { value: 'claude-code' },
    });
    fireEvent.change(screen.getByTestId('reviewer-fallback-model'), {
      target: { value: 'claude-opus' },
    });
    fireEvent.click(screen.getByTestId('reviewer-fallback-save'));
    expect(await screen.findByText('Invalid reviewFallback.engine')).toBeTruthy();
  });
});
