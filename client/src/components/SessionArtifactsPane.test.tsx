import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';

const mocks = vi.hoisted(() => ({
  getSessionArtifacts: vi.fn().mockResolvedValue({ artifacts: [] }),
  fetchArtifactBlob: vi.fn().mockResolvedValue(new Blob(['# Generated report'])),
}));

vi.mock('../utils/api', () => ({
  api: {
    getSessionArtifacts: mocks.getSessionArtifacts,
    deleteSessionArtifact: vi.fn(),
  },
}));

vi.mock('../utils/artifactContent', () => ({
  fetchArtifactBlob: mocks.fetchArtifactBlob,
  downloadArtifact: vi.fn(),
}));

vi.mock('./MarkdownRenderer', () => ({
  MarkdownContent: ({ content }: any) => <div data-testid="mock-markdown">{content}</div>,
  markdownComponentsCompact: {},
}));

import SessionArtifactsPane from './SessionArtifactsPane';
import { CodeViewImageProvider } from './codeview/codeViewImage';

const presentedArtifact = {
  id: 'artifact-1',
  filename: 'generated-report.md',
  contentType: 'text/markdown',
  size: 18,
};

describe('SessionArtifactsPane inline presentation', () => {
  it('opens a newly presented artifact directly in the in-session viewer', async () => {
    const onPresentedArtifact = vi.fn();
    render(
      <SessionArtifactsPane
        sessionId="session-1"
        presentedArtifact={presentedArtifact}
        onPresentedArtifact={onPresentedArtifact}
        onClose={vi.fn()}
      />,
    );

    expect(screen.getByText('generated-report.md')).toBeInTheDocument();
    expect(screen.getByText('Artifact preview')).toBeInTheDocument();
    await waitFor(() =>
      expect(screen.getByTestId('mock-markdown')).toHaveTextContent('# Generated report'),
    );
    expect(mocks.fetchArtifactBlob).toHaveBeenCalledWith('session-1', 'artifact-1');
    expect(onPresentedArtifact).toHaveBeenCalledWith('session-1', 'artifact-1');
  });

  it('returns to the artifact list without closing the session pane', async () => {
    render(
      <SessionArtifactsPane
        sessionId="session-1"
        presentedArtifact={presentedArtifact}
        onClose={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByTestId('session-artifact-viewer-back'));
    await waitFor(() => expect(screen.getByText('Artifacts')).toBeInTheDocument());
    expect(screen.queryByText('Artifact preview')).not.toBeInTheDocument();
  });
});

describe('SessionArtifactsPane in the Code view', () => {
  const image = { id: 'img-1', filename: 'shot.png', contentType: 'image/png', size: 4 };

  it('opens an image artifact in the editor instead of the pane viewer', async () => {
    const blob = new Blob([new Uint8Array([1, 2])], { type: 'image/png' });
    mocks.fetchArtifactBlob.mockResolvedValueOnce(blob);
    const openImage = vi.fn().mockResolvedValue(true);
    render(
      <CodeViewImageProvider value={openImage}>
        <SessionArtifactsPane sessionId="session-1" presentedArtifact={image} onClose={vi.fn()} />
      </CodeViewImageProvider>,
    );
    await waitFor(() =>
      expect(openImage).toHaveBeenCalledWith({
        blob,
        name: 'shot.png',
        contentType: 'image/png',
      }),
    );
    expect(screen.queryByText('Artifact preview')).not.toBeInTheDocument();
  });

  it('falls back to the pane viewer when the editor cannot take the image', async () => {
    mocks.fetchArtifactBlob.mockResolvedValue(
      new Blob([new Uint8Array([1])], { type: 'image/png' }),
    );
    const openImage = vi.fn().mockResolvedValue(false);
    render(
      <CodeViewImageProvider value={openImage}>
        <SessionArtifactsPane sessionId="session-1" presentedArtifact={image} onClose={vi.fn()} />
      </CodeViewImageProvider>,
    );
    await waitFor(() => expect(screen.getByText('Artifact preview')).toBeInTheDocument());
  });

  it('drops an image fetch that finishes after the session changed', async () => {
    let resolveFetch: (blob: Blob) => void = () => {};
    mocks.fetchArtifactBlob.mockImplementationOnce(
      () => new Promise<Blob>((resolve) => (resolveFetch = resolve)),
    );
    const openImage = vi.fn().mockResolvedValue(false);
    const { rerender } = render(
      <CodeViewImageProvider value={openImage}>
        <SessionArtifactsPane sessionId="session-1" presentedArtifact={image} onClose={vi.fn()} />
      </CodeViewImageProvider>,
    );
    await waitFor(() => expect(mocks.fetchArtifactBlob).toHaveBeenCalledWith('session-1', 'img-1'));
    const otherOpener = vi.fn().mockResolvedValue(true);
    rerender(
      <CodeViewImageProvider value={otherOpener}>
        <SessionArtifactsPane sessionId="session-2" presentedArtifact={null} onClose={vi.fn()} />
      </CodeViewImageProvider>,
    );
    resolveFetch(new Blob([new Uint8Array([1])], { type: 'image/png' }));
    await new Promise((r) => setTimeout(r, 20));
    expect(openImage).not.toHaveBeenCalled();
    expect(otherOpener).not.toHaveBeenCalled();
    expect(screen.queryByText('Artifact preview')).not.toBeInTheDocument();
  });

  it('clears a superseded image spinner when a document is viewed', async () => {
    let resolveFetch: (blob: Blob) => void = () => {};
    mocks.fetchArtifactBlob.mockImplementationOnce(
      () => new Promise<Blob>((resolve) => (resolveFetch = resolve)),
    );
    mocks.getSessionArtifacts.mockResolvedValueOnce({ artifacts: [image, presentedArtifact] });
    const openImage = vi.fn().mockResolvedValue(true);
    render(
      <CodeViewImageProvider value={openImage}>
        <SessionArtifactsPane sessionId="session-1" onClose={vi.fn()} />
      </CodeViewImageProvider>,
    );
    fireEvent.click(await screen.findByLabelText('View shot.png'));
    await waitFor(() => expect(screen.getByLabelText('View shot.png')).toBeDisabled());
    fireEvent.click(screen.getByLabelText('View generated-report.md'));
    resolveFetch(new Blob([new Uint8Array([1])], { type: 'image/png' }));
    await screen.findByText('Artifact preview');
    fireEvent.click(screen.getByLabelText('Back to artifacts'));
    expect(await screen.findByLabelText('View shot.png')).not.toBeDisabled();
    expect(openImage).not.toHaveBeenCalled();
  });

  it('keeps non-image artifacts in the pane', async () => {
    const openImage = vi.fn();
    render(
      <CodeViewImageProvider value={openImage}>
        <SessionArtifactsPane
          sessionId="session-1"
          presentedArtifact={presentedArtifact}
          onClose={vi.fn()}
        />
      </CodeViewImageProvider>,
    );
    expect(screen.getByText('Artifact preview')).toBeInTheDocument();
    expect(openImage).not.toHaveBeenCalled();
  });
});
