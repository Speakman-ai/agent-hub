import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';

const fetchArtifactBlob = vi.fn<(sessionId: string, artifactId: string) => Promise<Blob>>();
vi.mock('../utils/artifactContent', () => ({
  fetchArtifactBlob: (s: string, a: string) => fetchArtifactBlob(s, a),
}));

import QaScreenshotGallery from './QaScreenshotGallery';

const show = (filename: string, contentType: string) => {
  render(
    <QaScreenshotGallery sessionId="s1" screenshots={[{ id: 'art', filename, contentType }]} />,
  );
  return screen.getByTestId('qa-screenshot-art');
};

beforeEach(() => {
  fetchArtifactBlob.mockReset();
  fetchArtifactBlob.mockResolvedValue(new Blob(['png'], { type: 'image/png' }));
  globalThis.URL.createObjectURL = vi.fn(() => 'blob:shot');
  globalThis.URL.revokeObjectURL = vi.fn();
});

describe('QaScreenshotGallery', () => {
  it('shows a thumbnail and opens it full size', async () => {
    const thumb = show('login.png', 'image/png');
    await waitFor(() => expect(within(thumb).getByRole('img')).toBeTruthy());
    expect(fetchArtifactBlob).toHaveBeenCalledWith('s1', 'art');
    fireEvent.click(thumb);
    const viewer = screen.getByTestId('qa-screenshot-viewer');
    expect(within(viewer).getByText('login.png')).toBeTruthy();
    await waitFor(() =>
      expect(within(viewer).getByTestId('session-artifact-viewer-image')).toBeTruthy(),
    );
    fireEvent.click(screen.getByTestId('qa-screenshot-viewer-close'));
    expect(screen.queryByTestId('qa-screenshot-viewer')).toBeNull();
  });

  it('shows one stored as a generic .dat blob once the server serves an image type', async () => {
    const thumb = show('case 1: page loaded.dat', 'application/octet-stream');
    await waitFor(() => expect(within(thumb).getByRole('img')).toBeTruthy());
  });

  it('keeps the filename tile when a generic blob is not an image', async () => {
    fetchArtifactBlob.mockResolvedValue(new Blob(['x'], { type: 'application/octet-stream' }));
    const thumb = show('notes.dat', 'application/octet-stream');
    await waitFor(() => expect(fetchArtifactBlob).toHaveBeenCalled());
    expect(within(thumb).queryByRole('img')).toBeNull();
    expect(within(thumb).getByText('notes.dat')).toBeTruthy();
  });
});
