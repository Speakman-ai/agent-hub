import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import OpenFolderStartAction from './OpenFolderStartAction';

describe('OpenFolderStartAction', () => {
  it('renders and opens a folder when the picker is available', () => {
    const onOpenFolder = vi.fn();
    render(<OpenFolderStartAction available onOpenFolder={onOpenFolder} />);
    fireEvent.click(screen.getByTestId('start-open-folder'));
    expect(onOpenFolder).toHaveBeenCalledTimes(1);
  });

  it('renders nothing outside Electron local mode', () => {
    render(<OpenFolderStartAction available={false} onOpenFolder={vi.fn()} />);
    expect(screen.queryByTestId('start-open-folder')).toBeNull();
  });
});
