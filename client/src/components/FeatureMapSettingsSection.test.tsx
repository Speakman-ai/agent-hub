import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { FeatureEntry } from '@shared/utils/featureMap';
import FeatureMapSettingsSection, {
  FEATURE_MAP_EXAMPLE,
  featureMapSaveError,
} from './FeatureMapSettingsSection';
import { api } from '../utils/api';

(vi as any).mock('../utils/api.js', () => ({
  api: {
    getFeatureMap: vi.fn(),
    putFeatureMap: vi.fn(),
  },
}));

const getFeatureMapMock = vi.mocked(api.getFeatureMap);
const putFeatureMapMock = vi.mocked(api.putFeatureMap);

function feature(id: string, extra: Partial<FeatureEntry> = {}): FeatureEntry {
  return {
    id,
    name: `Feature ${id}`,
    aliases: [],
    description: null,
    route: `/${id}`,
    steps: ['Open it', 'Click it'],
    proof: ['It works'],
    paths: [],
    ...extra,
  };
}

function invalidError(line: number | null, path: string | null) {
  const err = new Error('400: feature_map_invalid') as Error & { status: number; body: unknown };
  err.status = 400;
  err.body = { error: 'feature_map_invalid', message: 'steps must be a list', line, path };
  return err;
}

describe('FeatureMapSettingsSection', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('lists parsed features and shows the raw YAML', async () => {
    getFeatureMapMock.mockResolvedValue({
      project_id: 'proj',
      path: '.agent-hub/features.yaml',
      exists: true,
      content: 'version: 1\nfeatures: []\n',
      features: [feature('board'), feature('settings', { route: null, steps: ['One'] })],
      error: null,
    });
    render(<FeatureMapSettingsSection projectId="proj" />);

    const row = await screen.findByTestId('feature-map-row-board');
    expect(row).toHaveTextContent('Feature board');
    expect(row).toHaveTextContent('/board');
    expect(row).toHaveTextContent('2');
    expect(screen.getByTestId('feature-map-row-settings')).toHaveTextContent('1');
    expect(screen.getByTestId('feature-map-content')).toHaveValue('version: 1\nfeatures: []\n');
    expect(getFeatureMapMock).toHaveBeenCalledWith('proj');
  });

  it('prefills the example when the file does not exist', async () => {
    getFeatureMapMock.mockResolvedValue({
      project_id: 'proj',
      path: '.agent-hub/features.yaml',
      exists: false,
      content: null,
      features: [],
      error: null,
    });
    render(<FeatureMapSettingsSection projectId="proj" />);
    expect(await screen.findByTestId('feature-map-missing')).toBeInTheDocument();
    expect(screen.getByTestId('feature-map-content')).toHaveValue(FEATURE_MAP_EXAMPLE);
  });

  it('shows the parse error from a malformed file', async () => {
    getFeatureMapMock.mockResolvedValue({
      project_id: 'proj',
      path: '.agent-hub/features.yaml',
      exists: true,
      content: 'features: [',
      features: [],
      error: { message: 'Unexpected end', line: 1, path: null },
    });
    render(<FeatureMapSettingsSection projectId="proj" />);
    expect(await screen.findByTestId('feature-map-parse-error')).toHaveTextContent(
      'Unexpected end (line 1)',
    );
  });

  it('saves the edited YAML and surfaces a 400 validation error with its line and path', async () => {
    getFeatureMapMock.mockResolvedValue({
      project_id: 'proj',
      path: '.agent-hub/features.yaml',
      exists: true,
      content: 'version: 1\n',
      features: [],
      error: null,
    });
    putFeatureMapMock.mockRejectedValueOnce(invalidError(7, 'features.0.steps'));
    render(<FeatureMapSettingsSection projectId="proj" />);

    const textarea = await screen.findByTestId('feature-map-content');
    fireEvent.change(textarea, { target: { value: 'version: 1\nfeatures: bad\n' } });
    fireEvent.click(screen.getByTestId('feature-map-save'));

    const err = await screen.findByTestId('feature-map-save-error');
    expect(putFeatureMapMock).toHaveBeenCalledWith('proj', 'version: 1\nfeatures: bad\n');
    expect(err).toHaveTextContent('steps must be a list');
    expect(err).toHaveTextContent('line 7, at features.0.steps');

    putFeatureMapMock.mockResolvedValueOnce({
      ok: true,
      project_id: 'proj',
      features: [feature('board')],
    });
    fireEvent.click(screen.getByTestId('feature-map-save'));
    await waitFor(() => expect(screen.getByTestId('feature-map-saved')).toBeInTheDocument());
    expect(screen.queryByTestId('feature-map-save-error')).not.toBeInTheDocument();
    expect(screen.getByTestId('feature-map-row-board')).toBeInTheDocument();
  });
});

describe('FeatureMapSettingsSection save in flight', () => {
  it('locks the editor and does not mark later edits as saved', async () => {
    getFeatureMapMock.mockResolvedValue({
      project_id: 'proj',
      path: '.agent-hub/features.yaml',
      exists: true,
      content: 'version: 1\n',
      features: [],
      error: null,
    });
    let finish: (v: Awaited<ReturnType<typeof api.putFeatureMap>>) => void = () => {};
    putFeatureMapMock.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
    render(<FeatureMapSettingsSection projectId="proj" />);

    const textarea = await screen.findByTestId('feature-map-content');
    fireEvent.change(textarea, { target: { value: 'version: 1\nfeatures: []\n' } });
    fireEvent.click(screen.getByTestId('feature-map-save'));
    await waitFor(() => expect(textarea).toHaveAttribute('readonly'));

    // An edit that lands while the request is pending was never sent.
    fireEvent.change(textarea, { target: { value: 'version: 1\nfeatures: [newer]\n' } });
    finish({ ok: true, project_id: 'proj', features: [] });
    await waitFor(() => expect(textarea).not.toHaveAttribute('readonly'));
    expect(screen.queryByTestId('feature-map-saved')).not.toBeInTheDocument();

    // Returning to the saved text shows the notice again.
    fireEvent.change(textarea, { target: { value: 'version: 1\nfeatures: []\n' } });
    expect(screen.getByTestId('feature-map-saved')).toBeInTheDocument();
  });
});

describe('featureMapSaveError', () => {
  it('falls back to the error message for non-validation failures', () => {
    expect(featureMapSaveError(new Error('403: Forbidden'))).toEqual({
      message: '403: Forbidden',
      line: null,
      path: null,
    });
  });
});
