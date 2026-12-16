import { describe, it, expect, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import ChatMessage from './ChatMessage';
import { CodeViewImageProvider } from './codeview/codeViewImage';

const message = {
  id: 'u-1',
  role: 'user',
  content: 'look',
  attachments: JSON.stringify([
    {
      id: 'a1',
      url: 'https://hub.example.com/uploads/shot.png',
      originalName: 'shot.png',
      contentType: 'image/png',
    },
  ]),
  created_at: new Date().toISOString(),
};

describe('ChatMessage photo attachments', () => {
  it('open in the editor in the Code view', async () => {
    const openImage = vi.fn().mockResolvedValue(true);
    render(
      <CodeViewImageProvider value={openImage}>
        <ChatMessage message={message} agentColor="#6366f1" />
      </CodeViewImageProvider>,
    );
    fireEvent.click(screen.getByAltText('shot.png'));
    await waitFor(() =>
      expect(openImage).toHaveBeenCalledWith({
        url: 'https://hub.example.com/uploads/shot.png',
        name: 'shot.png',
        contentType: 'image/png',
      }),
    );
    expect(screen.queryByAltText('Full size image')).not.toBeInTheDocument();
  });

  it('fall back to the lightbox when the editor cannot open them', async () => {
    const openImage = vi.fn().mockResolvedValue(false);
    render(
      <CodeViewImageProvider value={openImage}>
        <ChatMessage message={message} agentColor="#6366f1" />
      </CodeViewImageProvider>,
    );
    fireEvent.click(screen.getByAltText('shot.png'));
    expect(await screen.findByAltText('Full size image')).toBeInTheDocument();
  });

  it('open the lightbox outside the Code view', () => {
    render(<ChatMessage message={message} agentColor="#6366f1" />);
    fireEvent.click(screen.getByAltText('shot.png'));
    expect(screen.getByAltText('Full size image')).toBeInTheDocument();
  });
});
